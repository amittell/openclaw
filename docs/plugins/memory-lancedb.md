---
summary: "Configure the official external LanceDB memory plugin, including local Ollama-compatible embeddings"
read_when:
  - You are configuring the memory-lancedb plugin
  - You want LanceDB-backed long-term memory with auto-recall or auto-capture
  - You are using local OpenAI-compatible embeddings such as Ollama
title: "Memory LanceDB"
sidebarTitle: "Memory LanceDB"
---

`memory-lancedb` is an official external plugin that stores long-term memory in
LanceDB with vector search. It can auto-recall relevant memories before a model
turn and auto-capture important facts after a response.

Use it for a local vector database, an OpenAI-compatible embedding endpoint, or
a memory store outside the default built-in memory backend.

## Installation

```bash
openclaw plugins install @openclaw/memory-lancedb
```

The plugin is published to npm; it is not bundled into the OpenClaw runtime
image. Installing it writes the plugin entry, enables it, and switches
`plugins.slots.memory` to `memory-lancedb`. If another plugin currently owns
the memory slot, that plugin is disabled with a warning.

<Note>
Companion plugins such as `memory-wiki` can run alongside `memory-lancedb`,
but only one plugin owns the active memory slot at a time.
</Note>

<Note>
LanceDB's `memory_recall` does not receive the protected private transcript
authorization used by `memory.search.rememberAcrossConversations`. Use LanceDB's
`autoRecall` or its `memory_recall` tool through
[advanced Active Memory](/concepts/active-memory#lancedb-memory).
`openclaw doctor` reports when Remember across conversations is unavailable
with the current memory provider.
</Note>

## Quick start

```json5
{
  plugins: {
    slots: {
      memory: "memory-lancedb",
    },
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          embedding: {
            provider: "openai",
            model: "text-embedding-3-small",
          },
          autoRecall: true,
          autoCapture: false,
        },
      },
    },
  },
}
```

Installation applies to a running Gateway automatically, and configuration
changes apply with the default hybrid reload mode. If the Gateway is offline,
start it after configuration. Check the application result and inspect the
plugin's runtime registration:

```bash
openclaw plugins inspect memory-lancedb --runtime --json
```

See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect)
and [Hot reload](/gateway/configuration/hot-reload).

## Host memory status and search

When `memory-lancedb` owns the memory slot, it answers the Gateway
`memory.status`, `memory.search` with
`version: 2`, and `memory.get` methods from its own agent-scoped store. Doctor,
`openclaw memory status`, and the Control UI Memory overview report it as the
memory provider. Operator searches and owner-private sessions can read that
agent's memories. Other session audiences receive no stored hits. The plugin's
`memory_recall` tool and automatic recall keep their existing paths.

The Control UI Memories tab does not search or open LanceDB memories yet. It
sends the unversioned `memory.search` request, which this provider answers with
a retry-with-`version: 2` error. Use `memory_recall`, `openclaw ltm`, or the
Gateway methods above to read stored memories.

Status reads the store without making an embedding request. A readable store
with no recorded embedding failure reports `ready`; the latest embedding failure
reports `degraded`; an unreadable store reports `unavailable`. A successful
embedding request clears the recorded failure. Status is not a live probe of the
embedding service.

If embedding credentials are unavailable, inspect the Gateway log, resolve the
secret-provider failure, run `openclaw secrets reload`, and retry memory search.

## Embedding config

`embedding` is required and must include at least one field. `provider`
defaults to `openai`; `model` defaults to `text-embedding-3-small`.

| Field                  | Type          | Notes                                                                    |
| ---------------------- | ------------- | ------------------------------------------------------------------------ |
| `embedding.provider`   | string        | Adapter id, e.g. `openai`, `github-copilot`, `ollama`. Default `openai`. |
| `embedding.model`      | string        | Default `text-embedding-3-small`.                                        |
| `embedding.apiKey`     | string        | Optional; supports `${ENV_VAR}` expansion and live credential rotation.  |
| `embedding.baseUrl`    | string        | Optional; supports `${ENV_VAR}` expansion and live endpoint rotation.    |
| `embedding.dimensions` | integer (>=1) | Required for models not in the built-in table (see below).               |

Two request paths exist:

- **Provider adapter path** (default): set `embedding.provider` and omit
  `embedding.apiKey`/`embedding.baseUrl`. The plugin resolves the provider's
  configured auth profile, environment variable, or
  `models.providers.<provider>.apiKey` through the same memory embedding
  adapters `memory-core` uses. This is the path for `github-copilot`, `ollama`,
  and any other bundled provider with embedding support.
