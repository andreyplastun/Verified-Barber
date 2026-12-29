import { sql, type SQLWrapper } from 'drizzle-orm';
import { waProvider } from './wa-cloud';

// Only solicited Meta replies are outside the outbound invitation budget.
export function usesOutboundSlot(type: SQLWrapper, provider = waProvider()) {
  return provider === 'cloud' ? sql`${type} NOT IN ('autoreply','optout_confirm')` : sql`TRUE`;
}

export function replyWindowOpen(inOutboundWindow: boolean, provider = waProvider()) {
  return provider === 'cloud' || inOutboundWindow;
}

// Same dispatcher lease, queue and sending state as the regular claim. The
// caller handles expiry and checks the real inbound window before handoff.
export function claimDueCloudReply() {
  return sql`UPDATE wa_messages SET status='sending', sending_started_at=now() AT TIME ZONE 'UTC'
    WHERE id=(SELECT id FROM wa_messages
      WHERE message_type IN ('autoreply','optout_confirm') AND booking_id=0 AND specialist_id=0 AND status='queued'
        AND scheduled_at<=now() AT TIME ZONE 'UTC'
        AND EXISTS (SELECT 1 FROM app_config WHERE key='WA_SENDING_ENABLED' AND value='true')
      ORDER BY scheduled_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id`;
}
