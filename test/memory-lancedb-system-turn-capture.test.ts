// Core's generated system turns must never become memory-lancedb memories.
import { describe, expect, it } from "vitest";
import {
  capturableUserText,
  sanitizeForMemoryCapture,
  shouldCapture,
} from "../extensions/memory-lancedb/test-api.js";
import { SILENT_STOP_DELIVERY_RETRY_INSTRUCTION } from "../src/agents/embedded-agent-runner/run/incomplete-turn-recovery.js";
import { formatSystemTurnPrompt } from "../src/sessions/system-turn-prompt.js";

describe("memory-lancedb capture of core system turns", () => {
  it("rejects the restart recovery turn that formatSystemTurnPrompt builds", () => {
    // The restart recovery body as the bots saw it: its tool-failure sentence's "never" is what
    // matched the capture triggers. 12.12's rewording of that sentence (#217959) no longer matches,
    // so the control keeps the wording that did and still proves a capturable body is rejected.
    const body =
      "Your previous turn was interrupted by a gateway restart while OpenClaw was waiting on " +
      "tool/model work. The restart did not cancel the user's task. Continue from the " +
      "existing transcript and finish the task. If a tool failed, say so; never claim completion " +
      "or success.";
    const options = { maxChars: 2_000 };
    expect(shouldCapture(sanitizeForMemoryCapture(body), options)).toBe(true);

    const prompt = formatSystemTurnPrompt(body);

    expect(shouldCapture(prompt, options)).toBe(false);
    expect(shouldCapture(sanitizeForMemoryCapture(prompt), options)).toBe(false);
  });

  it("skips the embedded runner's silent-stop delivery nudge", () => {
    // Its "never" matches a capture trigger; the turn reaches capture with a timestamp envelope.
    for (const turn of [
      SILENT_STOP_DELIVERY_RETRY_INSTRUCTION,
      `[Mon 2026-11-09 23:55 EST] ${SILENT_STOP_DELIVERY_RETRY_INSTRUCTION}`,
    ]) {
      expect(capturableUserText(turn), turn).toBeUndefined();
    }
  });
});
