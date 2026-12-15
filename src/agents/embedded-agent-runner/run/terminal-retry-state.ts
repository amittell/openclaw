import type { ConversationScribeWork } from "../../knowledge-conversation-scribe.js";
import { createMemoryScribeWork, type MemoryScribeWork } from "../../knowledge-memory-scribe.js";

export const MAX_BEFORE_AGENT_FINALIZE_REVISIONS = 3;
// Bounded to one continuation per run so a model that refuses to use the
// message tool cannot ping-pong the terminal loop.
export const MAX_SILENT_STOP_NUDGES = 1;

export type EmbeddedRunCompletionCheck = {
  /** The latest plan this run saved still lists unfinished steps; reported on the run result. */
  unfinishedPlan: boolean;
  conversationScribe?: ConversationScribeWork;
  memoryScribe?: MemoryScribeWork;
};

export type EmbeddedRunTerminalRetryState = {
  completionCheck?: EmbeddedRunCompletionCheck;
  reasoningOnlyAttempts: number;
  emptyResponseAttempts: number;
  textToolCallAttempts: number;
  pendingTextToolCallName?: string;
  missingAssistantAttempts: number;
  compactionContinuationAttempts: number;
  beforeFinalizeRevisionAttempts: number;
  silentStopNudges: number;
};

export function createEmbeddedRunTerminalRetryState(
  scribe?: unknown,
): EmbeddedRunTerminalRetryState {
  const memoryScribe = createMemoryScribeWork(scribe);
  return {
    completionCheck: {
      unfinishedPlan: false,
      ...(memoryScribe ? { memoryScribe } : {}),
    },
    reasoningOnlyAttempts: 0,
    emptyResponseAttempts: 0,
    textToolCallAttempts: 0,
    missingAssistantAttempts: 0,
    compactionContinuationAttempts: 0,
    beforeFinalizeRevisionAttempts: 0,
    silentStopNudges: 0,
  };
}
