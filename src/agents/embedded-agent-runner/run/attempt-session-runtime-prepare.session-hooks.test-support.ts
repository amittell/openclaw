import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi, type Mock } from "vitest";
import { Agent } from "../../runtime/index.js";
import { sessionManagerReadTranscriptBranch } from "../../sessions/session-manager-view-types.js";
import { createZeroUsageFixture } from "../../test-helpers/usage-fixtures.js";
import { prepareEmbeddedAttemptSessionRuntime } from "./attempt-session-runtime-prepare.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type PreparedSessionFixture = {
  order: string[];
  activeSession: object;
  agentSession: { trustedLocalMediaToolNames: ReadonlySet<string> };
  sessionManager: {
    setTrustedLocalMediaToolNames: Mock<(names: ReadonlySet<string>) => void>;
    [sessionManagerReadTranscriptBranch]: () => unknown;
  };
  promptState: { toolResults: unknown };
  getUserTranscriptContexts: unknown;
  abortActiveSession: unknown;
  buildAbortSettlePromise: unknown;
  externalAbortController: { setActiveSessionAbort: Mock };
  onSessionYieldReady: Mock;
  resources: { buildAbortSettlePromise?: unknown; getUserTranscriptContexts?: unknown };
  input: Parameters<typeof prepareEmbeddedAttemptSessionRuntime>[0];
  prepare: () => ReturnType<typeof prepareEmbeddedAttemptSessionRuntime>;
};

type PreparedSessionMocks = Record<
  "restoreProjections" | "prepareSessionBoundary" | "installContextGuards",
  Mock
>;

// Fork carries: hooks prepareEmbeddedAttemptSessionRuntime installs on the session it prepares.
// The caller's fixture mocks every other preparation stage and records their order. The
// ownership-order case is upstream's, moved here with the fork's trust-handoff step in its
// order: v2026.12.1 left the caller's test file at its 1,000-line cap.
export function registerPreparedSessionHookTests(
  createFixture: () => PreparedSessionFixture,
  mocks: PreparedSessionMocks,
) {
  describe("ownership-safe preparation order", () => {
    it("prepares the session runtime in ownership-safe order and keeps prompt state live", async () => {
      const fixture = createFixture();

      const result = await fixture.prepare();

      expect(mocks.restoreProjections).toHaveBeenCalledWith(
        fixture.promptState.toolResults,
        fixture.sessionManager[sessionManagerReadTranscriptBranch](),
      );
      expect(fixture.order.join(" ")).toBe(
        "manager own-sessionManager own-ownsSessionManager prompt-state own-promptStateLease own-getUserTranscriptContexts " +
          "agent-session own-session trust-handoff owned-boundary boundary settle-tracker arm-session-abort " +
          "own-buildAbortSettlePromise own-yield context-guards own-removeToolResultContextGuard cache-trace " +
          "payload-logger trajectory own-trajectoryRecorder transport",
      );
      expect(result.sessionPromptState).toBe(fixture.promptState);
      expect(result.toolResultPromptProjectionState).toBe(fixture.promptState.toolResults);
      expect(result.state).toEqual({
        currentTurnImageFailureCount: 0,
        prePromptMessageCount: 2,
        promptCache: undefined,
        systemPromptText: "runtime prompt",
      });
      expect(mocks.prepareSessionBoundary).toHaveBeenCalledWith(
        expect.objectContaining({
          abortSignal: fixture.input.runAbortSignal,
          getUserTranscriptContexts: fixture.getUserTranscriptContexts,
          preparedUserTurnMessage: { role: "user", content: "hello" },
        }),
      );
      expect(fixture.externalAbortController.setActiveSessionAbort).toHaveBeenCalledWith(
        fixture.abortActiveSession,
      );
      expect(fixture.resources.buildAbortSettlePromise).toBe(fixture.buildAbortSettlePromise);
      expect(fixture.resources.getUserTranscriptContexts).toBe(fixture.getUserTranscriptContexts);
      expect(fixture.onSessionYieldReady).toHaveBeenCalledWith({
        abortActiveSession: fixture.abortActiveSession,
        activeSession: fixture.activeSession,
      });

      result.state.prePromptMessageCount = 7;
      // SAFETY: the guard only reads promptCache back; a partial cache usage object stands in for it.
      result.state.promptCache = { cacheRead: 3 } as never;
      result.state.systemPromptText = "updated prompt";
      const guardInput = mocks.installContextGuards.mock.calls[0]?.[0];
      expect(guardInput.getPrePromptMessageCount()).toBe(7);
      expect(guardInput.getPromptCache()).toEqual({ cacheRead: 3 });
      expect(guardInput.getPromptCacheRetention()).toBe("long");
      expect(guardInput.getCompactionReplayEnabled()).toBe(true);
      expect(guardInput.getSystemPrompt()).toBe("updated prompt");
      guardInput.onCurrentTurnImageFailure(2);
      guardInput.onCurrentTurnImageFailure(1);
      expect(result.state.currentTurnImageFailureCount).toBe(2);
    });
  });

  describe("trusted local-media handoff", () => {
    it("hands the session manager live delivery's own trusted local-media Set", async () => {
      const fixture = createFixture();

      await fixture.prepare();

      // The guard must hold live delivery's own Set: refreshTools mutates it in place.
      expect(fixture.sessionManager.setTrustedLocalMediaToolNames).toHaveBeenCalledOnce();
      expect(fixture.sessionManager.setTrustedLocalMediaToolNames.mock.calls[0]?.[0]).toBe(
        fixture.agentSession.trustedLocalMediaToolNames,
      );
    });
  });

  describe("tool-free settled-turn finalization", () => {
    const model: Model = {
      id: "test-model",
      name: "Test Model",
      api: "openai-completions",
      provider: "test-provider",
      baseUrl: "https://example.test",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000,
      maxTokens: 1_000,
    };

    function response(content: AssistantMessage["content"]): AssistantMessage {
      return {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: createZeroUsageFixture(),
        stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
        timestamp: Date.now(),
      };
    }

    /** The measured model: it calls an unavailable tool, then answers once told it is missing. */
    async function runPreparedAgentLoop(attempt: Partial<EmbeddedRunAttemptParams>) {
      const responses = [
        response([{ type: "toolCall", id: "call-write", name: "write", arguments: {} }]),
        response([{ type: "text", text: "The final answer." }]),
      ];
      const streamFn = vi.fn(() => {
        const message = responses[Math.min(streamFn.mock.calls.length, responses.length) - 1]!;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
          stream.end();
        });
        return stream;
      });
      const agent = new Agent({ initialState: { model, tools: [] }, streamFn });
      const fixture = createFixture();
      Object.assign(fixture.activeSession, { agent });
      Object.assign(fixture.input.attempt, attempt);
      await prepareEmbeddedAttemptSessionRuntime(fixture.input);
      await agent.prompt("Summarize the settled work.");
      return { agent, streamFn };
    }

    it("ends at the first tool call instead of answering Tool not found with another model call", async () => {
      const { agent, streamFn } = await runPreparedAgentLoop({
        operation: "settled-tool-finalization",
        disableTools: true,
      });

      expect(streamFn).toHaveBeenCalledOnce();
      expect(agent.state.messages.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
      ]);
    });

    it("keeps answering tool errors in ordinary tools-disabled attempts", async () => {
      const { streamFn } = await runPreparedAgentLoop({ operation: "attempt", disableTools: true });

      expect(streamFn).toHaveBeenCalledTimes(2);
    });
  });
}
