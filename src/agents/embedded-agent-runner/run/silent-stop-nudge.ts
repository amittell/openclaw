import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isSilentReplyText } from "../../../auto-reply/tokens.js";
import { PLATFORM_MESSAGE_NOT_DISPATCHED_ERROR_CODE } from "../../../infra/outbound/deliver-types.js";
import { isExecCompletionInputProvenance } from "../../../sessions/input-provenance.js";
import type { ToolErrorSummary } from "../../tool-error-summary.js";
import { isRuntimeToolAllowed } from "../../tool-policy-match.js";
import { log } from "../logger.js";
import { SILENT_STOP_DELIVERY_RETRY_INSTRUCTION } from "./incomplete-turn-recovery.js";
import type { RunEmbeddedAgentInternalParams } from "./internal-params.js";
import type { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import {
  MAX_SILENT_STOP_NUDGES,
  type EmbeddedRunTerminalRetryState,
} from "./terminal-retry-state.js";
import type { EmbeddedRunAttemptParams, EmbeddedRunAttemptResult } from "./types.js";

// Fork carry: the silent-stop nudge. Under message_tool_only the model can end the turn with
// assistant text it never sent through the message tool; the payload builder suppresses that
// text, so the user gets no reply at all. One bounded continuation asks it to deliver.

/**
 * A message send that failed after it started may still have reached the user, unless the
 * platform said it never dispatched. Nudging after it could send the reply twice.
 */
export function isPossiblyDeliveredMessageSend(
  lastToolError: ToolErrorSummary | undefined,
): boolean {
  return (
    lastToolError !== undefined &&
    normalizeLowercaseStringOrEmpty(lastToolError.toolName) === "message" &&
    lastToolError.executionStarted === true &&
    lastToolError.mutatingAction === true &&
    lastToolError.errorCode !== PLATFORM_MESSAGE_NOT_DISPATCHED_ERROR_CODE
  );
}

type ToolTerminalObserver = NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]>;

/**
 * Records a possibly delivered send as the message tool fails. The terminal observer keeps
 * only the latest tool error, so a later failure in the same attempt replaces the send's,
 * and the attempt's final `lastToolError` no longer shows it.
 */
export function createMessageSendLandingRecorder(observe: ToolTerminalObserver) {
  let mayHaveLanded = false;
  const observeAndRecord: ToolTerminalObserver = (observation) => {
    const outcome = observe(observation);
    mayHaveLanded ||= isPossiblyDeliveredMessageSend(outcome.lastToolError);
    return outcome;
  };
  return {
    observe: observeAndRecord,
    applyTo(attempt: Pick<EmbeddedRunAttemptResult, "messageSendMayHaveLanded">): void {
      if (mayHaveLanded) {
        attempt.messageSendMayHaveLanded = true;
      }
    },
  };
}

/** Starts the delivery retry when this attempt owes one; true means the run retries. */
export function startSilentStopNudge(params: {
  runParams: RunEmbeddedAgentInternalParams;
  attempt: EmbeddedRunAttemptResult;
  retryState: EmbeddedRunTerminalRetryState;
  sessionPromptState: Pick<
    Awaited<ReturnType<typeof createEmbeddedRunSessionPromptState>>,
    "activateInternalPrompt"
  >;
  harnessEnforcesToolPolicy: boolean;
  /** Terminal preparation classified the turn's final reply as authored silence (NO_REPLY). */
  terminalReplySilent: boolean;
  /** The attempt ended by abort, timeout, prompt error or a terminal tool state. */
  attemptEnded: boolean;
}): boolean {
  const { runParams, attempt, retryState } = params;
  // Key on the raw assistant text (payloads are already suppressed here), excluding an
  // intentional NO_REPLY. assistantTexts also holds commentary written before a tool call,
  // so a final NO_REPLY decides: that commentary was not an answer owed to the user.
  const undeliveredText =
    !params.terminalReplySilent &&
    attempt.assistantTexts.some((text) => text.trim().length > 0 && !isSilentReplyText(text));
  // A `sessions_send` target answers its caller inline through the tool result, so its
  // text is not an undelivered user reply. An announce back to the user still is.
  const answersCallerInline =
    runParams.inputProvenance?.kind === "inter_session" &&
    runParams.inputProvenance.sourceTool === "sessions_send";
  // An exec-completion wake and a system-event turn invite NO_REPLY, so their silence is valid.
  // Each attempt starts with no tool error; an earlier attempt's send arrives as the carried fact.
  const sendMayHaveLanded =
    attempt.messageSendMayHaveLanded === true ||
    isPossiblyDeliveredMessageSend(attempt.lastToolError);
  const silenceIsValid =
    isExecCompletionInputProvenance(runParams.inputProvenance) || runParams.trigger === "event";
  // As in stranded-reply recovery, the delivery retry may call only the message tool.
  // Without a callable message tool the final text is private by design, and a harness
  // that cannot enforce the narrowed set would fail the retry, so neither is nudged.
  const messageOnlyRetryAvailable =
    params.harnessEnforcesToolPolicy &&
    (attempt.messageToolCallable ?? isRuntimeToolAllowed("message", runParams.toolsAllow));
  const deliveryGap =
    runParams.sourceReplyDeliveryMode === "message_tool_only" &&
    !answersCallerInline &&
    !silenceIsValid &&
    !sendMayHaveLanded &&
    undeliveredText &&
    attempt.didDeliverSourceReplyViaMessageTool !== true &&
    (attempt.messagingToolSourceReplyPayloads?.length ?? 0) === 0 &&
    !params.attemptEnded &&
    !attempt.clientToolCalls &&
    !attempt.yieldDetected &&
    messageOnlyRetryAvailable;
  if (!deliveryGap || retryState.silentStopNudges >= MAX_SILENT_STOP_NUDGES) {
    return false;
  }
  retryState.silentStopNudges += 1;
  params.sessionPromptState.activateInternalPrompt(SILENT_STOP_DELIVERY_RETRY_INSTRUCTION, {
    retryToolsAllow: ["message"],
  });
  log.warn(
    `silent-stop nudge: undelivered visible text under message_tool_only; ` +
      `retrying ${retryState.silentStopNudges}/${MAX_SILENT_STOP_NUDGES}: ` +
      `runId=${runParams.runId} sessionId=${runParams.sessionId}`,
  );
  return true;
}