- **Direct OpenAI-compatible client path**: leave `embedding.provider` unset
  (or `"openai"`) and set `embedding.apiKey` plus `embedding.baseUrl`. Use this
  for a raw OpenAI-compatible embeddings endpoint that has no bundled provider
  adapter.

`embedding.apiKey` and `embedding.baseUrl` are re-read from live plugin config
for the next memory operation, as long as `provider`, `model`, and `dimensions`
remain unchanged.

<Warning>
`embedding.provider`, `embedding.model`, and `embedding.dimensions` define the
persisted LanceDB index identity. Before changing any of them, plan a LanceDB
re-embedding or rebuild so every stored row uses the new vector space and
dimensions. Automatic plugin reload creates a new instance with the changed
identity; it does not re-embed existing rows.
</Warning>

The OpenAI provider adapter can use a stored Codex OAuth profile when the account
grants embedding access. The separate Sign in with ChatGPT token-sharing grant
does not authorize embeddings. API-key auth remains available through a profile,
`OPENAI_API_KEY`, or `models.providers.openai.apiKey`. Other embedding-capable
providers include `github-copilot` and `ollama`.

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          embedding: {
            provider: "github-copilot",
            model: "text-embedding-3-small",
          },
        },
      },
    },
  },
}
```

Some OpenAI-compatible embedding endpoints reject the `encoding_format`
parameter; others ignore it and always return `number[]`. `memory-lancedb`
omits `encoding_format` on requests and accepts either float-array or
base64-encoded float32 responses, so both response shapes work without config.

### Dimensions

OpenClaw has a built-in dimension for `text-embedding-3-small` (1536) and
`text-embedding-3-large` (3072) only. Any other model needs an explicit
`embedding.dimensions` so LanceDB can create the vector column, for example
ZhiPu `embedding-3` at 2048 dimensions:

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          embedding: {
            apiKey: "${ZHIPU_API_KEY}",
            baseUrl: "https://open.bigmodel.cn/api/paas/v4",
            model: "embedding-3",
            dimensions: 2048,
          },
        },
      },
    },
  },
}
```

## Ollama embeddings

Use the bundled Ollama provider adapter path (`embedding.provider: "ollama"`).
It calls Ollama's native `/api/embed` endpoint and follows the same auth/base
URL rules as the [Ollama](/providers/ollama) provider.

```json5
{
  plugins: {
    slots: {
      memory: "memory-lancedb",
    },
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          embedding: {
            provider: "ollama",
            baseUrl: "http://127.0.0.1:11434",
            model: "mxbai-embed-large",
            dimensions: 1024,
          },
          recallMaxChars: 400,
          autoRecall: true,
          autoCapture: false,
        },
      },
    },
  },
}
```

`mxbai-embed-large` is not in the built-in dimension table, so `dimensions` is
required. For small local embedding models, lower `recallMaxChars` if the
local server returns context-length errors.

## Recall and capture limits

| Setting           | Default | Range                       | Applies to                                                        |
| ----------------- | ------- | --------------------------- | ----------------------------------------------------------------- |
| `recallMaxChars`  | `1000`  | 100-10000                   | Recall query length and each escaped model-visible recalled item. |
| `captureMaxChars` | `500`   | 100-10000                   | `memory_store` input limit and auto-capture eligibility.          |
| `customTriggers`  | `[]`    | 0-50 items, each ≤100 chars | Literal phrases that make auto-capture consider a message.        |

`recallMaxChars` bounds the `before_prompt_build` auto-recall query, the
`memory_recall` tool, the `memory_forget` query path, and `openclaw ltm search`.
Auto-recall embeds the current turn's prompt after removing media attachment
notes and normalizing whitespace. The same limit bounds each recalled item
after prompt escaping before that text reaches the model.

Automatic recall and `memory_recall` each have a 15-second budget shared by
embedding-provider initialization, the embedding request, and database search.
On the provider-adapter path, cold initialization does not give the embedding
request a fresh budget: if initialization finishes after the deadline, that
expired query is not sent. Shared provider initialization may still finish for
later operations.

`captureMaxChars` gates whether a user message from the turn's `agent_end`
event is short enough to be considered for auto-capture. `memory_store` rejects
longer text before embedding or storage; the setting does not affect recall
queries.

`customTriggers` adds literal auto-capture phrases without regex. Built-in
triggers cover common English, Czech, Chinese, Japanese, and Korean memory
phrases (`remember`, `prefer`, `记住`, `覚えて`, `기억해`, and similar).

