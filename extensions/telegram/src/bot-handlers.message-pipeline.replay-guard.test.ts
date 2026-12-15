/** Verifies the ingress replay guard reads the visible-reply fact of its own attempt. */
import type { Message } from "grammy/types";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTelegramMessagePipeline,
  type TelegramMessagePipeline,
} from "./bot-handlers.message-pipeline.js";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import {
  markTelegramVisibleReplyDelivered,
  runWithTelegramUpdateProcessingFrame,
  type TelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import type { TelegramContext } from "./bot/types.js";
import type { TelegramApi } from "./send-context.js";
import { createTelegramPreparedSender } from "./send-prepared.js";

type SettleSpooledReplay = (
  result: TelegramMessageProcessingResult,
) => Promise<TelegramMessageProcessingResult>;

const BOT_USER_ID = 99;
const OTHER_CHAT_ID = -1001234567890;
const FORUM_TOPIC_MESSAGE = {
  message_id: 3105,
  message_thread_id: 7,
  is_topic_message: true,
  date: 1736380800,
  chat: { id: -1009876543210, type: "supergroup", title: "Ops", is_forum: true },
  from: { id: 77, is_bot: false, first_name: "Operator" },
  text: "status for this topic?",
} as Message;
const FORUM_GENERAL_MESSAGE = {
  message_id: 3107,
  date: 1736380800,
  chat: FORUM_TOPIC_MESSAGE.chat,
  from: { id: 77, is_bot: false, first_name: "Operator" },
  text: "status for General?",
} as Message;
// Telegram sets message_thread_id on reply chains in non-forum groups too.
const REPLY_CHAIN_MESSAGE = {
  message_id: 3106,
  message_thread_id: 3000,
  date: 1736380800,
  chat: { id: -1005555555555, type: "supergroup", title: "Team" },
  from: { id: 77, is_bot: false, first_name: "Operator" },
  text: "and this reply?",
} as Message;
const SPOOLED_MESSAGE = {
  message_id: 12949,
  date: 1736380800,
  chat: { id: 4242, type: "private" },
  from: { id: 77, is_bot: false, first_name: "Operator" },
  text: "does this answer twice?",
} as Message;

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = tempDirs.make("openclaw-telegram-replay-guard-");
  resetPluginStateStoreForTests({ closeDatabase: false });
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetPluginStateStoreForTests();
  if (previousStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = previousStateDir;
  }
});

/**
 * Builds the real pipeline over the real dispatch-dedupe guard. The stubbed
 * message processor hands back the retained `finalizeSpooledReplayResult` and
 * then stays pending, exactly as a deferred turn does while the reply queue owns
 * it, so the test can settle the attempt from a context the attempt never owned.
 */
function createPipelineUnderTest(): {
  pipeline: TelegramMessagePipeline;
  dispatched: Promise<SettleSpooledReplay>;
  replyDuringDispatch: { enabled: boolean };
  sendDuringDispatch: SendDuringDispatch;
  turnResult: ReturnType<typeof createDeferred<TelegramMessageProcessingResult>>;
} {
  const dispatched = createDeferred<SettleSpooledReplay>();
  const turnResult = createDeferred<TelegramMessageProcessingResult>();
  const replyDuringDispatch = { enabled: false };
  const sendDuringDispatch: SendDuringDispatch = {};
  const cfg = { channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } } } as OpenClawConfig;
  // The pipeline reads the published runtime config, as the Gateway's turn does.
  setRuntimeConfigSnapshot(cfg);
  const processMessage = vi.fn(async (args: { turnContext?: Record<string, unknown> }) => {
    if (replyDuringDispatch.enabled) {
      markTelegramVisibleReplyDelivered(SPOOLED_MESSAGE.chat.id);
    }
    if (sendDuringDispatch.chatId !== undefined) {
      await sendThroughPreparedSender(sendDuringDispatch.chatId, sendDuringDispatch);
    }
    dispatched.resolve(args.turnContext?.finalizeSpooledReplayResult as SettleSpooledReplay);
    return await turnResult.promise;
  });
  const params = {
    accountId: "default",
    ownerAgentId: "main",
    bot: { api: {} } as RegisterTelegramHandlerParams["bot"],
    cfg,
    mediaMaxBytes: 1,
    opts: { token: "tok" },
    telegramCfg: {},
    logger: getChildLogger({ module: "telegram/replay-guard-test" }),
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    shouldSkipUpdate: () => false,
    resolveGroupPolicy: () => ({ allowlistEnabled: false, allowed: true }),
    resolveGroupActivation: () => undefined,
    resolveGroupRequireMention: () => false,
    resolveTelegramGroupConfig: () => ({ groupConfig: undefined, topicConfig: undefined }),
    processMessage: processMessage as unknown as RegisterTelegramHandlerParams["processMessage"],
  } as unknown as RegisterTelegramHandlerParams;
  return {
    pipeline: createTelegramMessagePipeline(params),
    dispatched: dispatched.promise,
    replyDuringDispatch,
    sendDuringDispatch,
    turnResult,
  };
}

