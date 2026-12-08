import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { resolveStoredSubagentCapabilities } from "./subagents/spawn/subagent-capabilities.js";
import { withPreparedSessionCapabilityRead } from "./subagents/spawn/subagent-session-store.js";

export function createSubagentExecutionResolver(defaults?: ExecToolDefaults) {
  let subagentExecutionPromise: Promise<boolean> | undefined;
  return () =>
    defaults?.preparedSubagentExecution ??
    (subagentExecutionPromise ??= withPreparedSessionCapabilityRead(
      () =>
        resolveStoredSubagentCapabilities(defaults?.runSessionKey ?? defaults?.sessionKey, {
          cfg: defaults?.config,
        }).depth > 0,
    ));
}
