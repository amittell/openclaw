import * as lancedb from "@lancedb/lancedb";
import { clearMemoryPluginState } from "openclaw/plugin-sdk/memory-host-core";
import { afterEach, describe, test, expect, vi } from "vitest";
import {
  buildMockApiForRefresh,
  createAgentScopedSchemaMock,
  createAgentScopedVectorQuery,
  invokeEmbeddingCreate,
  materializeRegisteredTool,
  registerTestPlugin,
} from "./index.test-support.js";
import { MemoryDB } from "./lancedb-store.js";
import { installTmpDirHarness } from "./test-helpers.js";

// MemoryDB replaces a row in one commit: mergeInsert("id").whenMatchedUpdateAll({ where }).execute(table).
function createMergeInsertMock(
  execute: ReturnType<typeof vi.fn> = vi.fn(async () => ({ numUpdatedRows: 1 })),
) {
  const whenMatchedUpdateAll = vi.fn(() => ({ execute }));
  return { mergeInsert: vi.fn(() => ({ whenMatchedUpdateAll })), whenMatchedUpdateAll, execute };
}

// The merge source is one explicit-schema Arrow table, not a row array.
function mergedRow(execute: ReturnType<typeof vi.fn>, call: number): Record<string, unknown> {
  const table = execute.mock.calls[call]?.[0] as import("apache-arrow").Table | undefined;
  return table?.get(0)?.toJSON() ?? {};
}

