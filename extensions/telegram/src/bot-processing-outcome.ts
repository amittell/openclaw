import { AsyncLocalStorage } from "node:async_hooks";
import type { ChannelIngressMonitorLifecycle } from "openclaw/plugin-sdk/channel-outbound";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export type TelegramMessageProcessingResult =
  | { kind: "completed" }
  | { kind: "skipped" }
  | {
      kind: "dropped";
      reason: Parameters<NonNullable<ChannelIngressMonitorLifecycle["onDropped"]>>[0];
    }
  | { kind: "failed-retryable"; error: unknown };

type TelegramUpdateProcessingFrame = {
  result?: TelegramMessageProcessingResult;
  /**
   * Conversations (chat plus topic) this attempt has put a message in front of.
   * A retryable failure after a reply reached the update's own conversation is
   * NOT safely retryable: the spool would replay a turn that already spoke, and
   * the user sees the answer twice. A send to another chat, or to another topic
   * of the same forum, does not answer this update.
   */
  visibleReplyDestinations?: Set<string>;
};

/**
 * The topic part of a Telegram send address, in request-param form. Inbound
 * updates use the params their reply would carry (buildTelegramThreadParams),
 * the answer-lane preview uses its stream's, and accepted sends translate the
 * topic Telegram returned, so every side compares one encoding.
 */
export type TelegramReplyThreadParams = {
  message_thread_id?: unknown;
  direct_messages_topic_id?: unknown;
};

function resolveTelegramReplyDestinationKey(
  chatId: string | number,
  threadParams?: Readonly<TelegramReplyThreadParams>,
): string {
  // An address that does not decode stays distinct, so a mismatch replays
  // (a duplicate) instead of committing an unanswered update (a drop).
  const directTopicId = parseStrictPositiveInteger(threadParams?.direct_messages_topic_id);
  if (directTopicId !== undefined) {
    return `${chatId}:direct-topic:${directTopicId}`;
  }
  const topicId = parseStrictPositiveInteger(threadParams?.message_thread_id);
  return topicId === undefined ? String(chatId) : `${chatId}:topic:${topicId}`;
}

type TelegramSpooledReplayLifecycle = Omit<
  ChannelIngressMonitorLifecycle,
  "admission" | "onFailed" | "onCancelled" | "onAdoptionFinalizing"
> & {
  /** Clears pre-adoption stall while durable adoption finalization is held. */
  onAdoptionFinalizing?: () => void;
};

type TelegramSpooledReplayFrame = {
  deferredWork?: TelegramSpooledReplayDeferredParticipant;
  lifecycle?: TelegramSpooledReplayLifecycle;
};

export type TelegramSpooledReplayDeferredParticipant = {
  key: string;
  abortSignal: AbortSignal;
  task: Promise<TelegramMessageProcessingResult>;
  readLaneBacklogUpdates: () => Promise<readonly unknown[]>;
  isSettled: () => boolean;
  heartbeat: () => void;
  heartbeatIntervalMs?: number;
  wasOwnerAbortedWhilePending: () => boolean;
  /** Defers external timeout settlement while durable adoption decides ownership. */
  beginSettlementHold: () => TelegramSpooledReplaySettlementHold | undefined;
  settle: (result: TelegramMessageProcessingResult) => void;
};

export type TelegramSpooledReplaySettlementHold = {
  release: (mode: "discard-pending" | "replay-pending") => void;
};

const telegramUpdateProcessingFrames = new AsyncLocalStorage<TelegramUpdateProcessingFrame>();
const telegramSpooledReplayFrames = new AsyncLocalStorage<TelegramSpooledReplayFrame>();
const telegramSpooledReplayUpdates = new WeakSet<object>();
const telegramUpdateReceivedAtMs = new WeakMap<object, number>();

/** Records the durable spool receipt time so replayed updates keep their original arrival time. */
export function recordTelegramUpdateReceivedAt(update: object, receivedAtMs: number): void {
  telegramUpdateReceivedAtMs.set(update, receivedAtMs);
}

/**
 * Unix seconds when OpenClaw received the update. Telegram callback queries carry no
 * timestamp of their own, so this approximates the tap time for callback-built messages.
 */
export function resolveTelegramUpdateReceivedAtSeconds(update: unknown): number {
  const receivedAtMs =
    typeof update === "object" && update !== null
      ? telegramUpdateReceivedAtMs.get(update)
      : undefined;
  return Math.floor((receivedAtMs ?? Date.now()) / 1000);
}

export class TelegramSpooledReplayProcessingError extends Error {
  override readonly cause: unknown;

  constructor(cause: unknown) {
    super(`telegram spooled update processing failed: ${String(cause)}`);
    this.name = "TelegramSpooledReplayProcessingError";
    this.cause = cause;
  }
}

