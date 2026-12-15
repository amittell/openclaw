import { appendFile, chmod, mkdir, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/routing";
import { Type } from "typebox";
import type { MemoryConfig } from "./config.js";
import type { Embeddings } from "./embeddings.js";
import { memoryVisibilityScopeForCaller, type MemoryVisibilityScope } from "./lancedb-schema.js";
import type { MemoryDB, MemoryEntry } from "./lancedb-store.js";
import { MEMORY_CATEGORIES } from "./memory-policy-data.js";
import {
  cleanMemorySearchResults,
  describeMemoryWriteRefusal,
  findMemoryTextRefusal,
  type MemoryWriteRefusal,
} from "./memory-policy.js";

// Keep conflict previews aligned with MemoryDB.search's default threshold.
const REFRESH_CONFLICT_MIN_SCORE = 0.5;
const REFRESH_CONFLICT_LIMIT = 3;
// The preview drops what recall drops (stored system-turn prompts, envelope rows), so it
// reads past them, as automatic recall does, to still list up to three memories.
const REFRESH_CONFLICT_SEARCH_LIMIT = 10;

// Raw UUID keys are globally unique, so agent namespaces cannot collide.
const memoryLocks = new Map<string, Promise<void>>();

function finiteVectorFromArrayLike(value: ArrayLike<unknown>): number[] | null {
  const vector: number[] = [];
  for (const item of Array.from(value)) {
    if (typeof item !== "number" || !Number.isFinite(item)) {
      return null;
    }
    vector.push(item);
  }
  return vector;
}

function normalizeStoredMemoryVector(value: unknown): number[] {
  if (Array.isArray(value)) {
    return finiteVectorFromArrayLike(value) ?? [];
  }
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    // SAFETY: guarded by ArrayBuffer.isView minus DataView, so value is a TypedArray, which is ArrayLike.
    return finiteVectorFromArrayLike(value as unknown as ArrayLike<unknown>) ?? [];
  }
  if (typeof value === "string") {
    try {
      const parsedVector = normalizeStoredMemoryVector(JSON.parse(value) as unknown);
      if (parsedVector.length > 0) {
        return parsedVector;
      }
    } catch {}
    return [];
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  // SAFETY: the two guards above have excluded null and every non-object type.
  const record = value as Record<string, unknown>;
  if (typeof record.toArray === "function") {
    try {
      const vector = normalizeStoredMemoryVector(record.toArray.call(value));
      if (vector.length > 0) {
        return vector;
      }
    } catch {}
  }
  for (const key of ["values", "data", "vector", "embedding"] as const) {
    if (key in record) {
      const vector = normalizeStoredMemoryVector(record[key]);
      if (vector.length > 0) {
        return vector;
      }
    }
  }
  if (typeof record.length === "number") {
    // SAFETY: record is an object with a numeric length, which is the ArrayLike contract.
    return finiteVectorFromArrayLike(record as unknown as ArrayLike<unknown>) ?? [];
  }
  return [];
}

function scoreStoredVectorSimilarity(existingVector: unknown, nextVector: number[]): number | null {
  const previousVector = normalizeStoredMemoryVector(existingVector);
  if (previousVector.length === 0 || previousVector.length !== nextVector.length) {
    return null;
  }
  let l2sq = 0;
  for (let index = 0; index < previousVector.length; index += 1) {
    const diff = (previousVector[index] ?? 0) - (nextVector[index] ?? 0);
    l2sq += diff * diff;
  }
  return 1 / (1 + Math.sqrt(l2sq));
}

export function withMemoryLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = memoryLocks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  memoryLocks.set(id, next);
  return previous.then(fn).finally(() => {
    release();
    if (memoryLocks.get(id) === next) {
      memoryLocks.delete(id);
    }
  });
}

/**
 * memory_forget's query path ranks a row by its text, then deletes it by id. A replace can
 * keep the id and change the text in between, so this deletes only the version it ranked.
 */
export function forgetSearchedMemory(
  db: MemoryDB,
  agentId: string,
  searched: Pick<MemoryEntry, "id" | "text" | "createdAt">,
  scope: { visibilityScope: MemoryVisibilityScope },
): Promise<"deleted" | "not_found" | "changed"> {
  return withMemoryLock(searched.id, async () => {
    const current = await db.getById(agentId, searched.id, scope);
    if (!current) {
      return "not_found";
    }
    if (current.text !== searched.text || current.createdAt !== searched.createdAt) {
      return "changed";
    }
    return (await db.delete(agentId, searched.id, scope)) ? "deleted" : "not_found";
  });
}

