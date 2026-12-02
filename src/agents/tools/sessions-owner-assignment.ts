import { ToolAuthorizationError } from "./common.js";
import { formatSessionToolAccessDenial, resolveSessionToolAccess } from "./sessions-access.js";

type SessionAccessRequest = Omit<Parameters<typeof resolveSessionToolAccess>[0], "visibility">;

/**
 * Fork rule (2026-10-12): an explicit non-owner turn may reassign its own session and the
 * sessions it spawned, never wider than `tree`. #154239 let it reassign any visible session,
 * and the default visibility (`all`) makes every session on the Gateway visible, other agents'
 * included. Split out of sessions-tool.ts (line cap).
 */
export async function assertNonOwnerAssignmentInTree(
  accessRequest: SessionAccessRequest,
  targetSessionKey: string,
): Promise<void> {
  const treeAccess = await resolveSessionToolAccess({ ...accessRequest, visibility: "tree" });
  if (treeAccess.allowed) {
    return;
  }
  // A failed lineage lookup is not a verdict on the target: report the lookup failure.
  if (treeAccess.reasonCode.startsWith("session_ownership_lookup_failed")) {
    throw new ToolAuthorizationError(
      formatSessionToolAccessDenial(treeAccess, { action: "status", targetSessionKey }),
    );
  }
  throw new ToolAuthorizationError(
    "Non-owner callers can assign an owner only for the current session or a session it spawned",
  );
}
