import type { Model } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../usage.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import type { AgentSessionEvent } from "./agent-session-types.js";
import { checkpointText } from "./compaction/checkpoint.test-support.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

registerAgentSessionLoopTestLifecycle();

function seedSession() {
  const sessionManager = SessionManager.inMemory();
  sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
  sessionManager.appendMessage({
    ...createAssistant(testModel, [{ type: "text", text: "old answer" }]),
    timestamp: 2,
  });
  sessionManager.appendMessage({ role: "user", content: "latest prompt", timestamp: 3 });
  return sessionManager;
}

function collectCompactionEnds(session: Awaited<ReturnType<typeof createTestSession>>["session"]) {
  const events: Array<Extract<AgentSessionEvent, { type: "compaction_end" }>> = [];
  session.subscribe((event) => {
    if (event.type === "compaction_end") {
      events.push(event);
    }
  });
  return events;
}

describe("AgentSession compaction commit guards", () => {
  it("refuses to commit when the session leaf moves during summarization", async () => {
    const sessionManager = seedSession();
    let concurrentAppendId: string | undefined;
    streamMocks.streamSimple.mockImplementation((activeModel: Model) => {
      // A concurrent append lands while the summarizer is in flight.
      concurrentAppendId ??= sessionManager.appendMessage({
        role: "user",
        content: "concurrent append",
        timestamp: 4,
      });
      return createAssistantResultStream(
        createAssistant(activeModel, [{ type: "text", text: checkpointText() }]),
      );
    });
    const { session } = await createTestSession({
      sessionManager,
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false, reserveTokens: 1_000, keepRecentTokens: 1 },
        retry: { enabled: false },
      }),
    });
    const compactionEnds = collectCompactionEnds(session);

    await expect(session.compact()).rejects.toThrow(/leaf moved/);

    expect(compactionEnds.map((event) => event.outcome)).toEqual([
      { status: "skipped", reason: expect.stringContaining("leaf moved") },
    ]);
    expect(sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
    // Nothing is committed over the concurrent append; 12.15's #214648 still records the billed
    // summary request after it, as it does for every refused compaction.
    const branch = sessionManager.getBranch();
    const appended = branch.findIndex((entry) => entry.id === concurrentAppendId);
    expect(appended).toBeGreaterThanOrEqual(0);
    expect(branch.slice(appended + 1)).toEqual([
      expect.objectContaining({ type: "custom", customType: COMPACTION_ATTEMPT_CUSTOM_TYPE }),
    ]);
  });
});