export function registerMemoryRefreshTool(params: {
  api: OpenClawPluginApi;
  db: MemoryDB;
  embeddings: Embeddings;
  resolveEnabledAgentId: (
    rawAgentId: string | undefined,
    runtimeConfig?: OpenClawConfig,
  ) => string | undefined;
  assertRetainedToolEnabled: (
    agentId: string,
    getRuntimeConfig: (() => OpenClawConfig | undefined) | undefined,
  ) => void;
  resolveRuntimeConfig: () => OpenClawConfig;
  // Embedding config is read per call, not captured, so a config reload between
  // turns takes effect on the next refresh without re-registering the tool.
  resolveCurrentConfig: () => MemoryConfig;
}): void {
  const {
    api,
    db,
    embeddings,
    resolveEnabledAgentId,
    assertRetainedToolEnabled,
    resolveRuntimeConfig,
    resolveCurrentConfig,
  } = params;
  api.registerTool(
    (ctx) => {
      const agentId = resolveEnabledAgentId(
        ctx.agentId,
        ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config ?? resolveRuntimeConfig(),
      );
      if (!agentId) {
        return null;
      }
      return {
        name: "memory_refresh",
        label: "Memory Refresh",
        description:
          "Search for existing memories similar to new content, or replace a specific memory by ID. Use for updating facts: call without memoryId to preview similar memories, then call with memoryId to replace one. The replace rewrites the memory in one storage commit, so a failed or interrupted replace leaves the original unchanged. The replaced entry keeps its original id so any cached references stay valid.",
        parameters: Type.Object({
          text: Type.String({ description: "New memory content (required in execute mode)" }),
          category: Type.Optional(Type.Enum(MEMORY_CATEGORIES, { type: "string" })),
          importance: Type.Optional(
            Type.Number({ description: "Importance 0.0-1.0 (default: inherited or 0.7)" }),
          ),
          memoryId: Type.Optional(
            Type.String({
              description:
                "If provided: replace this memory in one storage commit. If omitted: search-only mode.",
            }),
          ),
        }),
        async execute(_toolCallId, rawParams) {
          // Tool definitions outlive hot config reloads; revalidate before memory I/O.
          assertRetainedToolEnabled(agentId, ctx.getRuntimeConfig);
          // A turn previews and replaces only rows it can read.
          const visibilityScope = memoryVisibilityScopeForCaller(ctx, resolveCurrentConfig());
          const scope = { visibilityScope };
          // SAFETY: the runtime validates rawParams against the typebox schema declared above.
          const { text, category, importance, memoryId } = rawParams as {
            text: string;
            category?: MemoryEntry["category"];
            importance?: number;
            memoryId?: string;
          };

          if (!memoryId) {
            const vector = await embeddings.embed(agentId, text, resolveCurrentConfig().embedding);
            const results = cleanMemorySearchResults(
              await db.search(
                agentId,
                vector,
                REFRESH_CONFLICT_SEARCH_LIMIT,
                REFRESH_CONFLICT_MIN_SCORE,
                scope,
              ),
            ).slice(0, REFRESH_CONFLICT_LIMIT);
            const matches = results.map((result) => ({
              id: result.entry.id,
              text: result.entry.text,
              category: result.entry.category,
              importance: result.entry.importance,
              similarity: result.score,
            }));
            // The model passes a listed ID back as memoryId, and replace mode needs the full UUID.
            const summaryText =
              matches.length === 0
                ? "No similar memories found."
                : `Found ${matches.length} similar memories:\n\n${matches
                    .map(
                      (match, index) =>
                        `${index + 1}. [${match.id}] (${(match.similarity * 100).toFixed(0)}%) ${match.text}`,
                    )
                    .join("\n")}`;
            return {
              content: [{ type: "text", text: summaryText }],
              details: { operation: "search_only", matches },
            };
          }

          // A replace is a durable write, so memory_store's checks run before any memory I/O.
          const refusal: MemoryWriteRefusal | undefined = isIncognitoSessionKey(ctx.sessionKey)
            ? { reason: "incognito_session" }
            : findMemoryTextRefusal(text, resolveCurrentConfig().captureMaxChars);
          if (refusal) {
            return {
              content: [
                {
                  type: "text",
                  text: describeMemoryWriteRefusal(refusal, `Memory ${memoryId} was not replaced`),
                },
              ],
              details: {
                operation: "error",
                error: refusal.reason,
                ...(refusal.reason === "text_too_long" ? { maxChars: refusal.maxChars } : {}),
                status: "blocked",
                memoryId,
              },
            };
          }

          // Recall and the preview skip blank rows, so a blank replacement would erase the fact.
          if (!text.trim()) {
            return {
              content: [
                {
                  type: "text",
                  text: `Memory ${memoryId} was not replaced: the new text is blank. Pass the full replacement text, or use memory_forget to delete the memory.`,
                },
              ],
              details: { operation: "error", error: "empty_text", memoryId },
            };
          }

          // Avoid a remote embedding call for a stale ID, then embed outside
          // the lock so another refresh for the same row is not blocked on I/O.
          const precheck = await db.getById(agentId, memoryId, scope);
          if (!precheck) {
            return {
              content: [{ type: "text", text: `Memory ${memoryId} not found.` }],
              details: { operation: "error", error: "not_found", memoryId },
            };
          }
          const vector = await embeddings.embed(agentId, text, resolveCurrentConfig().embedding);

          return withMemoryLock(memoryId, async () => {
            const existing = await db.getById(agentId, memoryId, scope);
            if (!existing) {
              return {
                content: [{ type: "text", text: `Memory ${memoryId} not found.` }],
                details: { operation: "error", error: "not_found", memoryId },
              };
            }

            const resolvedCategory = category ?? existing.category;
            const resolvedImportance = importance ?? existing.importance;
            const oldTextPreview = existing.text.slice(0, 80);

            let newEntry: MemoryEntry | null;
            try {
              // The replacement keeps the row's tag: an owner row rewritten as `team`
              // would reach every team-scoped read.
              newEntry = await db.replace(
                agentId,
                memoryId,
                {
                  text,
                  vector,
                  importance: resolvedImportance,
                  category: resolvedCategory,
                  ...(existing.visibility ? { visibility: existing.visibility } : {}),
                },
                scope,
              );
            } catch (replaceError) {
              const error = `Replace failed; memory ${memoryId} is unchanged. Error: ${String(replaceError)}`;
              return {
                content: [{ type: "text", text: error }],
                details: { operation: "error", error: "replace_failed", success: false, memoryId },
              };
            }
            if (!newEntry) {
              // Another writer removed the row, retagged it, or moved it out of this turn's scope,
              // after the read.
              return {
                content: [{ type: "text", text: `Memory ${memoryId} not found.` }],
                details: { operation: "error", error: "not_found", memoryId },
              };
            }

            const similarity = scoreStoredVectorSimilarity(existing.vector, vector);
            const stateDir =
              process.env.OPENCLAW_STATE_DIR?.trim() ||
              path.join(process.env.HOME ?? homedir(), ".openclaw");
            const auditLogPath = path.join(stateDir, "memory", "refresh-audit.jsonl");
            try {
              await mkdir(path.dirname(auditLogPath), { recursive: true, mode: 0o700 });
              const auditEntry = {
                ts: Date.now(),
                operation: "replaced",
                old_id: memoryId,
                new_id: newEntry.id,
                similarity,
              };
              let preexisting = true;
              try {
                await stat(auditLogPath);
              } catch {
                preexisting = false;
              }
              const handle = await open(auditLogPath, "a", 0o600);
              try {
                await appendFile(handle, `${JSON.stringify(auditEntry)}\n`, "utf8");
              } finally {
                await handle.close();
              }
              if (!preexisting) {
                await chmod(auditLogPath, 0o600);
              }
            } catch (auditError) {
              api.logger.warn(`memory-lancedb: audit log write failed: ${String(auditError)}`);
            }

            return {
              content: [
                {
                  type: "text",
                  text: `Replaced memory ${memoryId} → ${newEntry.id}\n\nOld: "${oldTextPreview}"\nNew: "${text.slice(0, 80)}"`,
                },
              ],
              details: {
                operation: "replaced",
                old_id: memoryId,
                new_id: newEntry.id,
                old_text_preview: oldTextPreview,
              },
            };
          });
        },
      };
    },
    { name: "memory_refresh" },
  );
}