describe("memory plugin e2e", () => {
  const { getDbPath, getTmpDir } = installTmpDirHarness({ prefix: "openclaw-memory-test-" });

  afterEach(() => {
    clearMemoryPluginState();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  test("memory_refresh replace rewrites the row in one merge commit and writes the audit log", async () => {
    const existingId = "bbbbbbbb-0000-0000-0000-000000000001";
    const existingEntry = {
      id: existingId,
      text: "Old memory text that will be replaced",
      vector: [0.1, 0.2, 0.3],
      importance: 0.7,
      category: "fact",
      createdAt: 1000,
    };

    const embeddingsCreate = vi.fn(async () => ({
      data: [{ embedding: [0.15, 0.25, 0.35] }],
    }));
    const tableAdd = vi.fn(async () => undefined);
    const tableDelete = vi.fn(async () => ({ numDeletedRows: 1 }));
    const merge = createMergeInsertMock();
    const toArray = vi.fn(async () => [existingEntry]);
    const queryWhere = vi.fn(() => ({ toArray }));
    const searchToArray = vi.fn(async () => []);
    const searchLimit = vi.fn(() => ({ toArray: searchToArray }));
    const vectorSearch = vi.fn(() => ({ limit: searchLimit }));

    vi.resetModules();
    vi.doMock("openai", () => ({
      default: class MockOpenAI {
        post = vi.fn((_path: string, opts: { body?: unknown }) =>
          invokeEmbeddingCreate(embeddingsCreate, opts.body),
        );
      },
    }));
    vi.doMock("./lancedb-runtime.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./lancedb-runtime.js")>()),
      loadLanceDbModule: vi.fn(async () => ({
        connect: vi.fn(async () => ({
          tableNames: vi.fn(async () => ["memories"]),
          openTable: vi.fn(async () => ({
            schema: createAgentScopedSchemaMock(),
            checkoutLatest: vi.fn(async () => undefined),
            vectorSearch,
            query: vi.fn(() => ({ where: queryWhere })),
            countRows: vi.fn(async () => 1),
            add: tableAdd,
            delete: tableDelete,
            mergeInsert: merge.mergeInsert,
          })),
        })),
      })),
    }));

    try {
      const { default: memoryPluginUnderTest } = await import("./index.js");
      const registeredTools: any[] = [];

      // Isolate the audit log under the test tmp state dir.
      vi.stubEnv("OPENCLAW_STATE_DIR", `${getTmpDir()}/.openclaw`);

      let result: any;
      try {
        const mockApi = buildMockApiForRefresh({
          dbPath: getDbPath(),
          embeddingsCreate,
          vectorSearch,
          queryWhere,
          tableAdd,
          tableDelete,
          registeredTools,
        });
        registerTestPlugin(memoryPluginUnderTest, mockApi);

        const refreshTool = materializeRegisteredTool(
          registeredTools.find((t) => t.opts?.name === "memory_refresh")?.tool,
        );
        if (!refreshTool) {
          throw new Error("expected memory_refresh tool registration");
        }
        expect(refreshTool.execute).toBeTypeOf("function");

        result = await refreshTool.execute("test-refresh-replace", {
          text: "Updated memory text with new information",
          category: "fact",
          importance: 0.9,
          memoryId: existingId,
        });
      } finally {
        vi.unstubAllEnvs();
      }

      expect(result).toBeDefined();
      expect(result.details.operation).toBe("replaced");
      expect(result.details.old_id).toBe(existingId);
      expect(result.details.new_id).toBeDefined();
      expect(result.details.old_text_preview).toContain("Old memory");

      // One merge on id rewrites the row; nothing deletes it first.
      expect(merge.mergeInsert).toHaveBeenCalledWith("id");
      expect(merge.whenMatchedUpdateAll).toHaveBeenCalledWith({ where: "target.agentId = 'main'" });
      expect(merge.execute).toHaveBeenCalledTimes(1);
      const mergeCall = mergedRow(merge.execute, 0);
      expect(mergeCall.id).toBe(existingId);
      expect(mergeCall.text).toBe("Updated memory text with new information");
      expect(mergeCall.importance).toBe(0.9);
      expect(tableDelete).not.toHaveBeenCalled();
      expect(tableAdd).not.toHaveBeenCalled();

      // Check audit log was written
      const auditLogPath = `${getTmpDir()}/.openclaw/memory/refresh-audit.jsonl`;
      const fsPromises = await import("node:fs/promises");
      const auditContent = await fsPromises.readFile(auditLogPath, "utf8").catch(() => null);
      expect(auditContent).not.toBeNull();
      const auditLine = JSON.parse(auditContent!.trim());
      expect(auditLine.operation).toBe("replaced");
      expect(auditLine.old_id).toBe(existingId);
      expect(auditLine.new_id).toBeDefined();
      // Memory text is intentionally NOT written to audit logs to protect user privacy
      expect(auditLine.old_text).toBeUndefined();
      expect(auditLine.new_text).toBeUndefined();
      expect(auditLine.ts).toBeGreaterThan(0);

      // Audit log directory and file must not be world-readable: the file
      // contains memory ids and timestamps that should not leak across users
      // on shared hosts where the process umask is permissive (e.g. 0o022).
      // On non-POSIX platforms (Windows) mode bits are not meaningfully
      // enforced, so skip the assertion there.
      if (process.platform !== "win32") {
        const fileStat = await fsPromises.stat(auditLogPath);
        expect(fileStat.mode & 0o777).toBe(0o600);
        const dirStat = await fsPromises.stat(`${getTmpDir()}/.openclaw/memory`);
        expect(dirStat.mode & 0o777).toBe(0o700);
      }
    } finally {
      vi.doUnmock("openai");
      vi.doUnmock("./lancedb-runtime.js");
      vi.resetModules();
    }
  });

  test("memory_refresh replace handles typed-array stored vectors from LanceDB", async () => {
    const existingId = "bbbbbbbb-0000-0000-0000-000000000002";
    const existingEntry = {
      id: existingId,
      text: "Old memory text stored with a typed vector",
      vector: new Float32Array([0.1, 0.2, 0.3]),
      importance: 0.7,
      category: "fact",
      createdAt: 1000,
    };

    const embeddingsCreate = vi.fn(async () => ({
      data: [{ embedding: [0.15, 0.25, 0.35] }],
    }));
    const tableAdd = vi.fn(async () => undefined);
    const tableDelete = vi.fn(async () => ({ numDeletedRows: 1 }));
    const merge = createMergeInsertMock();
    const toArray = vi.fn(async () => [existingEntry]);
    const queryWhere = vi.fn(() => ({ toArray }));
    const vectorSearch = vi.fn(() => ({
      limit: vi.fn(() => ({ toArray: vi.fn(async () => []) })),
    }));

    vi.resetModules();
    vi.doMock("openai", () => ({
      default: class MockOpenAI {
        post = vi.fn((_path: string, opts: { body?: unknown }) =>
          invokeEmbeddingCreate(embeddingsCreate, opts.body),
        );
      },
    }));
    vi.doMock("./lancedb-runtime.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./lancedb-runtime.js")>()),
      loadLanceDbModule: vi.fn(async () => ({
        connect: vi.fn(async () => ({
          tableNames: vi.fn(async () => ["memories"]),
          openTable: vi.fn(async () => ({
            schema: createAgentScopedSchemaMock(),
            checkoutLatest: vi.fn(async () => undefined),
            vectorSearch,
            query: vi.fn(() => ({ where: queryWhere })),
            countRows: vi.fn(async () => 1),
            add: tableAdd,
            delete: tableDelete,
            mergeInsert: merge.mergeInsert,
          })),
        })),
      })),
    }));

    try {
      const { default: memoryPluginUnderTest } = await import("./index.js");
      const registeredTools: any[] = [];
      const mockApi = buildMockApiForRefresh({
        dbPath: getDbPath(),
        embeddingsCreate,
        vectorSearch,
        queryWhere,
        tableAdd,
        tableDelete,
        registeredTools,
      });
      registerTestPlugin(memoryPluginUnderTest, mockApi);

      const refreshTool = materializeRegisteredTool(
        registeredTools.find((t) => t.opts?.name === "memory_refresh")?.tool,
      );
      if (!refreshTool) {
        throw new Error("expected memory_refresh tool registration");
      }
      expect(refreshTool.execute).toBeTypeOf("function");

      const result = await refreshTool.execute("test-refresh-typed-vector", {
        text: "Updated memory text with normalized stored vector",
        memoryId: existingId,
      });

      expect(result.details.operation).toBe("replaced");
      expect(merge.execute).toHaveBeenCalledTimes(1);
      expect(tableDelete).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("openai");
      vi.doUnmock("./lancedb-runtime.js");
      vi.resetModules();
    }
  });

  test("memory_refresh failed replace leaves the original row: nothing deletes it first", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", `${getTmpDir()}/.openclaw`);
    const existingId = "dddddddd-0000-0000-0000-000000000001";
    const existingEntry = {
      id: existingId,
      text: "Original memory that must survive",
      vector: [0.1, 0.2, 0.3],
      importance: 0.8,
      category: "fact",
      createdAt: 1000,
    };

    const embeddingsCreate = vi.fn(async () => ({
      data: [{ embedding: [0.15, 0.25, 0.35] }],
    }));
    const tableDelete = vi.fn(async () => ({ numDeletedRows: 1 }));
    const toArray = vi.fn(async () => [existingEntry]);
    const queryWhere = vi.fn(() => ({ toArray }));
    const vectorSearch = vi.fn(() =>
      createAgentScopedVectorQuery(vi.fn(() => ({ toArray: vi.fn(async () => []) }))),
    );

    const tableAdd = vi.fn(async () => undefined);
    const merge = createMergeInsertMock(
      vi.fn(async () => {
        throw new Error("Simulated merge failure");
      }),
    );

    vi.resetModules();
    vi.doMock("openai", () => ({
      default: class MockOpenAI {
        post = vi.fn((_path: string, opts: { body?: unknown }) =>
          invokeEmbeddingCreate(embeddingsCreate, opts.body),
        );
      },
    }));
    vi.doMock("./lancedb-runtime.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./lancedb-runtime.js")>()),
      loadLanceDbModule: vi.fn(async () => ({
        connect: vi.fn(async () => ({
          tableNames: vi.fn(async () => ["memories"]),
          openTable: vi.fn(async () => ({
            schema: createAgentScopedSchemaMock(),
            checkoutLatest: vi.fn(async () => undefined),
            vectorSearch,
            query: vi.fn(() => ({ where: queryWhere })),
            countRows: vi.fn(async () => 1),
            add: tableAdd,
            delete: tableDelete,
            mergeInsert: merge.mergeInsert,
          })),
        })),
      })),
    }));

    try {
      const { default: memoryPluginUnderTest } = await import("./index.js");
      const registeredTools: any[] = [];
      const mockApi = buildMockApiForRefresh({
        dbPath: getDbPath(),
        embeddingsCreate,
        vectorSearch,
        queryWhere,
        tableAdd,
        tableDelete,
        registeredTools,
      });
      registerTestPlugin(memoryPluginUnderTest, mockApi);

      const refreshTool = materializeRegisteredTool(
        registeredTools.find((t) => t.opts?.name === "memory_refresh")?.tool,
      );
      if (!refreshTool) {
        throw new Error("expected memory_refresh tool registration");
      }
      expect(refreshTool.execute).toBeTypeOf("function");

      const result = await refreshTool.execute("test-refresh-failed-merge", {
        text: "New text that will fail to merge",
        memoryId: existingId,
      });

      expect(result.details).toEqual({
        operation: "error",
        error: "replace_failed",
        success: false,
        memoryId: existingId,
      });
      expect(result.content[0].text).toContain(`memory ${existingId} is unchanged`);
      expect(result.content[0].text).toContain("Simulated merge failure");
      // The failed merge was the only write: the original row was never deleted.
      expect(merge.execute).toHaveBeenCalledTimes(1);
      expect(tableDelete).not.toHaveBeenCalled();
      expect(tableAdd).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("openai");
      vi.doUnmock("./lancedb-runtime.js");
      vi.resetModules();
    }
  });

  test("memory_refresh replace inherits category and importance from existing when not provided", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", `${getTmpDir()}/.openclaw`);
    const existingId = "eeeeeeee-0000-0000-0000-000000000001";
    const existingEntry = {
      id: existingId,
      text: "Old memory text",
      vector: [0.1, 0.2, 0.3],
      importance: 0.9, // non-default, to verify it is inherited
      category: "decision" as const,
      createdAt: 1000,
    };

    const embeddingsCreate = vi.fn(async () => ({
      data: [{ embedding: [0.15, 0.25, 0.35] }],
    }));
    const tableAdd = vi.fn(async () => undefined);
    const tableDelete = vi.fn(async () => ({ numDeletedRows: 1 }));
    const merge = createMergeInsertMock();
    const toArray = vi.fn(async () => [existingEntry]);
    const queryWhere = vi.fn(() => ({ toArray }));
    const vectorSearch = vi.fn(() =>
      createAgentScopedVectorQuery(vi.fn(() => ({ toArray: vi.fn(async () => []) }))),
    );

    vi.resetModules();
    vi.doMock("openai", () => ({
      default: class MockOpenAI {
        post = vi.fn((_path: string, opts: { body?: unknown }) =>
          invokeEmbeddingCreate(embeddingsCreate, opts.body),
        );
      },
    }));
    vi.doMock("./lancedb-runtime.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./lancedb-runtime.js")>()),
      loadLanceDbModule: vi.fn(async () => ({
        connect: vi.fn(async () => ({
          tableNames: vi.fn(async () => ["memories"]),
          openTable: vi.fn(async () => ({
            schema: createAgentScopedSchemaMock(),
            checkoutLatest: vi.fn(async () => undefined),
            vectorSearch,
            query: vi.fn(() => ({ where: queryWhere })),
            countRows: vi.fn(async () => 1),
            add: tableAdd,
            delete: tableDelete,
            mergeInsert: merge.mergeInsert,
          })),
        })),
      })),
    }));

    try {
      const { default: memoryPluginUnderTest } = await import("./index.js");
      const registeredTools: any[] = [];
      const mockApi = buildMockApiForRefresh({
        dbPath: getDbPath(),
        embeddingsCreate,
        vectorSearch,
        queryWhere,
        tableAdd,
        tableDelete,
        registeredTools,
      });
      registerTestPlugin(memoryPluginUnderTest, mockApi);

      const refreshTool = materializeRegisteredTool(
        registeredTools.find((t) => t.opts?.name === "memory_refresh")?.tool,
      );
      if (!refreshTool) {
        throw new Error("expected memory_refresh tool registration");
      }
      expect(refreshTool.execute).toBeTypeOf("function");

      // Call with only text — omit category and importance entirely.
      const result = await refreshTool.execute("test-refresh-inherit", {
        text: "Updated text only - no category or importance supplied",
        memoryId: existingId,
      });

      expect(result.details.operation).toBe("replaced");

      // The new entry must carry over the original category and importance.
      const mergeCall = mergedRow(merge.execute, 0);
      expect(mergeCall.text).toBe("Updated text only - no category or importance supplied");
      expect(mergeCall.category).toBe("decision"); // inherited from existingEntry
      expect(mergeCall.importance).toBe(0.9); // inherited from existingEntry
    } finally {
      vi.doUnmock("openai");
      vi.doUnmock("./lancedb-runtime.js");
      vi.resetModules();
    }
  });

  test("memory_refresh concurrent replace calls on same ID serialize: operations do not interleave", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", `${getTmpDir()}/.openclaw`);
    const existingId = "ffffffff-0000-0000-0000-000000000001";
    const existingEntry = {
      id: existingId,
      text: "Original text",
      vector: [0.1, 0.2, 0.3],
      importance: 0.7,
      category: "fact",
      createdAt: 1000,
    };

    // Track the order of DB operations across both concurrent calls.
    const callLog: string[] = [];

    const embeddingsCreate = vi.fn(async () => ({
      data: [{ embedding: [0.1, 0.2, 0.3] }],
    }));

    // Static mock: getById always returns the same entry regardless of prior deletes.
    const toArray = vi.fn(async () => [existingEntry]);
    const queryWhere = vi.fn(() => ({ toArray }));
    const vectorSearch = vi.fn(() =>
      createAgentScopedVectorQuery(vi.fn(() => ({ toArray: vi.fn(async () => []) }))),
    );

    // Each merge yields before it settles, so without the mutex the two calls'
    // merges would overlap: ["merge-start","merge-start","merge-end","merge-end"].
    // With the mutex the expected log is ["merge-start","merge-end","merge-start","merge-end"].
    const tableDelete = vi.fn(async () => ({ numDeletedRows: 1 }));
    const tableAdd = vi.fn(async () => undefined);
    const merge = createMergeInsertMock(
      vi.fn(async () => {
        callLog.push("merge-start");
        await new Promise<void>((r) => {
          setTimeout(r, 5);
        });
        callLog.push("merge-end");
        return { numUpdatedRows: 1 };
      }),
    );

    vi.resetModules();
    vi.doMock("openai", () => ({
      default: class MockOpenAI {
        post = vi.fn((_path: string, opts: { body?: unknown }) =>
          invokeEmbeddingCreate(embeddingsCreate, opts.body),
        );
      },
    }));
    vi.doMock("./lancedb-runtime.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./lancedb-runtime.js")>()),
      loadLanceDbModule: vi.fn(async () => ({
        connect: vi.fn(async () => ({
          tableNames: vi.fn(async () => ["memories"]),
          openTable: vi.fn(async () => ({
            schema: createAgentScopedSchemaMock(),
            checkoutLatest: vi.fn(async () => undefined),
            vectorSearch,
            query: vi.fn(() => ({ where: queryWhere })),
            countRows: vi.fn(async () => 1),
            add: tableAdd,
            delete: tableDelete,
            mergeInsert: merge.mergeInsert,
          })),
        })),
      })),
    }));

    try {
      const { default: memoryPluginUnderTest } = await import("./index.js");
      const registeredTools: any[] = [];
      const mockApi = buildMockApiForRefresh({
        dbPath: getDbPath(),
        embeddingsCreate,
        vectorSearch,
        queryWhere,
        tableAdd,
        tableDelete,
        registeredTools,
      });
      registerTestPlugin(memoryPluginUnderTest, mockApi);

      const refreshTool = materializeRegisteredTool(
        registeredTools.find((t) => t.opts?.name === "memory_refresh")?.tool,
      );
      if (!refreshTool) {
        throw new Error("expected memory_refresh tool registration");
      }
      expect(refreshTool.execute).toBeTypeOf("function");

      // Fire two replace calls simultaneously on the same memoryId.
      const [result1, result2] = await Promise.all([
        refreshTool.execute("concurrent-call-1", { text: "Update A", memoryId: existingId }),
        refreshTool.execute("concurrent-call-2", { text: "Update B", memoryId: existingId }),
      ]);

      // Both calls must complete without throwing.
      expect(result1).toBeDefined();
      expect(result2).toBeDefined();

      // Both succeed because the static mock always returns the entry.
      expect(result1.details.operation).toBe("replaced");
      expect(result2.details.operation).toBe("replaced");

      // Serialized pattern: each merge settles before the next starts.
      // The mutex guarantees it.
      expect(callLog).toEqual(["merge-start", "merge-end", "merge-start", "merge-end"]);
    } finally {
      vi.doUnmock("openai");
      vi.doUnmock("./lancedb-runtime.js");
      vi.resetModules();
    }
  });

  test("memory_refresh replace accepts the id its preview shows and keeps it across the merge", async () => {
    const existingId = "bbbbbbbb-1111-1111-1111-000000000001";
    const existingEntry = {
      id: existingId,
      text: "Original memory text",
      vector: [0.1, 0.2, 0.3],
      importance: 0.7,
      category: "fact",
      createdAt: 1000,
    };

    const embeddingsCreate = vi.fn(async () => ({
      data: [{ embedding: [0.15, 0.25, 0.35] }],
    }));
    const tableAdd = vi.fn(async () => undefined);
    const tableDelete = vi.fn(async () => ({ numDeletedRows: 1 }));
    const merge = createMergeInsertMock();
    const toArray = vi.fn(async () => [existingEntry]);
    const queryWhere = vi.fn(() => ({ toArray }));
    const vectorSearch = vi.fn(() =>
      createAgentScopedVectorQuery(
        vi.fn(() => ({ toArray: vi.fn(async () => [{ ...existingEntry, _distance: 0.05 }]) })),
      ),
    );

    vi.resetModules();
    vi.doMock("openai", () => ({
      default: class MockOpenAI {
        post = vi.fn((_path: string, opts: { body?: unknown }) =>
          invokeEmbeddingCreate(embeddingsCreate, opts.body),
        );
      },
    }));
    vi.doMock("./lancedb-runtime.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./lancedb-runtime.js")>()),
      loadLanceDbModule: vi.fn(async () => ({
        connect: vi.fn(async () => ({
          tableNames: vi.fn(async () => ["memories"]),
          openTable: vi.fn(async () => ({
            schema: createAgentScopedSchemaMock(),
            checkoutLatest: vi.fn(async () => undefined),
            vectorSearch,
            query: vi.fn(() => ({ where: queryWhere })),
            countRows: vi.fn(async () => 1),
            add: tableAdd,
            delete: tableDelete,
            mergeInsert: merge.mergeInsert,
          })),
        })),
      })),
    }));

    const originalHome = process.env.HOME;
    process.env.HOME = getTmpDir();

    try {
      const { default: memoryPluginUnderTest } = await import("./index.js");
      const registeredTools: any[] = [];
      const mockApi = buildMockApiForRefresh({
        dbPath: getDbPath(),
        embeddingsCreate,
        vectorSearch,
        queryWhere,
        tableAdd,
        tableDelete,
        registeredTools,
      });
      registerTestPlugin(memoryPluginUnderTest, mockApi);

      const refreshTool = materializeRegisteredTool(
        registeredTools.find((t) => t.opts?.name === "memory_refresh")?.tool,
      );
      if (!refreshTool) {
        throw new Error("expected memory_refresh tool registration");
      }
      expect(refreshTool.execute).toBeTypeOf("function");

      // Replace with the id the preview showed the model, as an agent would.
      const preview = await refreshTool.execute("test-refresh-preview", {
        text: "Updated memory text with new information",
      });
      const shownId = /^1\. \[([^\]]+)\]/m.exec(preview.content[0].text)?.[1];
      const result = await refreshTool.execute("test-refresh-id-preserve", {
        text: "Updated memory text with new information",
        memoryId: shownId,
      });

      expect(result.details.operation).toBe("replaced");

      // The stable id MUST survive the replace so callers can keep using
      // whatever reference they cached before the refresh.
      expect(result.details.old_id).toBe(existingId);
      expect(result.details.new_id).toBe(existingId);

      // The merged row must carry the same id.
      expect(merge.execute).toHaveBeenCalledTimes(1);
      const mergeCall = mergedRow(merge.execute, 0);
      expect(mergeCall.id).toBe(existingId);
      expect(mergeCall.text).toBe("Updated memory text with new information");
    } finally {
      if (originalHome !== undefined) {
        process.env.HOME = originalHome;
      } else {
        delete process.env.HOME;
      }
      vi.doUnmock("openai");
      vi.doUnmock("./lancedb-runtime.js");
      vi.resetModules();
    }
  });

  test("memory_refresh replace never commits a table version without the memory", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", `${getTmpDir()}/.openclaw`);
    // text-embedding-3-small is 1536-dimensional; every vector is the same unit vector.
    const unit = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0));
    const embeddingsCreate = vi.fn(async () => ({ data: [{ embedding: unit }] }));
    vi.resetModules();
    vi.doMock("openai", () => ({
      default: class MockOpenAI {
        post = vi.fn((_path: string, opts: { body?: unknown }) =>
          invokeEmbeddingCreate(embeddingsCreate, opts.body),
        );
      },
    }));

    const seed = new MemoryDB(getDbPath(), unit.length);
    const original = await seed.store("main", {
      text: "original fact",
      vector: unit,
      importance: 0.7,
      category: "fact",
    });
    await seed.close();
    const connection = await lancedb.connect(getDbPath());
    const table = await connection.openTable("memories");
    const before = await table.version();
    const registeredTools: Array<{ tool: unknown; opts?: { name?: string } }> = [];
    const mockApi = buildMockApiForRefresh({
      dbPath: getDbPath(),
      embeddingsCreate,
      vectorSearch: vi.fn(),
      queryWhere: vi.fn(),
      tableAdd: vi.fn(),
      tableDelete: vi.fn(),
      registeredTools,
    });

    try {
      const { default: memoryPluginUnderTest } = await import("./index.js");
      registerTestPlugin(memoryPluginUnderTest, mockApi);
      const refreshTool = materializeRegisteredTool(
        registeredTools.find((t) => t.opts?.name === "memory_refresh")?.tool,
      );
      const result = await refreshTool.execute("refresh-versions", {
        text: "updated fact",
        memoryId: original.id,
      });
      expect(result.details.operation).toBe("replaced");

      // A process that dies between two commits leaves the table at the earlier one,
      // so every committed version must still hold the memory.
      await table.checkoutLatest();
      const after = await table.version();
      const textsByVersion: unknown[][] = [];
      for (let version = before; version <= after; version++) {
        await table.checkout(version);
        const rows = await table.query().where(`id = '${original.id}'`).select(["text"]).toArray();
        textsByVersion.push(rows.map((row) => row.text));
      }
      expect(textsByVersion).toEqual([["original fact"], ["updated fact"]]);
    } finally {
      const service = (mockApi.registerService as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];
      await service?.stop?.();
      table.close();
      connection.close();
      vi.doUnmock("openai");
      vi.resetModules();
    }
  });

  test("memory_refresh replace refuses blank text and keeps the memory", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", `${getTmpDir()}/.openclaw`);
    const unit = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0));
    const embeddingsCreate = vi.fn(async () => ({ data: [{ embedding: unit }] }));
    vi.resetModules();
    vi.doMock("openai", () => ({
      default: class MockOpenAI {
        post = vi.fn((_path: string, opts: { body?: unknown }) =>
          invokeEmbeddingCreate(embeddingsCreate, opts.body),
        );
      },
    }));

    const seed = new MemoryDB(getDbPath(), unit.length);
    const original = await seed.store("main", {
      text: "original fact",
      vector: unit,
      importance: 0.7,
      category: "fact",
    });
    await seed.close();
    const connection = await lancedb.connect(getDbPath());
    const table = await connection.openTable("memories");
    const before = await table.version();
    const registeredTools: Array<{ tool: unknown; opts?: { name?: string } }> = [];
    const mockApi = buildMockApiForRefresh({
      dbPath: getDbPath(),
      embeddingsCreate,
      vectorSearch: vi.fn(),
      queryWhere: vi.fn(),
      tableAdd: vi.fn(),
      tableDelete: vi.fn(),
      registeredTools,
    });

    try {
      const { default: memoryPluginUnderTest } = await import("./index.js");
      registerTestPlugin(memoryPluginUnderTest, mockApi);
      const refreshTool = materializeRegisteredTool(
        registeredTools.find((t) => t.opts?.name === "memory_refresh")?.tool,
      );
      const result = await refreshTool.execute("refresh-blank", {
        text: " \n\t ",
        memoryId: original.id,
      });

      // Recall hides a blank row, so replacing with one would erase the fact.
      expect(result.details).toEqual({
        operation: "error",
        error: "empty_text",
        memoryId: original.id,
      });
      expect(embeddingsCreate).not.toHaveBeenCalled();
      await table.checkoutLatest();
      expect(await table.version()).toBe(before);
      const rows = await table.query().where(`id = '${original.id}'`).select(["text"]).toArray();
      expect(rows.map((row) => row.text)).toEqual(["original fact"]);
    } finally {
      const service = (mockApi.registerService as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];
      await service?.stop?.();
      table.close();
      connection.close();
      vi.doUnmock("openai");
      vi.resetModules();
    }
  });
});
