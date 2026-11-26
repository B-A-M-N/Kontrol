/**
 * Scheduled Pull transport adapter: makes invocation available for
 * authenticated pull claims without sending any outbound network request.
 */
import type { ReviewerTransportAdapter, TransportDispatchOutcome } from "../transports.js";

export function createScheduledPullTransport(): ReviewerTransportAdapter {
  return {
    transport: "scheduled_pull",
    async dispatch(): Promise<TransportDispatchOutcome> {
      return { status: "no_op_pull" };
    },
  };
}
