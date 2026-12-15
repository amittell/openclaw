/** Fork-only: the visible-reply delivery fact that fences a Telegram update retry. */
import { describe, expect, it } from "vitest";
import {
  captureTelegramVisibleReplyDelivered,
  markTelegramVisibleReplyDelivered,
  runWithTelegramUpdateProcessingFrame,
} from "./bot-processing-outcome.js";

const UPDATE_CHAT_ID = 4242;

describe("Telegram visible-reply delivery fact", () => {
  it("records delivery on the owning frame and reads it back", async () => {
    await runWithTelegramUpdateProcessingFrame(async () => {
      const hasDelivered = captureTelegramVisibleReplyDelivered(UPDATE_CHAT_ID);
      expect(hasDelivered()).toBe(false);
      markTelegramVisibleReplyDelivered(String(UPDATE_CHAT_ID));
      expect(hasDelivered()).toBe(true);
      return undefined;
    });
  });

  it("does not count a message delivered to another chat as this update's reply", async () => {
    // A turn can send elsewhere (another chat, an approver's DM) before it fails.
    // Counting that would commit the replay guard and drop the unanswered message.
    await runWithTelegramUpdateProcessingFrame(async () => {
      const hasDelivered = captureTelegramVisibleReplyDelivered(UPDATE_CHAT_ID);
      markTelegramVisibleReplyDelivered(-1001234567890);
      expect(hasDelivered()).toBe(false);
      return undefined;
    });
  });

  it("shares the fact with nested middleware, which is the ingress owner's frame", async () => {
    await runWithTelegramUpdateProcessingFrame(async () => {
      const hasDelivered = captureTelegramVisibleReplyDelivered(UPDATE_CHAT_ID);
      await runWithTelegramUpdateProcessingFrame(async () => {
        markTelegramVisibleReplyDelivered(UPDATE_CHAT_ID);
        return undefined;
      });
      // The nested call reuses the outer frame, so a reply sent by inner
      // middleware must still fence the outer attempt's retry decision.
      expect(hasDelivered()).toBe(true);
      return undefined;
    });
  });

  it("answers for its own update while another update's frame is current", async () => {
    // Settlement runs on the followup drain chain, whose ambient frame belongs to
    // whichever update rooted it. Reading there must not answer for this attempt.
    const captured = await runWithTelegramUpdateProcessingFrame(async () =>
      captureTelegramVisibleReplyDelivered(UPDATE_CHAT_ID),
    );
    await runWithTelegramUpdateProcessingFrame(async () => {
      markTelegramVisibleReplyDelivered(UPDATE_CHAT_ID);
      expect(captured.value()).toBe(false);
      return undefined;
    });
    expect(captured.value()).toBe(false);
  });

  it("stays false for a dispatch captured with no active frame", () => {
    // A false negative costs a duplicate reply; a false positive drops the
    // user's message, so an unknown owner keeps the pre-existing retry.
    const hasDelivered = captureTelegramVisibleReplyDelivered(UPDATE_CHAT_ID);
    markTelegramVisibleReplyDelivered(UPDATE_CHAT_ID);
    expect(hasDelivered()).toBe(false);
  });
});