Auto-capture also rejects text that looks like envelope/transport metadata,
prompt-injection payloads, already-injected `<relevant-memories>` context, or
OpenClaw's own system-turn prompts (user-role turns starting with `[System]`,
such as the gateway restart recovery prompt), and caps at 3 captured memories
per agent turn. System-turn prompts that earlier versions captured are left out
of recall, and `openclaw doctor --fix` deletes them.
It requires `memory_store` to be allowed for that turn. Denied messages stay
skipped on later turns while they remain in the conversation's capture history.
Runs that don't report their allowed tools also skip auto-capture.

Completed message occurrences are not processed again while they remain in the
conversation transcript, including after compaction. The last 60 completed text
blocks also stay deduplicated after their messages leave the transcript. This
history includes text that matched an existing memory and successful blocks from
a partially failed message. A later message can still capture text that an
earlier occurrence skipped because of the per-turn limit. Identical replacements
without a distinct timestamp or retained context can be indistinguishable from
an unchanged replay. Resetting or ending
the conversation clears that progress. Overlapping completions in one conversation
share capture progress; other conversations can proceed independently. On shutdown,
the plugin stops new capture work and waits for pending captures before closing
its storage.

Every memory is owned by one agent. Recall, duplicate detection, capture,
listing, raw queries, and deletion all enforce that owner before returning or
mutating rows. An agent with `memory.search.enabled: false` in its `agents.entries.*`
entry, or one inheriting a disabled top-level search, also gets none of the `memory_recall`, `memory_store`,
or `memory_forget` tools and does not participate in automatic recall or
capture, even when the plugin-level `autoRecall`/`autoCapture` flags are on.

Incognito sessions skip automatic recall and capture. Their prompts are not
sent to the embedding provider for automatic recall, and `memory_store` refuses
to save them. A `memory_refresh` replace is refused too. Explicit tool calls
still follow their normal data-handling rules.

## Commands

`memory-lancedb` registers the `ltm` CLI namespace whenever it is installed
(not only when it owns the active memory slot):

```bash
openclaw ltm list [--agent <id>] [--limit <n>] [--order-by-created-at]
openclaw ltm search <query> [--agent <id>] [--limit <n>]
openclaw ltm stats [--agent <id>]
openclaw ltm visibility <owner|team> <id...> [--agent <id>]
openclaw ltm optimize
```

`ltm stats` gives its database read 60 seconds after plugin registration. It
stops the isolated reader before reporting a timeout, without creating a memory
table or changing existing memory data. A database with no memory table reports
zero. Plugin discovery and source capture happen before this deadline starts.

### Compact a local table

Stop every Gateway and command using the table, including other profiles that
share its `dbPath`, then run:

```bash
openclaw ltm optimize
```

The command compacts small fragments and prints before/after fragment and row
counts. It operates on the entire shared table, across all agents, so it has no
`--agent` option. All rows and existing version history are preserved. Retained
versions still reference their old files, so fewer active fragments does not
necessarily mean less disk usage.

Optimization requires exclusive offline custody. It refuses while the active
state directory has a Gateway owner or another plugin handle has the local table
open, including handles from other profiles. Normal shared readers and writers
remain supported outside maintenance. Restart the Gateways after it completes.
Read-only commands (`ltm stats`, memory health in Doctor, and Doctor detection,
including `openclaw doctor --lint`) read the table without taking custody, so
they never write into the database directory.

Local filesystem paths and `file:` URLs share the same custody lock. Remote URI
tables require distributed custody and are refused. Older plugin versions and
external LanceDB scripts do not participate in the table lock; stop them before
maintenance too.
The command does not prune versions, delete memories, apply retention cleanup,
or schedule background maintenance.

### Query memories

`ltm query` runs a non-vector query directly against the LanceDB table:

```bash
openclaw ltm query --agent research --cols id,text,createdAt --limit 20
openclaw ltm query --filter "category = 'preference'" --order-by createdAt:desc
```

| Flag                              | Default                                            | Notes                                                                                                                                     |
| --------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `--agent <id>`                    | configured default agent                           | Selects the private agent namespace. Available on `list`, `search`, `query`, `stats`, and `visibility`.                                   |
| `--cols <columns>`                | `id,text,importance,category,createdAt,visibility` | Comma-separated column allowlist.                                                                                                         |
| `--filter <condition>`            | none                                               | One comparison over an output column, such as `category = 'preference'` or `importance >= 0.8`. String values must be quoted.             |
| `--limit <n>`                     | `10`                                               | Positive integer.                                                                                                                         |
| `--order-by <column>:<asc\|desc>` | none                                               | Sorted in memory after the filter runs; the sort column is auto-added to the projection and stripped from output if it was not requested. |

