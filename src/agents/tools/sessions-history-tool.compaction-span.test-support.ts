import { Value } from "typebox/value";
import { expect, it } from "vitest";
import {
  historyFixture,
  readHistoryDetails,
  requireGatewayRequest,
} from "./sessions-history-tool.test-support.js";

function readMessageSeq(message: unknown): number | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const meta = (message as Record<string, unknown>)["__openclaw"];
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const seq = (meta as Record<string, unknown>).seq;
  return typeof seq === "number" ? seq : undefined;
}

// Fork carry: sessions_history's compactionId span read. Registered from
// sessions-history-tool.test.ts, whose config hooks and logging fixture these cases use;
// v2026.12.1 left that file at its 1,000-line cap.
export function registerCompactionSpanHistoryTests(
  useLoggingConfig: (name: string, logging: Record<string, unknown>) => void,
) {
  it("reads a compaction span with tool filtering and paging", async () => {
    useLoggingConfig("span-redaction-off.json", { redactSensitive: "off" });
    const span = [
      { role: "tool", content: "hidden", __openclaw: { seq: 3 } },
      {
        role: "assistant",
        content: "OPENROUTER_API_KEY=sk-or-v1-abcdef0123456789",
        __openclaw: { seq: 4 },
      },
      { role: "user", content: "newest shadowed", __openclaw: { seq: 5 } },
    ];
    const { tool, requests } = historyFixture((request) =>
      (request.params as { compactionId?: string }).compactionId === "checkpoint-1"
        ? { messages: span, offset: 0, nextOffset: 3, hasMore: true, totalMessages: 5 }
        : { messages: [{ role: "user", content: "live tail" }] },
    );

    const result = await tool.execute("span", {
      sessionKey: "main",
      compactionId: "checkpoint-1",
      limit: 3,
    });
    const withTools = await tool.execute("span-tools", {
      sessionKey: "main",
      compactionId: "checkpoint-1",
      includeTools: true,
    });
    const details = readHistoryDetails(result);

    expect(requireGatewayRequest(requests, "chat.history").params).toMatchObject({
      sessionKey: "main",
      compactionId: "checkpoint-1",
      limit: 3,
    });
    expect(details.messages).toHaveLength(2);
    // #169063: recalled transcript text is preserved; masking stays at log boundaries.
    expect(JSON.stringify(details)).toContain("sk-or-v1-abcdef0123456789");
    expect(details).toMatchObject({
      contentRedacted: false,
      truncated: false,
      shadowedCount: 5,
      returnedCount: 2,
      offset: 0,
      // #197807: the next window starts at the reader's nextOffset, not at a count of display rows.
      nextOffset: 3,
      hasMore: true,
      totalMessages: 5,
    });
    expect((readHistoryDetails(withTools).messages as unknown[]).length).toBe(3);
    expect(Value.Check(tool.outputSchema!, details)).toBe(true);
  });

  it("re-reads a smaller span window at the byte cap and pages from the reader's offset", async () => {
    const span = Array.from({ length: 30 }, (_, index) => ({
      role: "assistant",
      content: `shadowed-${index + 1} ${"x".repeat(10_000)}`,
      __openclaw: { seq: index + 1 },
    }));
    // The reader honors `limit` with the newest rows of the span, as chat.history does.
    const { tool, requests } = historyFixture((request) => {
      const limit = (request.params as { limit?: number }).limit ?? span.length;
      const messages = span.slice(-limit);
      return {
        messages,
        offset: 0,
        nextOffset: messages.length,
        hasMore: messages.length < span.length,
        totalMessages: span.length,
      };
    });

    const details = readHistoryDetails(
      await tool.execute("span-cap", { sessionKey: "main", compactionId: "checkpoint-1" }),
    );
    const returned = details.messages as unknown[];
    const reads = requests
      .filter((request) => request.method === "chat.history")
      .map((request) => request.params as { compactionId?: string; limit?: number });

    // #197807: the byte cap asks the reader for a smaller complete window instead of splicing.
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.every((params) => params.compactionId === "checkpoint-1")).toBe(true);
    expect(reads.at(-1)?.limit).toBe(returned.length);
    expect(returned.length).toBeGreaterThan(0);
    expect(returned.length).toBeLessThan(span.length);
    expect(readMessageSeq(returned.at(-1))).toBe(span.length);
    expect(details).toMatchObject({
      shadowedCount: 30,
      returnedCount: returned.length,
      truncated: true,
      droppedMessages: true,
      hasMore: true,
      nextOffset: returned.length,
    });
  });

  it("surfaces the gateway rejection for an id that is not a compaction checkpoint", async () => {
    const rejection =
      'compactionId "nope" is not a compaction checkpoint in this session; compaction rows in history carry __openclaw.kind "compaction" and the id in __openclaw.id';
    const { tool } = historyFixture((request) => {
      if ((request.params as { compactionId?: string }).compactionId) {
        throw new Error(rejection);
      }
      return { messages: [{ role: "user", content: "live tail" }] };
    });

    await expect(
      tool.execute("bad-id", { sessionKey: "main", compactionId: "nope" }),
    ).rejects.toThrow(rejection);
  });
}