type DeliveredTopic = { message_thread_id?: number; is_topic_message?: true };
type SendDuringDispatch = {
  chatId?: number;
  /** The topic the request names, if any. */
  requestThreadId?: number;
  /** The topic fields Telegram returns, which a reply target alone can set. */
  delivered?: DeliveredTopic;
};

/** Sends one text message through the prepared sender both Telegram send funnels share. */
async function sendThroughPreparedSender(
  chatId: number,
  { requestThreadId, delivered }: SendDuringDispatch,
): Promise<void> {
  const threadParams = requestThreadId === undefined ? {} : { message_thread_id: requestThreadId };
  const api = {
    sendMessage: async (target: string, text: string) => ({
      message_id: 501,
      date: 1736380801,
      chat: { id: Number(target), type: "supergroup", title: "Ops" },
      ...delivered,
      text,
    }),
  } as unknown as TelegramApi;
  const sender = createTelegramPreparedSender({
    api,
    chatId: String(chatId),
    request: async (send) => await send(),
    warn: () => {},
  });
  await sender.sendText({
    pages: [{ plainText: "deploy done", sourceText: "deploy done", sourceTextMode: "markdown" }],
    context: "replay-guard-test",
    preparePage: () => ({ requestParams: () => threadParams }),
    observe: async () => {},
    tracking: { invalidate: () => {}, onRejected: () => {} },
  });
}

function dispatchSpooledAttempt(
  pipeline: TelegramMessagePipeline,
  claims: Awaited<ReturnType<TelegramMessagePipeline["claimMessageDispatchDedupe"]>>,
  message: Message = SPOOLED_MESSAGE,
) {
  return runWithTelegramUpdateProcessingFrame(
    async () =>
      await pipeline.processMessageWithReplyChain({
        ctx: { message, update: { update_id: 991 } } as unknown as TelegramContext,
        msg: message,
        allMedia: [],
        storeAllowFrom: [],
        options: { spooledReplay: true, channelIngressResolvers: [] },
        dispatchDedupeClaims: claims.process ? claims.claims : [],
      }),
  );
}