Agents get four tools from the active memory plugin:

- `memory_recall`: vector search over stored memories.
- `memory_store`: save a fact, preference, decision, or entity (rejects text
  that looks like a prompt-injection payload; skips exact duplicates after
  normalizing line endings, Unicode NFC, and surrounding whitespace, but stores
  semantically similar memories with different text).
- `memory_forget`: delete by `memoryId`, or by `query` (auto-deletes a single
  match above 90% score, otherwise lists candidate IDs to disambiguate). A
  query match that `memory_refresh` rewrote after the search is kept and
  reported as `changed`.
- `memory_refresh`: preview similar memories, or replace one by `memoryId` in
  one storage commit, with an audit log.

### Owner-only memories

Each row carries a `visibility` tag, `team` or `owner`. By default, `memory_recall`,
`memory_forget`, and `memory_refresh` see `owner` rows only in the owner's direct
chat, which the runtime marks with the owner-private memory audience. Every other
turn, including the owner's own turns in a group, sees only `team` rows. Set
`ownerRecallInGroups: true` to let the owner's turns in group and channel chats see
`owner` rows too. Replies there are visible to everyone in the chat. Both the
audience and the owner bit (`senderIsOwner`) come from the inbound context, never
from a tool argument.

Automatic recall reads only `team` rows for every turn, because the prompt hook has
no owner bit. The owner reaches `owner` rows with `memory_recall`. Host memory search
(Memory Wiki and voice context) reads every row, because it already requires the
operator or the owner's private audience.

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        config: {
          // Default false: owner-only memories stay in the owner's direct chat.
          ownerRecallInGroups: true,
        },
      },
    },
  },
}
```

New rows are `team`, including rows stored by the owner. Tag rows after review:

```bash
openclaw ltm query --filter "visibility = 'team'" --cols id,text --limit 50
openclaw ltm visibility owner 890e1fae-1234-4678-abcd-ef0123456789
```

`ltm list`, `ltm search`, and `ltm query` show every row with its tag. A
`memory_refresh` replace keeps the row's tag. The plugin adds the column the first
time it opens an existing table, with every existing row set to `team`, so the
upgrade changes no read. If the column cannot be added, reads continue untagged
and `ltm visibility` reports why.

### `memory_refresh`

`memory_refresh` previews similar memories, then rewrites one in place so that
agents can revise facts without losing the prior entry on a failure.

Search-only mode (omit `memoryId`):

- Embeds the proposed new `text` and returns up to three nearest LanceDB
  matches. Like `memory_recall`, it skips stored OpenClaw system-turn prompts
  and envelope rows, and searches past them to fill the three.
- Each candidate carries `id`, `text`, `category`, `importance`, and a
  `similarity` score using the same `1 / (1 + L2)` metric as `memory_recall`,
  so scores are directly comparable across the two tools.
- Nothing is written to the database.

Replace mode (`memoryId` provided):

- Takes a per-id mutex so concurrent `memory_refresh` and `memory_forget`
  calls on the same id serialize instead of racing. A `memory_forget` by query
  takes it too.
- Re-checks that the entry still exists inside the lock, then rewrites the row
  with one LanceDB merge on its id. Every committed table version holds the old
  row or the new one, so a failed or interrupted replace leaves the original.
  The row keeps its id, reported as both `details.old_id` and
  `details.new_id`.
- `category` and `importance` are inherited from the existing entry when the
  caller omits them, so a text-only refresh never silently resets metadata to
  defaults.
- If the merge fails, the response includes `details.error: "replace_failed"`
  and the original entry is unchanged.
- A non-existent `memoryId` returns `details.error: "not_found"` without
  writing or deleting anything.
- Runs the same write checks as `memory_store` before any lookup or embedding
  call. An incognito session, `text` longer than `captureMaxChars`, or `text`
  that looks like prompt instructions returns `details.error`
  `incognito_session`, `text_too_long`, or `prompt_injection_detected` with
  `details.status: "blocked"`, and the entry is unchanged.
- Blank or whitespace-only `text` returns `details.error: "empty_text"`
  before any embedding call and leaves the entry unchanged. Recall skips blank
  rows, so such a replace would erase the fact; use `memory_forget` to delete
  a memory.

Each successful replace appends one JSON line to
`~/.openclaw/memory/refresh-audit.jsonl`. The audit record contains only
metadata (`ts`, `operation`, `old_id`, `new_id`, and the L2-derived
`similarity`); memory text is intentionally never written to the audit log.
The audit directory is created with mode `0o700` and the file with mode
`0o600` so the trail is not world-readable on shared hosts.

## Storage

LanceDB data defaults to `memory/lancedb` under the active OpenClaw state
directory: `~/.openclaw/memory/lancedb` for the default profile.
`OPENCLAW_STATE_DIR` or `--profile <name>` (`~/.openclaw-<name>`) move it with
the state directory. See [Paths and instances](/help/environment#paths-and-instances).

Earlier releases ignored the state directory, so named profiles and custom
state directories shared `~/.openclaw/memory/lancedb`. Those setups now start
with their own store. Set `dbPath: "~/.openclaw/memory/lancedb"` to keep using
the old shared store.

Override the path with `dbPath`:

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          dbPath: "/srv/openclaw/memory/lancedb",
          embedding: {
            apiKey: "${OPENAI_API_KEY}",
            model: "text-embedding-3-small",
          },
        },
      },
    },
  },
}
```

