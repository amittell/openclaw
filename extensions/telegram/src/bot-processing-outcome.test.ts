/** Fork-only: the visible-reply delivery fact that fences a Telegram update retry. */
import { describe, expect, it } from "vitest";
import {
  captureTelegramVisibleReplyDelivered,
  markTelegramVisibleMessageDelivered,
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

  it.each([
    { name: "another topic", inbound: { message_thread_id: 7 }, sent: { message_thread_id: 9 } },
    { name: "General from a topic", inbound: { message_thread_id: 7 }, sent: {} },
    { name: "a topic from General", inbound: undefined, sent: { message_thread_id: 9 } },
    {
      name: "another channel direct-messages topic",
      inbound: { direct_messages_topic_id: 3 },
      sent: { direct_messages_topic_id: 4 },
    },
  ])("does not count a send to $name of the same chat", async ({ inbound, sent }) => {
    // Forum topics share one chat id; only the topic tells the conversations apart.
    await runWithTelegramUpdateProcessingFrame(async () => {
      const hasDelivered = captureTelegramVisibleReplyDelivered(UPDATE_CHAT_ID, inbound);
      markTelegramVisibleReplyDelivered(UPDATE_CHAT_ID, sent);
      expect(hasDelivered()).toBe(false);
      return undefined;
    });
  });

  it.each([
    { name: "its own topic", inbound: { message_thread_id: 7 }, sent: { message_thread_id: 7 } },
    { name: "General, which sends without a topic", inbound: undefined, sent: {} },
  ])("counts a send to $name", async ({ inbound, sent }) => {
    await runWithTelegramUpdateProcessingFrame(async () => {
      const hasDelivered = captureTelegramVisibleReplyDelivered(UPDATE_CHAT_ID, inbound);
      // Accepted send params also carry reply and markup fields; only the topic counts.
      const accepted: Record<string, unknown> = { ...sent, reply_parameters: { message_id: 1 } };
      markTelegramVisibleReplyDelivered(UPDATE_CHAT_ID, accepted);
      expect(hasDelivered()).toBe(true);
      return undefined;
    });
  });

  it.each([
    {
      name: "a forum topic message",
      delivered: { message_thread_id: 7, is_topic_message: true },
      inbound: { message_thread_id: 7 },
    },
    {
      name: "a non-forum reply chain, by its chat",
      delivered: { message_thread_id: 3000 },
      inbound: undefined,
    },
    {
      name: "a channel direct-messages topic",
      delivered: { direct_messages_topic: { topic_id: 3 } },
      inbound: { direct_messages_topic_id: 3 },
    },
  ])(
    "keys a returned message on where Telegram placed it: $name",
    async ({ delivered, inbound }) => {
      await runWithTelegramUpdateProcessingFrame(async () => {
        const hasDelivered = captureTelegramVisibleReplyDelivered(UPDATE_CHAT_ID, inbound);
        markTelegramVisibleMessageDelivered(
          { chat: { id: UPDATE_CHAT_ID }, ...delivered },
          "unused",
        );
        expect(hasDelivered()).toBe(true);
        return undefined;
      });
    },
  );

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