export async function runWithTelegramUpdateProcessingFrame<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; result?: TelegramMessageProcessingResult }> {
  const inheritedFrame = telegramUpdateProcessingFrames.getStore();
  // Durable ingress owns the outer frame; bot middleware must update that same fact.
  const frame = inheritedFrame ?? {};
  const value = inheritedFrame ? await fn() : await telegramUpdateProcessingFrames.run(frame, fn);
  return frame.result ? { value, result: frame.result } : { value };
}

/** Records a default only when a handler has not already chosen its terminal disposition. */
export function ensureTelegramMessageProcessingResult(
  result: TelegramMessageProcessingResult,
): void {
  const frame = telegramUpdateProcessingFrames.getStore();
  if (frame && !frame.result) {
    frame.result = result;
  }
}

/**
 * Records that this attempt delivered a user-visible message to `chatId` and
 * the topic `threadParams` address, from the points that know a send actually
 * landed (a finalized answer preview, and markTelegramVisibleMessageDelivered
 * for the prepared-send acceptance ledger and location sends). A no-op outside
 * an update frame, so sends with no turn in flight never set it.
 */
export function markTelegramVisibleReplyDelivered(
  chatId: string | number,
  threadParams?: Readonly<TelegramReplyThreadParams>,
): void {
  const frame = telegramUpdateProcessingFrames.getStore();
  if (frame) {
    (frame.visibleReplyDestinations ??= new Set()).add(
      resolveTelegramReplyDestinationKey(chatId, threadParams),
    );
  }
}

/** The destination fields of a message Telegram returned for a send. */
type TelegramDeliveredMessage = {
  chat?: { id?: string | number };
  message_thread_id?: number;
  is_topic_message?: boolean;
  direct_messages_topic?: { topic_id?: number };
};

/**
 * Records a message Telegram accepted where Telegram says it landed. A reply
 * with no message_thread_id can land in the replied-to message's topic
 * (tdlib/telegram-bot-api#798), so the request params cannot name the topic.
 * Reply chains in non-forum groups also carry message_thread_id; only a topic
 * message names a topic, so General and non-forum chains key on the chat.
 */
export function markTelegramVisibleMessageDelivered(
  message: TelegramDeliveredMessage,
  fallbackChatId: string | number,
): void {
  markTelegramVisibleReplyDelivered(message.chat?.id ?? fallbackChatId, {
    direct_messages_topic_id: message.direct_messages_topic?.topic_id,
    message_thread_id: message.is_topic_message === true ? message.message_thread_id : undefined,
  });
}

/**
 * Binds the fact to the frame owning the caller's dispatch, while that frame is
 * still the current async context. Settlement is also reached from contexts the
 * attempt does not own (the reply queue's retained `onAbandoned`, the ingress
 * drain chain); reading ambiently there resolves whichever update's frame is
 * current, so it both misses this attempt's own reply and can read another
 * attempt's reply and drop a message that was never answered. `chatId` and
 * `threadParams` address the update's own conversation: only a message
 * delivered there answers it.
 */
export function captureTelegramVisibleReplyDelivered(
  chatId: string | number,
  threadParams?: Readonly<TelegramReplyThreadParams>,
): () => boolean {
  const frame = telegramUpdateProcessingFrames.getStore();
  const key = resolveTelegramReplyDestinationKey(chatId, threadParams);
  return () => frame?.visibleReplyDestinations?.has(key) === true;
}

export function recordTelegramMessageProcessingResult(
  result: TelegramMessageProcessingResult,
): void {
  const frame = telegramUpdateProcessingFrames.getStore();
  if (
    frame &&
    (result.kind === "failed-retryable" || !frame.result || frame.result.kind === "skipped")
  ) {
    frame.result = result;
  }
}

export function resolveTelegramSpooledReplayHeartbeatIntervalMs(
  participants: readonly Pick<TelegramSpooledReplayDeferredParticipant, "heartbeatIntervalMs">[],
): number | undefined {
  const intervals = participants
    .map((participant) => participant.heartbeatIntervalMs)
    .filter(
      (interval): interval is number =>
        typeof interval === "number" && Number.isFinite(interval) && interval > 0,
    );
  return intervals.length > 0 ? Math.min(...intervals) : undefined;
}

