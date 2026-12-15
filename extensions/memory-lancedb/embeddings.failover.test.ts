import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryConfig } from "./config.js";

const openAiMocks = vi.hoisted(() => ({
  /** baseURL -> handler, so each attempt is attributable to one endpoint. */
  handlers: new Map<string, (timeoutMs?: number) => Promise<unknown>>(),
  calls: [] as Array<{ baseURL: string; timeoutMs?: number }>,
}));

vi.mock("openai", () => ({
  default: class MockOpenAI {
    constructor(private options: { apiKey: string; baseURL?: string }) {}
    post = async (_path: string, init: { timeout?: number }) => {
      const baseURL = this.options.baseURL ?? "";
      openAiMocks.calls.push({ baseURL, timeoutMs: init.timeout });
      const handler = openAiMocks.handlers.get(baseURL);
      if (!handler) {
        throw new Error(`unexpected embedding endpoint: ${baseURL}`);
      }
      return await handler(init.timeout);
    };
  },
}));

const { createEmbeddings, isMemoryRecallTimeoutError } = await import("./embeddings.js");

const PRIMARY = "http://primary.test/v1";
const FALLBACK = "http://fallback.test/v1";

function createApi(): OpenClawPluginApi {
  const config = {};
  return {
    config,
    runtime: {
      config: { current: () => config },
      agent: { resolveAgentDir: () => "/tmp/openclaw-agent" },
    },
  } as unknown as OpenClawPluginApi;
}

function embeddingConfig(overrides: Partial<MemoryConfig["embedding"]> = {}) {
  return {
    provider: "openai",
    apiKey: "sk-test",
    model: "text-embedding-3-small",
    baseUrl: PRIMARY,
    fallbackBaseUrl: FALLBACK,
    ...overrides,
  } as MemoryConfig["embedding"];
}

function vectorResponse(value: number) {
  return { data: [{ embedding: [value, value, value] }] };
}

function endpointDown() {
  return Promise.reject(new Error("ECONNREFUSED"));
}

beforeEach(() => {
  openAiMocks.handlers.clear();
  openAiMocks.calls.length = 0;
});

