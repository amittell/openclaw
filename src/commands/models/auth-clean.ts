import path from "node:path";
import { listAgentEntries } from "../../agents/agent-roster.js";
import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { loadAuthProfileStoreWithoutExternalProfiles } from "../../agents/auth-profiles.js";
import { sanitizeProfileIdForDisplay } from "../../agents/auth-profiles/sanitize.js";
import { resolveAuthProfileDatabasePath } from "../../agents/auth-profiles/sqlite.js";
import {
  loadAgentLocalAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { MediaToolsConfig, MediaUnderstandingModelConfig } from "../../config/types.tools.js";
import { DEFAULT_AGENT_ID } from "../../routing/session-key.js";
import type { RuntimeEnv } from "../../runtime.js";
import { shortenHomePath } from "../../utils.js";
import { loadModelsConfig } from "./load-config.js";
import { resolveKnownAgentId } from "./shared.js";

/**
 * Collect all auth profile ids referenced in tools.media config
 * (top-level models array + per-media-type image/audio/video models).
 * These are consumed by resolveProviderExecutionAuth and must not be pruned.
 */
function collectMediaProfileIds(cfg: Awaited<ReturnType<typeof loadModelsConfig>>): Set<string> {
  const ids = new Set<string>();

  function addFromModels(models: MediaUnderstandingModelConfig[] | undefined): void {
    for (const m of models ?? []) {
      if (m.profile) {
        ids.add(m.profile);
      }
      if (m.preferredProfile) {
        ids.add(m.preferredProfile);
      }
    }
  }

  // Scan top-level tools.media if present.
  // Only tools.media carries `models`; the per-capability image/audio/video
  // configs are `Omit<MediaUnderstandingConfig, "models">` and select from the
  // shared list via preferredModel, so there is nothing else to scan here.
  const media = cfg.tools?.media;
  if (media) {
    addFromModels(media.models);
  }

  // Always scan per-agent tool overrides, even when cfg.tools.media is absent.
  // Agent-level overrides may reference profiles not present at the top level;
  // skipping them would cause those profiles to be treated as stale and wrongly pruned.
  for (const agent of listAgentEntries(cfg)) {
    // SAFETY: optional probe of per-agent tool overrides; ?. yields undefined when the entry has none.
    const agentMedia = (agent as { tools?: { media?: MediaToolsConfig } }).tools?.media;
    if (!agentMedia) {
      continue;
    }
    addFromModels(agentMedia.models);
  }

  return ids;
}

/** Profile ids referenced in a store's per-agent auth order ('models auth order set'). */
function collectStoreOrderProfileIds(store: AuthProfileStore): Set<string> {
  const ids = new Set<string>();
  for (const orderIds of Object.values(store.order ?? {})) {
    if (Array.isArray(orderIds)) {
      for (const id of orderIds) {
        if (typeof id === "string" && id.trim()) {
          ids.add(id.trim());
        }
      }
    }
  }
  return ids;
}

/**
 * Remove stale profiles from the agent's auth profile store that are no longer
 * present in openclaw.json auth.profiles, auth.order, or tools.media model entries.
 * Prevents ghost profiles (e.g. anthropic:manual, anthropic:user-me.com) from
 * accumulating and silently corrupting auth order.
 *
 * Fixes: https://github.com/openclaw/openclaw/issues/41634
 */
export async function modelsAuthCleanCommand(
  opts: { agent?: string; dryRun?: boolean; json?: boolean },
  runtime: RuntimeEnv,
): Promise<void> {
  const cfg = await loadModelsConfig({ commandName: "models auth clean", runtime });
  const defaultAgentId = resolveDefaultAgentId(cfg);
  // beta.3 validates a requested agent positionally and throws on an unknown id;
  // an omitted --agent still falls back to the configured default.
  const requestedAgentId = opts.agent?.trim();
  const agentId = requestedAgentId ? resolveKnownAgentId(cfg, requestedAgentId) : defaultAgentId;
  const agentDir = resolveAgentDir(cfg, agentId);
  const authStorePath = shortenHomePath(resolveAuthProfileDatabasePath(agentDir));

  // Determine whether agentDir resolves to the main agent directory.
  // We compare resolved paths rather than checking (agentId === defaultAgentId) because
  // a config may designate a non-main agent as the configured default.  In that case
  // agentId === defaultAgentId would be true even though the write target is not the
  // main agent file — incorrectly disabling agentLocalOnly and causing main-store
  // profiles to be persisted into the agent-local auth-profiles.json (scope bleed).
  // Comparing resolved paths against the main agent directory handles this correctly.
  const mainAgentDir = resolveAgentDir(cfg, DEFAULT_AGENT_ID);
  const isMainAgentDir = path.resolve(agentDir) === path.resolve(mainAgentDir);

  // Collect profile ids that are explicitly configured in openclaw.json: union of
  // auth.profiles keys, ids referenced in auth.order, and ids pinned in tools.media
  // model entries. All three sets represent actively-used credentials that must not
  // be pruned.
  //
  // IMPORTANT: store.order IDs must NOT be added here. This set is used for the
  // empty-config safety guard (configDerivedProfileIds.size === 0) — including
  // store.order IDs would defeat the guard whenever auth-profiles.json has an order
  // override while openclaw.json has no auth config, allowing the command to silently
  // delete every profile in a store-only setup. (#2921223519)
  const configDerivedProfileIds = new Set<string>(
    Object.keys(cfg.auth?.profiles ?? {})
      .map((id) => id.trim())
      .filter(Boolean),
  );
  for (const ids of Object.values(cfg.auth?.order ?? {})) {
    if (Array.isArray(ids)) {
      for (const id of ids) {
        if (typeof id === "string" && id.trim()) {
          configDerivedProfileIds.add(id.trim());
        }
      }
    }
  }
  for (const id of collectMediaProfileIds(cfg)) {
    configDerivedProfileIds.add(id);
  }

  // configuredProfiles extends configDerivedProfileIds with store.order overrides.
  // store.order can still inform keep/prune decisions (profiles set via
  // 'models auth order set' must not be removed), but must not count toward the
  // empty-config safety threshold. (#2921223519)
  const configuredProfiles = new Set<string>(configDerivedProfileIds);

  // Load the store for inspection (collect storeProfileIds and storeOrder).
  // Both probes are read-only, so neither syncs external CLI credentials into the
  // store; the locked update below is the command's only write. (#2915530629)
  const storeLoadOpts = { allowKeychainPrompt: false, readOnly: true };
  const store = isMainAgentDir
    ? loadAuthProfileStoreWithoutExternalProfiles(agentDir)
    : loadAgentLocalAuthProfileStore(agentDir, storeLoadOpts);

  // Also keep profiles referenced in store.order (per-agent overrides set via
  // 'models auth order set'). These are not reflected in cfg.auth.order or
  // cfg.auth.profiles, so they would be incorrectly treated as stale without
  // this step. Note: these IDs are added to configuredProfiles (keep/prune), NOT
  // to configDerivedProfileIds (guard threshold). (#2921223519)
  for (const id of collectStoreOrderProfileIds(store)) {
    configuredProfiles.add(id);
  }

  const storeProfileIds = Object.keys(store.profiles);

  const toRemove = storeProfileIds.filter((id) => !configuredProfiles.has(id));
  const toKeep = storeProfileIds.filter((id) => configuredProfiles.has(id));

  // Safety guard: refuse to wipe everything when openclaw.json has no auth
  // config at all (e.g. profiles and order both absent/empty). This avoids
  // accidentally nuking a store-only setup. Require --dry-run to inspect.
  //
  // Evaluated against configDerivedProfileIds (cfg-only), NOT configuredProfiles.
  // configuredProfiles may include store.order IDs, which would silently defeat
  // this guard in a store-only setup. (#2921223519)
  if (configDerivedProfileIds.size === 0 && storeProfileIds.length > 0) {
    if (opts.dryRun) {
      if (opts.json) {
        runtime.log(
          JSON.stringify(
            {
              warning:
                "No profiles configured in openclaw.json auth.profiles or auth.order. All store profiles would be removed. Pass --force to proceed.",
              storeProfiles: storeProfileIds,
              dryRun: true,
            },
            null,
            2,
          ),
        );
      } else {
        runtime.log(
          "Warning: openclaw.json has no configured profiles. All store profiles would be removed.",
        );
        runtime.log(`In store: ${storeProfileIds.map(sanitizeProfileIdForDisplay).join(", ")}`);
        runtime.log("(dry run -- no changes written)");
      }
      return;
    }
    throw new Error(
      "openclaw.json has no configured auth profiles (auth.profiles and auth.order are both empty). " +
        "Run with --dry-run to inspect, or add profiles to openclaw.json before cleaning.",
    );
  }

  if (opts.json) {
    runtime.log(
      JSON.stringify(
        {
          agentId,
          agentDir,
          authStorePath,
          configuredProfiles: [...configuredProfiles],
          storeProfiles: storeProfileIds,
          toRemove,
          toKeep,
          dryRun: opts.dryRun ?? false,
        },
        null,
        2,
      ),
    );
    if (opts.dryRun || toRemove.length === 0) {
      return;
    }
  } else {
    runtime.log(`Agent:      ${agentId}`);
    runtime.log(`Auth file:  ${authStorePath}`);
    runtime.log(
      `Configured: ${[...configuredProfiles].map(sanitizeProfileIdForDisplay).join(", ") || "(none)"}`,
    );
    runtime.log(
      `In store:   ${storeProfileIds.map(sanitizeProfileIdForDisplay).join(", ") || "(none)"}`,
    );
  }

  if (toRemove.length === 0) {
    if (!opts.json) {
      runtime.log("Nothing to clean up.");
    }
    return;
  }

  if (!opts.json) {
    runtime.log(`\nProfiles to remove (${toRemove.length}):`);
    for (const id of toRemove) {
      runtime.log(`  - ${sanitizeProfileIdForDisplay(id)}`);
    }
    runtime.log(`Profiles to keep (${toKeep.length}):`);
    for (const id of toKeep) {
      runtime.log(`  + ${sanitizeProfileIdForDisplay(id)}`);
    }
  }

  if (opts.dryRun) {
    if (!opts.json) {
      runtime.log("\n(dry run -- no changes written)");
    }
    return;
  }

  // The empty-config guard above cannot see a plan that empties this store when
  // openclaw.json names only other agents' or providers' profiles. A store with nothing
  // configured is more likely store-only than stale, so it is not wiped.
  if (toKeep.length === 0) {
    throw new Error(
      `Refusing to remove every profile in ${authStorePath}: openclaw.json configures none of them. ` +
        "Add the ones to keep to openclaw.json auth.profiles, or remove profiles one at a time with `openclaw models auth logout <profileId>`.",
    );
  }

  // The locked update is the command's only write; it reloads this agent's own rows
  // inside the transaction. Retired auth.json/auth-profiles.json files are imported by
  // `openclaw doctor --fix`, not by a runtime load (docs/concepts/oauth.md), so a
  // write-enabled load here would migrate nothing and could only sync external CLI
  // credentials outside the lock.
  // Track actual removals inside the lock (concurrent gateway writes may have
  // already cleaned some ids between our initial read and lock acquisition).
  let actualRemoved = 0;

  const updated = await updateAuthProfileStoreWithLock({
    agentDir,
    // For non-main agent directories the write target is the agent-local file only.
    // Setting agentLocalOnly ensures the store loaded inside the lock is the
    // agent-local view (not the merged main+agent view a runtime read returns),
    // which prevents main-store profiles from being
    // written into the agent-local file (credential scope bleed).
    agentLocalOnly: !isMainAgentDir,
    updater: (freshStore: AuthProfileStore) => {
      let mutated = false;
      // The plan was made before the lock. A profile another writer has since added to this
      // agent's auth order is configured now, so it and its references stay.
      const orderedNow = collectStoreOrderProfileIds(freshStore);
      const removable = toRemove.filter((id) => !orderedNow.has(id));

      // Remove stale profiles
      for (const id of removable) {
        if (id in freshStore.profiles) {
          delete freshStore.profiles[id];
          actualRemoved++;
          mutated = true;
        }
      }

      // Prune removed ids from the order map; delete the key entirely when
      // the filtered list becomes empty (an empty array overrides config with
      // no candidates, which breaks provider auth resolution).
      const order = freshStore.order;
      if (order) {
        for (const provider of Object.keys(order)) {
          const existing = order[provider];
          if (Array.isArray(existing)) {
            const filtered = existing.filter((id) => !removable.includes(id));
            if (filtered.length !== existing.length) {
              mutated = true;
              if (filtered.length > 0) {
                order[provider] = filtered;
              } else {
                delete order[provider];
              }
            }
          }
        }
        if (Object.keys(order).length === 0) {
          delete freshStore.order;
        }
      }

      // Prune removed ids from usageStats
      if (freshStore.usageStats) {
        for (const id of removable) {
          if (id in freshStore.usageStats) {
            delete freshStore.usageStats[id];
            mutated = true;
          }
        }
      }

      // Prune removed ids from lastGood (provider -> profileId map)
      if (freshStore.lastGood) {
        for (const [provider, profileId] of Object.entries(freshStore.lastGood)) {
          if (removable.includes(profileId)) {
            delete freshStore.lastGood[provider];
            mutated = true;
          }
        }
      }

      return mutated;
    },
  });

  if (!updated) {
    // updateAuthProfileStoreWithLock returns null for any internal failure (lock
    // contention, I/O error, permission denied, disk full, etc.) — not just
    // lock contention. The original message was misleading; use a generic message
    // so the error accurately reflects that any write failure is possible.
    throw new Error(
      "Failed to update the auth profile store (write failed — check for lock contention, I/O errors, or permission issues).",
    );
  }

  if (opts.json) {
    runtime.log(JSON.stringify({ ok: true, removed: actualRemoved }, null, 2));
  } else {
    runtime.log(`\nRemoved ${actualRemoved} stale profile(s). Restart the gateway to apply.`);
  }
}