The plugin keeps one LanceDB table and stores a normalized agent owner on each
row. This is a storage boundary, not a post-search filter: agent ownership is
applied before vector ranking and is included in list, query, count, and delete
predicates. `ltm query --filter` accepts one validated comparison over the
public output columns. The store builds that comparison separately from the
mandatory owner predicate, so a filter cannot widen the query to another
agent.

Databases created before per-agent ownership have no reliable row provenance.
On upgrade, `openclaw doctor --fix` assigns those legacy rows once to the
configured default agent. Runtime access is blocked until that migration has
completed; other agents never inherit the old shared rows.

`storageOptions` accepts string key/value pairs for LanceDB storage backends
(e.g. S3-compatible object storage) and supports `${ENV_VAR}` expansion:

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        enabled: true,
        config: {
          dbPath: "s3://memory-bucket/openclaw",
          storageOptions: {
            access_key: "${AWS_ACCESS_KEY_ID}",
            secret_key: "${AWS_SECRET_ACCESS_KEY}",
            endpoint: "${AWS_ENDPOINT_URL}",
          },
          embedding: {
            apiKey: "${OPENAI_API_KEY}",
            model: "text-embedding-3-small",
          },
        },
      },
    },
  },
}
```

## Runtime dependencies and platform support

`memory-lancedb` bundles LanceDB's JavaScript. Its plugin package declares native
`@lancedb/lancedb-*` packages as optional dependencies, so installation selects
the matching binary for the host platform. Gateway startup does not repair
plugin dependencies; if the native dependency is missing or fails to load,
reinstall or update the plugin package and restart the Gateway.

`@lancedb/lancedb` does not publish a native build for `darwin-x64` (Intel
Mac). On that platform the plugin logs that LanceDB is unavailable at load
time; use the default memory backend, run the Gateway on a supported
platform/architecture, or disable `memory-lancedb`.

## Troubleshooting

### Embedding provider cleanup failed

The plugin waits for admitted embedding requests before closing each retired
provider. If native cleanup fails, it reports the error instead of retrying it
across plugin instances. Restart the Gateway to reclaim remaining native resources.

### Input length exceeds the context length

The embedding model rejected the recall query:

```text
memory-lancedb: recall failed: Error: 400 the input length exceeds the context length
```

Lower `recallMaxChars`; the new limit applies to the next memory operation:

```json5
{
  plugins: {
    entries: {
      "memory-lancedb": {
        config: {
          recallMaxChars: 400,
        },
      },
    },
  },
}
```

For Ollama, also verify the embedding server is reachable from the Gateway
host using its native embed endpoint:

```bash
curl http://127.0.0.1:11434/api/embed \
  -H "Content-Type: application/json" \
  -d '{"model":"mxbai-embed-large","input":"hello"}'
```

### Unsupported embedding model

Without `embedding.dimensions`, only the built-in OpenAI embedding dimensions
are known (`text-embedding-3-small`, `text-embedding-3-large`). For any other
model, set `embedding.dimensions` to the vector size that model reports.

### Plugin loads but no memories appear

Confirm `plugins.slots.memory` points at `memory-lancedb`, then run:

```bash
openclaw ltm stats
openclaw ltm search "recent preference"
```

If `autoCapture` is disabled, the plugin still recalls existing memories but
does not store new ones automatically. Use the `memory_store` tool, or enable
`autoCapture`.

## Related

- [Memory overview](/concepts/memory)
- [Active memory](/concepts/active-memory)
- [Memory search](/concepts/memory-search)
- [Memory Wiki](/plugins/memory-wiki)
- [Ollama](/providers/ollama)
