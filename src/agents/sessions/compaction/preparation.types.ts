import type { CompactionSettings } from "../../../../packages/agent-core/src/harness/compaction/compaction.js";

export type CompactionRequestBudget = Readonly<{
  contextWindow: number;
  reserveTokens: number;
  fixedTokens: number;
  pendingTokens: number;
  pendingQueuedContextTokens?: number;
  pendingUserTokens?: number;
  pendingUserIdempotencyKey?: string;
}>;

export type CompactionRequestConstraints = Readonly<{
  requestBudget?: CompactionRequestBudget;
  requestFromEntryId?: string;
  pendingUserEntryId?: string;
  minimumTail?: true;
}>;

export type AgentCompactionPreparationOptions = CompactionRequestConstraints & {
  itemId: string;
  /**
   * Id the committed boundary will carry, generated before planning. The fork's checkpoint line
   * renders it and token estimates read its characters, so pricing needs the same id.
   */
  checkpointEntryId?: string;
  settings: CompactionSettings;
  mode: "manual" | "auto";
  requestState?: "unresolved";
};
