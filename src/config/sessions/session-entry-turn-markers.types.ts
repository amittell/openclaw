// The fork's session-entry turn markers, split out of types.ts (line cap). Each one lets a
// later admission tell a repeat from new work.
export type SessionEntryTurnMarkers = {
  /**
   * Last content projected into this session by the heartbeat
   * target-awareness event ("A heartbeat delivered this message to this
   * channel:"). Stored on the target session entry; suppresses
   * re-projection of identical content within the 24h heartbeat duplicate
   * window, where each repeat otherwise triggers an extra agent turn in the
   * originating conversation (2026-09-11 repeated-relay incident).
   */
  lastHeartbeatAwarenessText?: string;
  /** Timestamp (ms) when lastHeartbeatAwarenessText was projected. */
  lastHeartbeatAwarenessSentAt?: number;
  /**
   * Request hash of the most recent user turn whose run reached `final`.
   * ONE slot: a later completed turn overwrites it. Read only at pending-input
   * admission, to tell a re-presentation of an already-ANSWERED turn from a
   * re-drive of a turn that died before answering.
   */
  lastCompletedTurnRequestHash?: string;
  /** Timestamp (ms) when lastCompletedTurnRequestHash reached `final`. */
  lastCompletedTurnAt?: number;
};
