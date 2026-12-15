/**
 * Env-var-backed token credential sync tests.
 * Covers the profile-id → env-var naming convention, skip conditions,
 * secret-ref protection, and the persisted-store write-back path used by
 * isolated embedded runs (discoverAuthStorage) after a token refresh.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { syncPersistedExternalCliAuthProfiles } from "./auth-profiles/external-auth.js";
import { syncEnvBackedTokenCredentials } from "./auth-profiles/external-cli-sync.js";
import { loadPersistedAuthProfileStore } from "./auth-profiles/persisted.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/runtime-snapshots.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "./auth-profiles/store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "./auth-profiles/types.js";

// 9.4 narrowed TokenCredential to module-local in auth-profiles/types.ts. Derive
// it from the exported union instead of widening upstream's public surface.
type TokenCredential = Extract<AuthProfileCredential, { type: "token" }>;

const mocks = vi.hoisted(() => ({
  resolveExternalAuthProfilesWithPlugins: vi.fn(() => []),
}));

// Vitest 5 hoists vi.hoisted/vi.mock to the top of the module and now errors when
// they are written inside a describe, because the nesting misstates their real
// execution order. Kept at module scope for that reason; 4.1.11 tolerated the
// nested form this fork's test was written against.
// mock-isolation: Synthetic token profiles must not reach real provider-plugin external auth discovery.
vi.mock("../plugins/provider-runtime.js", () => ({
  resolveExternalAuthProfilesWithPlugins: mocks.resolveExternalAuthProfilesWithPlugins,
}));

const ENV_KEY = "ANTHROPIC_ME_COM_TOKEN";
const PROFILE_ID = "anthropic:me.com";

function tokenStore(token: string): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [PROFILE_ID]: {
        type: "token",
        provider: "anthropic",
        token,
      } as TokenCredential,
    },
  };
}

describe("syncEnvBackedTokenCredentials", () => {
  afterEach(() => {
    delete process.env[ENV_KEY];
  });

  it("syncs the token from the env var into the matching store entry", () => {
    const next = syncEnvBackedTokenCredentials(tokenStore("stale-token"), {
      env: { [ENV_KEY]: "fresh-token" },
    });
    expect(next).not.toBeNull();
    expect((next?.profiles?.[PROFILE_ID] as TokenCredential | undefined)?.token).toBe(
      "fresh-token",
    );
    // Original store is not mutated in place.
    expect((tokenStore("stale-token").profiles[PROFILE_ID] as TokenCredential).token).toBe(
      "stale-token",
    );
  });

  it("skips sync when the env var matches the stored token", () => {
    const store = tokenStore("same-token");
    const next = syncEnvBackedTokenCredentials(store, {
      env: { [ENV_KEY]: "same-token" },
    });
    expect(next).toBeNull();
  });

  it("maps every non-portable profile-id character to an underscore", () => {
    const profileId = "anthropic:work-acct+ci@me.com";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]: { type: "token", provider: "anthropic", token: "stale" } as TokenCredential,
      },
    };
    const next = syncEnvBackedTokenCredentials(store, {
      env: { ANTHROPIC_WORK_ACCT_CI_ME_COM_TOKEN: "fresh" },
    });
    expect((next?.profiles?.[profileId] as TokenCredential | undefined)?.token).toBe("fresh");
  });

  it("still reads the legacy name that kept '-' when the portable name is unset", () => {
    const profileId = "anthropic:work-acct";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]: { type: "token", provider: "anthropic", token: "stale" } as TokenCredential,
      },
    };
    const legacy = syncEnvBackedTokenCredentials(store, {
      env: { "ANTHROPIC_WORK-ACCT_TOKEN": "legacy" },
    });
    expect((legacy?.profiles?.[profileId] as TokenCredential | undefined)?.token).toBe("legacy");
    const both = syncEnvBackedTokenCredentials(store, {
      env: { "ANTHROPIC_WORK-ACCT_TOKEN": "legacy", ANTHROPIC_WORK_ACCT_TOKEN: "portable" },
    });
    expect((both?.profiles?.[profileId] as TokenCredential | undefined)?.token).toBe("portable");
  });

  it("syncs no profile from an env name that two profile ids share", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:work-acct": {
          type: "token",
          provider: "anthropic",
          token: "a",
        } as TokenCredential,
        "anthropic:work_acct": {
          type: "token",
          provider: "anthropic",
          token: "b",
        } as TokenCredential,
        [PROFILE_ID]: { type: "token", provider: "anthropic", token: "stale" } as TokenCredential,
      },
    };
    const next = syncEnvBackedTokenCredentials(store, {
      env: { ANTHROPIC_WORK_ACCT_TOKEN: "shared", [ENV_KEY]: "fresh" },
    });
    const tokenOf = (id: string) => (next?.profiles?.[id] as TokenCredential | undefined)?.token;
    expect(tokenOf("anthropic:work-acct")).toBe("a");
    expect(tokenOf("anthropic:work_acct")).toBe("b");
    // An unambiguous name in the same store still syncs.
    expect(tokenOf(PROFILE_ID)).toBe("fresh");
  });

  it("skips sync when the env var is not set", () => {
    const store = tokenStore("existing-token");
    expect(syncEnvBackedTokenCredentials(store, { env: {} })).toBeNull();
  });

  it("trims whitespace around the env value", () => {
    const next = syncEnvBackedTokenCredentials(tokenStore("stale"), {
      env: { [ENV_KEY]: "  padded-token " },
    });
    expect((next?.profiles?.[PROFILE_ID] as TokenCredential | undefined)?.token).toBe(
      "padded-token",
    );
  });

  it("does not touch non-token profile types", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:codex": {
          type: "oauth",
          provider: "openai",
          access: "a",
          refresh: "r",
          expires: Date.now() + 60_000,
        },
      },
    };
    expect(
      syncEnvBackedTokenCredentials(store, {
        env: { OPENAI_CODEX_TOKEN: "should-not-apply" },
      }),
    ).toBeNull();
  });

  it("does not touch token profiles backed by a secret ref", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [PROFILE_ID]: {
          type: "token",
          provider: "anthropic",
          tokenRef: { source: "env", provider: "env", id: "OTHER_ENV" },
        } as TokenCredential,
      },
    };
    expect(syncEnvBackedTokenCredentials(store, { env: { [ENV_KEY]: "fresh" } })).toBeNull();
  });

  it("does not touch token profiles with a ${ENV} template token", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [PROFILE_ID]: {
          type: "token",
          provider: "anthropic",
          token: "${OTHER_ENV}",
        } as TokenCredential,
      },
    };
    expect(syncEnvBackedTokenCredentials(store, { env: { [ENV_KEY]: "fresh" } })).toBeNull();
  });
});

describe("syncPersistedExternalCliAuthProfiles env-token composition", () => {
  afterEach(() => {
    delete process.env[ENV_KEY];
  });

  it("applies env-token sync even when no external CLI profiles are candidates", () => {
    const next = syncPersistedExternalCliAuthProfiles(tokenStore("stale"), {
      env: { [ENV_KEY]: "fresh" },
    });
    expect((next.profiles[PROFILE_ID] as TokenCredential).token).toBe("fresh");
  });

  it("returns the same store reference when nothing changed", () => {
    const store = tokenStore("stable");
    expect(syncPersistedExternalCliAuthProfiles(store, { env: {} })).toBe(store);
  });
});

describe("ensureAuthProfileStore env-token persistence", () => {
  async function withAgentDirEnv(prefix: string, run: (agentDir: string) => void | Promise<void>) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const agentDir = path.join(root, "agents", "main", "agent");
    try {
      fs.mkdirSync(agentDir, { recursive: true });
      await withEnvAsync(
        { OPENCLAW_STATE_DIR: root, OPENCLAW_AGENT_DIR: agentDir },
        async () => await run(agentDir),
      );
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      closeOpenClawAgentDatabasesForTest();
      closeOpenClawStateDatabaseForTest();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it("patches the persisted token from env on load and writes it back to the store", async () => {
    await withAgentDirEnv("openclaw-auth-env-token-", async (agentDir) => {
      saveAuthProfileStore(tokenStore("stale-persisted-token"), agentDir);
      clearRuntimeAuthProfileStoreSnapshots();

      await withEnvAsync({ [ENV_KEY]: "fresh-persisted-token" }, async () => {
        const loaded = ensureAuthProfileStore(agentDir);
        expect((loaded.profiles[PROFILE_ID] as TokenCredential).token).toBe(
          "fresh-persisted-token",
        );
      });

      // Env var cleared: the patched token must now come from the persisted
      // store itself, proving the sync wrote it back on load.
      clearRuntimeAuthProfileStoreSnapshots();
      const persisted = loadPersistedAuthProfileStore(agentDir);
      expect((persisted?.profiles?.[PROFILE_ID] as TokenCredential | undefined)?.token).toBe(
        "fresh-persisted-token",
      );
    });
  });

  it("leaves the persisted token untouched when the env var is unset", async () => {
    await withAgentDirEnv("openclaw-auth-env-token-unset-", (agentDir) => {
      saveAuthProfileStore(tokenStore("original-token"), agentDir);
      clearRuntimeAuthProfileStoreSnapshots();

      const loaded = ensureAuthProfileStore(agentDir);
      expect((loaded.profiles[PROFILE_ID] as TokenCredential).token).toBe("original-token");
      clearRuntimeAuthProfileStoreSnapshots();

      const reloaded = ensureAuthProfileStore(agentDir);
      expect((reloaded.profiles[PROFILE_ID] as TokenCredential).token).toBe("original-token");
    });
  });
});