describe("Telegram spooled ingress replay guard", () => {
  it("suppresses the redelivery of an attempt that replied before the queue abandoned it", async () => {
    // The reviewer-requested sequence in one trace: confirmed send -> abandonment
    // settled on the queue's own chain (outside this update's frame) -> the spool
    // redelivery of the same logical message is refused as a duplicate.
    const trace: string[] = [];
    const { pipeline, dispatched, replyDuringDispatch, turnResult } = createPipelineUnderTest();
    const claimed = await pipeline.claimMessageDispatchDedupe(SPOOLED_MESSAGE, BOT_USER_ID);
    trace.push(`claim attempt=1 process=${claimed.process}`);

    replyDuringDispatch.enabled = true;
    const dispatch = dispatchSpooledAttempt(pipeline, claimed);
    const settleFromQueueChain = await dispatched;
    trace.push(`outbound send ok chatId=${SPOOLED_MESSAGE.chat.id} replyToMessageId=<redacted>`);

    const settled = await settleFromQueueChain({
      kind: "failed-retryable",
      error: new Error("turn-abandoned"),
    });
    turnResult.resolve(settled);
    await dispatch;
    trace.push(`settled kind=${settled.kind}`);

    const redelivered = await pipeline.claimMessageDispatchDedupe(SPOOLED_MESSAGE, BOT_USER_ID);
    trace.push(`claim attempt=2 process=${redelivered.process}`);

    expect(trace).toEqual([
      "claim attempt=1 process=true",
      "outbound send ok chatId=4242 replyToMessageId=<redacted>",
      "settled kind=failed-retryable",
      "claim attempt=2 process=false",
    ]);
  });

  it("redelivers an abandoned attempt that never replied, even while another update's frame is current", async () => {
    // Settlement runs on the followup drain chain, whose frame belongs to
    // whichever update rooted it. Committing on that update's reply would drop
    // this message without ever answering it.
    const trace: string[] = [];
    const { pipeline, dispatched, turnResult } = createPipelineUnderTest();
    const claimed = await pipeline.claimMessageDispatchDedupe(SPOOLED_MESSAGE, BOT_USER_ID);
    trace.push(`claim attempt=1 process=${claimed.process}`);

    const dispatch = dispatchSpooledAttempt(pipeline, claimed);
    const settleFromQueueChain = await dispatched;

    const foreign = await runWithTelegramUpdateProcessingFrame(async () => {
      markTelegramVisibleReplyDelivered(SPOOLED_MESSAGE.chat.id);
      trace.push("outbound send ok update=other-attempt");
      return await settleFromQueueChain({
        kind: "failed-retryable",
        error: new Error("turn-abandoned"),
      });
    });
    turnResult.resolve(foreign.value);
    await dispatch;
    trace.push(`settled kind=${foreign.value.kind}`);

    const redelivered = await pipeline.claimMessageDispatchDedupe(SPOOLED_MESSAGE, BOT_USER_ID);
    trace.push(`claim attempt=2 process=${redelivered.process}`);

    expect(trace).toEqual([
      "claim attempt=1 process=true",
      "outbound send ok update=other-attempt",
      "settled kind=failed-retryable",
      "claim attempt=2 process=true",
    ]);
  });

  const topic = (id: number): DeliveredTopic => ({ message_thread_id: id, is_topic_message: true });
  it.each<{ target: string; message: Message; send: SendDuringDispatch; redelivered: boolean }>([
    {
      target: "another chat",
      message: SPOOLED_MESSAGE,
      send: { chatId: OTHER_CHAT_ID },
      redelivered: true,
    },
    {
      target: "the message's own chat",
      message: SPOOLED_MESSAGE,
      send: { chatId: SPOOLED_MESSAGE.chat.id },
      redelivered: false,
    },
    {
      target: "another topic of the message's forum",
      message: FORUM_TOPIC_MESSAGE,
      send: { chatId: FORUM_TOPIC_MESSAGE.chat.id, requestThreadId: 9, delivered: topic(9) },
      redelivered: true,
    },
    {
      target: "the message's own forum topic",
      message: FORUM_TOPIC_MESSAGE,
      send: { chatId: FORUM_TOPIC_MESSAGE.chat.id, requestThreadId: 7, delivered: topic(7) },
      redelivered: false,
    },
    {
      // A reply with no message_thread_id lands in the replied-to message's topic.
      target: "a topic Telegram inferred from a reply target, from a General message",
      message: FORUM_GENERAL_MESSAGE,
      send: { chatId: FORUM_GENERAL_MESSAGE.chat.id, delivered: topic(9) },
      redelivered: true,
    },
    {
      target: "the message's own topic, inferred from a reply target",
      message: FORUM_TOPIC_MESSAGE,
      send: { chatId: FORUM_TOPIC_MESSAGE.chat.id, delivered: topic(7) },
      redelivered: false,
    },
    {
      target: "the chat of a non-forum reply chain, which Telegram tags with the chain's thread",
      message: REPLY_CHAIN_MESSAGE,
      send: { chatId: REPLY_CHAIN_MESSAGE.chat.id, delivered: { message_thread_id: 3000 } },
      redelivered: false,
    },
  ])(
    "decides the redelivery of an abandoned attempt by where its send landed: $target",
    async ({ message, send, redelivered }) => {
      // A turn can message another chat, another topic of its forum, or an
      // approver's DM, then fail before replying here. Only a send to this
      // message's own chat and topic answered it.
      const trace: string[] = [];
      const { pipeline, dispatched, sendDuringDispatch, turnResult } = createPipelineUnderTest();
      const claimed = await pipeline.claimMessageDispatchDedupe(message, BOT_USER_ID);
      trace.push(`claim attempt=1 process=${claimed.process}`);

      Object.assign(sendDuringDispatch, send);
      const dispatch = dispatchSpooledAttempt(pipeline, claimed, message);
      const settleFromQueueChain = await dispatched;

      const settled = await settleFromQueueChain({
        kind: "failed-retryable",
        error: new Error("turn-abandoned"),
      });
      turnResult.resolve(settled);
      await dispatch;
      trace.push(`settled kind=${settled.kind}`);

      const redelivery = await pipeline.claimMessageDispatchDedupe(message, BOT_USER_ID);
      trace.push(`claim attempt=2 process=${redelivery.process}`);

      expect(trace).toEqual([
        "claim attempt=1 process=true",
        "settled kind=failed-retryable",
        `claim attempt=2 process=${redelivered}`,
      ]);
    },
  );
});
