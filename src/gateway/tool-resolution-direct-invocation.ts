import { isOwnerOnlyToolStub } from "../agents/owner-only-tool-stub-marker.js";
import type { ChatType } from "../channels/chat-type.js";
import { inferChatTypeFromTarget } from "../infra/outbound/targets.js";

/**
 * A direct invocation is bound to a conversation only by its hints. Report that
 * conversation's kind as outbound targets infer it, so chat-type confinement
 * applies as it does to a turn from there.
 */
export function directInvocationChatType(
  surface: string,
  messageProvider: string | undefined,
  boundChannelId: string | undefined,
): ChatType | undefined {
  return surface === "http" && messageProvider && boundChannelId
    ? inferChatTypeFromTarget({ channel: messageProvider, to: boundChannelId })
    : undefined;
}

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