describe("memory-lancedb embedding endpoint failover", () => {
  it("uses only the primary when no fallback is configured", async () => {
    openAiMocks.handlers.set(PRIMARY, async () => vectorResponse(1));
    const embeddings = createEmbeddings(createApi());

    const vector = await embeddings.embed(
      "main",
      "hello",
      embeddingConfig({ fallbackBaseUrl: undefined }),
    );

    expect(vector).toEqual([1, 1, 1]);
    expect(openAiMocks.calls.map((c) => c.baseURL)).toEqual([PRIMARY]);
  });

  it("fails over to the fallback endpoint when the primary is unreachable", async () => {
    openAiMocks.handlers.set(PRIMARY, endpointDown);
    openAiMocks.handlers.set(FALLBACK, async () => vectorResponse(2));
    const embeddings = createEmbeddings(createApi());

    const vector = await embeddings.embed("main", "hello", embeddingConfig());

    expect(vector).toEqual([2, 2, 2]);
    expect(openAiMocks.calls.map((c) => c.baseURL)).toEqual([PRIMARY, FALLBACK]);
  });

  it("skips an endpoint that is still inside its failure cooldown", async () => {
    openAiMocks.handlers.set(PRIMARY, endpointDown);
    openAiMocks.handlers.set(FALLBACK, async () => vectorResponse(3));
    const embeddings = createEmbeddings(createApi());

    await embeddings.embed("main", "first", embeddingConfig());
    openAiMocks.calls.length = 0;
    await embeddings.embed("main", "second", embeddingConfig());

    // The primary is cooling down, so the second call goes straight to the fallback.
    expect(openAiMocks.calls.map((c) => c.baseURL)).toEqual([FALLBACK]);
  });

  it("splits the caller's timeout budget across candidate endpoints", async () => {
    openAiMocks.handlers.set(PRIMARY, endpointDown);
    openAiMocks.handlers.set(FALLBACK, async () => vectorResponse(4));
    const embeddings = createEmbeddings(createApi());

    await embeddings.embed("main", "hello", embeddingConfig(), 10_000);

    // Two candidates share the 10s budget, so neither can consume it all.
    expect(openAiMocks.calls.map((c) => c.timeoutMs)).toEqual([5000, 5000]);
  });

  it("does not burn the fallback on a rejected-dimensions request shape", async () => {
    const dimensionsRejected = Object.assign(new Error("unknown_parameter: dimensions"), {
      status: 400,
    });
    openAiMocks.handlers.set(PRIMARY, async () => {
      throw dimensionsRejected;
    });
    // Second attempt on the primary is the retry without `dimensions`.
    const embeddings = createEmbeddings(createApi());

    await expect(
      embeddings.embed("main", "hello", embeddingConfig({ dimensions: 256 })),
    ).rejects.toThrow(/dimensions/);

    // Both attempts stay on the primary (the second is the retry without
    // `dimensions`); a bad request shape must never consume the fallback.
    expect(openAiMocks.calls.map((c) => c.baseURL)).toEqual([PRIMARY, PRIMARY]);
    expect(openAiMocks.calls.some((c) => c.baseURL === FALLBACK)).toBe(false);
  });

  it.each([400, 413, 422])(
    "lets the fallback answer after the primary rejects a request with HTTP %i, then tries the primary first",
    async (status) => {
      let rejectNext = true;
      openAiMocks.handlers.set(PRIMARY, async () => {
        if (rejectNext) {
          rejectNext = false;
          throw Object.assign(new Error("input is too long"), { status });
        }
        return vectorResponse(5);
      });
      openAiMocks.handlers.set(FALLBACK, async () => vectorResponse(6));
      const embeddings = createEmbeddings(createApi());

      const rejectedByPrimary = await embeddings.embed("main", "oversized", embeddingConfig());
      const next = await embeddings.embed("main", "valid", embeddingConfig());

      // The rejection said nothing about the primary's health, so it took no cooldown.
      expect(rejectedByPrimary).toEqual([6, 6, 6]);
      expect(next).toEqual([5, 5, 5]);
      expect(openAiMocks.calls.map((c) => c.baseURL)).toEqual([PRIMARY, FALLBACK, PRIMARY]);
    },
  );

  it("classifies an all-endpoints failure by the last endpoint's error", async () => {
    const rejected = () => Object.assign(new Error("input is too long"), { status: 413 });
    const timedOut = () =>
      Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" });
    const failureOf = async (primary: Error, fallback: Error) => {
      openAiMocks.handlers.set(PRIMARY, async () => {
        throw primary;
      });
      openAiMocks.handlers.set(FALLBACK, async () => {
        throw fallback;
      });
      try {
        await createEmbeddings(createApi()).embed("main", "hello", embeddingConfig());
      } catch (error) {
        return error;
      }
      throw new Error("expected every endpoint to fail");
    };

    const rejectedThenTimedOut = await failureOf(rejected(), timedOut());
    const timedOutThenRejected = await failureOf(timedOut(), rejected());

    expect(isMemoryRecallTimeoutError(rejectedThenTimedOut)).toBe(true);
    expect(isMemoryRecallTimeoutError(timedOutThenRejected)).toBe(false);
    expect(openAiMocks.calls.map((c) => c.baseURL)).toEqual([PRIMARY, FALLBACK, PRIMARY, FALLBACK]);
  });

  it("still fails over and cools down when the primary answers with a server error", async () => {
    openAiMocks.handlers.set(PRIMARY, async () => {
      throw Object.assign(new Error("service unavailable"), { status: 503 });
    });
    openAiMocks.handlers.set(FALLBACK, async () => vectorResponse(7));
    const embeddings = createEmbeddings(createApi());

    await embeddings.embed("main", "first", embeddingConfig());
    const vector = await embeddings.embed("main", "second", embeddingConfig());

    expect(vector).toEqual([7, 7, 7]);
    expect(openAiMocks.calls.map((c) => c.baseURL)).toEqual([PRIMARY, FALLBACK, FALLBACK]);
  });

  it("surfaces the last error when every endpoint fails", async () => {
    openAiMocks.handlers.set(PRIMARY, endpointDown);
    openAiMocks.handlers.set(FALLBACK, async () => {
      throw new Error("fallback exploded");
    });
    const embeddings = createEmbeddings(createApi());

    await expect(embeddings.embed("main", "hello", embeddingConfig())).rejects.toThrow(
      /fallback exploded/,
    );
    expect(openAiMocks.calls.map((c) => c.baseURL)).toEqual([PRIMARY, FALLBACK]);
  });
});