export function createTelegramSpooledReplayParticipant(
  key: string,
  livenessSources?: readonly TelegramSpooledReplayDeferredParticipant[],
): TelegramSpooledReplayDeferredParticipant {
  const abortController = new AbortController();
  const ownerLifecycle = telegramSpooledReplayFrames.getStore()?.lifecycle;
  const ownerAbortSignal = ownerLifecycle?.abortSignal;
  const abortSignal = ownerAbortSignal
    ? AbortSignal.any([abortController.signal, ownerAbortSignal])
    : abortController.signal;
  let settled = false;
  let ownerAbortedWhilePending = ownerAbortSignal?.aborted === true;
  let settlementHeld = false;
  let pendingSettlement: TelegramMessageProcessingResult | undefined;
  const { promise: task, resolve: resolveTask } = createDeferred<TelegramMessageProcessingResult>();
  const onOwnerAbort = () => {
    if (!settled) {
      ownerAbortedWhilePending = true;
      // An adoption hold owns its eventual commit or rollback outcome.
      if (!settlementHeld) {
        settleNow({
          kind: "failed-retryable",
          error: ownerAbortSignal?.reason ?? new Error("telegram spooled replay owner aborted"),
        });
      }
    }
  };
  ownerAbortSignal?.addEventListener("abort", onOwnerAbort, { once: true });
  const settleNow = (result: TelegramMessageProcessingResult) => {
    if (settled) {
      return;
    }
    settled = true;
    ownerAbortSignal?.removeEventListener("abort", onOwnerAbort);
    if (result.kind === "failed-retryable" || result.kind === "skipped") {
      abortController.abort(result.kind === "failed-retryable" ? result.error : result.kind);
    }
    resolveTask(result);
  };
  if (ownerAbortSignal?.aborted) {
    onOwnerAbort();
  }
  return {
    key,
    // Buffered work outlives the ALS frame, so its signal must retain the
    // claim owner's pre-adoption cancellation boundary.
    abortSignal,
    task,
    readLaneBacklogUpdates: async () => {
      const rows = (await ownerLifecycle?.readLaneBacklog?.()) ?? [];
      return rows.flatMap(({ payload }) =>
        isRecord(payload) && "update" in payload ? [payload.update] : [],
      );
    },
    isSettled: () => settled,
    heartbeat: () => {
      if (settled) {
        return;
      }
      if (livenessSources) {
        for (const source of livenessSources) {
          source.heartbeat();
        }
      } else {
        ownerLifecycle?.onDeferredHeartbeat?.();
      }
    },
    heartbeatIntervalMs: resolveTelegramSpooledReplayHeartbeatIntervalMs(
      livenessSources ?? [{ heartbeatIntervalMs: ownerLifecycle?.deferredHeartbeatIntervalMs }],
    ),
    wasOwnerAbortedWhilePending: () => ownerAbortedWhilePending,
    beginSettlementHold: () => {
      if (settled || settlementHeld) {
        return undefined;
      }
      settlementHeld = true;
      // Timeout settlement must wait for durable adoption finalization: pause
      // this participant's claim watchdog, not the finalizing frame's claim.
      ownerLifecycle?.onAdoptionFinalizing?.();
      let released = false;
      return {
        release: (mode) => {
          if (released) {
            return;
          }
          released = true;
          settlementHeld = false;
          const pending = pendingSettlement;
          pendingSettlement = undefined;
          if (mode === "replay-pending" && pending) {
            settleNow(pending);
          }
        },
      };
    },
    settle: (result) => {
      if (settled) {
        return;
      }
      if (settlementHeld) {
        pendingSettlement ??= result;
        return;
      }
      settleNow(result);
    },
  };
}

export function createTelegramSpooledReplayDeferredParticipant(
  key: string,
): TelegramSpooledReplayDeferredParticipant | null {
  const frame = telegramSpooledReplayFrames.getStore();
  if (!frame) {
    return null;
  }
  const participant = createTelegramSpooledReplayParticipant(key);
  frame.deferredWork = participant;
  return participant;
}

export function getTelegramSpooledReplayDeferredParticipant():
  | TelegramSpooledReplayDeferredParticipant
  | undefined {
  return telegramSpooledReplayFrames.getStore()?.deferredWork;
}

export async function runWithTelegramSpooledReplayUpdate<T>(
  update: object,
  fn: () => Promise<T>,
  lifecycle?: TelegramSpooledReplayLifecycle,
): Promise<{ value: T; deferredWork?: TelegramSpooledReplayDeferredParticipant }> {
  const frame: TelegramSpooledReplayFrame = lifecycle ? { lifecycle } : {};
  telegramSpooledReplayUpdates.add(update);
  try {
    const value = await telegramSpooledReplayFrames.run(frame, fn);
    return frame.deferredWork ? { value, deferredWork: frame.deferredWork } : { value };
  } finally {
    telegramSpooledReplayUpdates.delete(update);
  }
}

/** Drain lifecycle for the active spooled-replay ALS frame, if any. */
export function getTelegramSpooledReplayLifecycle(): TelegramSpooledReplayLifecycle | undefined {
  return telegramSpooledReplayFrames.getStore()?.lifecycle;
}

export function isTelegramSpooledReplayUpdate(update: unknown): boolean {
  return (
    telegramSpooledReplayFrames.getStore() !== undefined ||
    (typeof update === "object" && update !== null && telegramSpooledReplayUpdates.has(update))
  );
}
