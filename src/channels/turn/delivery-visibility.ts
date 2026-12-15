/** Visibility predicates for channel-turn delivery outcomes.
 *
 * Split out of ./lifecycle.ts to keep that file within the max-lines budget.
 * These are pure `unknown`-in predicates over the structural `visibleReplySent`
 * marker that delivery adapters stamp onto results and errors.
 */

import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { toCoreManagedDeliveryInfo } from "./direct-delivery-custody.js";
import type {
  ChannelDeliveryResult,
  ChannelEventDeliveryAdapter,
  ChannelTurnDeliveryAdapter,
} from "./types.js";

export type AnyChannelDeliveryAdapter = ChannelEventDeliveryAdapter | ChannelTurnDeliveryAdapter;

export const CHANNEL_TURN_DISPATCH_FALLBACK_TEXT =
  "I hit a problem handling that message. Please try again, or use /new.";

/** Outbound send policy a direct reply passes before delivery; a suppression means do not send. */
export type ChannelTurnFallbackSendPolicy = (
  payload: ReplyPayload,
) => Promise<{ payload: ReplyPayload; suppression?: ChannelDeliveryResult }>;

/** Sends the visible non-outcome fallback through the adapter's direct deliverer. */
export async function deliverChannelTurnDispatchFallback(
  delivery: AnyChannelDeliveryAdapter,
  payload: ReplyPayload,
  sendPolicy?: ChannelTurnFallbackSendPolicy,
): Promise<void> {
  // AnyChannelDeliveryAdapter is a union: the provider-owned variant declares
  // `deliver?: never`. Same guard the routed direct branch uses.
  if (!("deliver" in delivery) || !delivery.deliver) {
    throw new Error("channel delivery adapter is missing a direct deliverer");
  }
  // A routed reply runs `message_sending` before its direct send; the fallback
  // honors the same plugin policy so a suppressed conversation stays silent.
  const decision = sendPolicy ? await sendPolicy(payload) : { payload };
  if (decision.suppression) {
    return;
  }
  await delivery.deliver(
    decision.payload,
    toCoreManagedDeliveryInfo({ kind: "final" }, decision.payload),
  );
}

// A failure whose own error carries the durable partial-send / visible-send
// marker (markDurableInboundReplyDeliveryErrorVisible,
// markChannelDeliveryErrorVisible) already put something in front of the user;
// the fallback must never double-send over it.
export function failureAlreadyDeliveredVisible(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    // SAFETY: the typeof "object" and non-null guards above make this optional-property probe total.
    (error as { visibleReplySent?: unknown }).visibleReplySent === true
  );
}

/** Stamps an error as having already reached the user, wrapping it when frozen. */
export function markChannelDeliveryErrorVisible(error: unknown): unknown {
  if (isRecord(error)) {
    try {
      Object.assign(error, { sentBeforeError: true, visibleReplySent: true });
      return error;
    } catch {
      // Fall back to a wrapper when a platform error object is non-extensible.
    }
  }
  const visibleError = new Error("visible channel reply delivery failed", { cause: error });
  Object.assign(visibleError, { sentBeforeError: true, visibleReplySent: true });
  return visibleError;
}
