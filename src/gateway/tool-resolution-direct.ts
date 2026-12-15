import { isOwnerOnlyToolStub } from "../agents/owner-only-tool-stub-marker.js";

/**
 * The OpenClaw tools a direct invocation offers. Owner-only stubs keep an agent turn's prompt
 * owner-shaped; this surface omits owner-only tools for non-owners instead, as it does the core
 * ones. A node exec surface also leaves out the Gateway-local `exec`.
 */
export function directInvocationBaseTools<T extends { name: string }>(
  tools: readonly T[],
  nodeExecSurface: boolean,
): T[] {
  return tools.filter(
    (tool) =>
      !isOwnerOnlyToolStub(tool) && !(nodeExecSurface && tool.name.trim().toLowerCase() === "exec"),
  );
}
