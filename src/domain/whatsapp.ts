/**
 * WhatsApp channel rules (pure, no I/O). Meta's customer service window is a fixed 24 h from the
 * customer's last message: free-form text may only be sent inside it; outside it only approved
 * templates. We never send marketing templates.
 */
export const WHATSAPP_SERVICE_WINDOW_HOURS = 24;

/** Fixed reply to inbound messages we do not read (voice notes, images, documents, stickers …). */
export const UNSUPPORTED_INBOUND_REPLY =
  'Por ahora solo leemos texto; para hablar por voz usa el chat de la web.';

/** At most one fixed reply per thread within this period (an album of 10 photos gets one notice). */
export const UNSUPPORTED_REPLY_THROTTLE_MINUTES = 10;

/** Inbound message types whose content we read as text. */
export const WHATSAPP_TEXT_TYPES = ['text', 'button', 'interactive'] as const;
/** Inbound types recorded silently (no fixed reply, no work item). */
export const WHATSAPP_SILENT_TYPES = ['reaction', 'system'] as const;

export type InboundHandling = 'text' | 'silent' | 'unsupported';

export function classifyInbound(type: string): InboundHandling {
  if ((WHATSAPP_TEXT_TYPES as readonly string[]).includes(type)) return 'text';
  if ((WHATSAPP_SILENT_TYPES as readonly string[]).includes(type)) return 'silent';
  // audio (incl. voice notes), image, video, document, sticker, location, contacts, order,
  // unsupported and any type Meta adds later: the fact is stored, the content is not read.
  return 'unsupported';
}

export function serviceWindowExpiresAt(lastInboundAt: Date | null): Date | null {
  return lastInboundAt ? new Date(lastInboundAt.getTime() + WHATSAPP_SERVICE_WINDOW_HOURS * 3_600_000) : null;
}

export function isServiceWindowOpen(lastInboundAt: Date | null, now: Date): boolean {
  const exp = serviceWindowExpiresAt(lastInboundAt);
  return exp !== null && now.getTime() < exp.getTime();
}

export const WHATSAPP_DELIVERY_STATUSES = ['accepted', 'sent', 'delivered', 'read', 'failed'] as const;
export type WhatsAppDeliveryStatus = (typeof WHATSAPP_DELIVERY_STATUSES)[number];
const RANK: Record<WhatsAppDeliveryStatus, number> = {
  accepted: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 4,
};

/**
 * Status webhooks can arrive out of order. Progress is monotonic (accepted → sent → delivered → read);
 * `failed` always wins and is terminal.
 */
export function shouldApplyStatus(current: WhatsAppDeliveryStatus | null, next: WhatsAppDeliveryStatus) {
  if (current === null) return true;
  if (current === 'failed') return false;
  if (next === 'failed') return true;
  return RANK[next] > RANK[current];
}

/**
 * Calendar month used for the free-service-message counter. UTC (Meta reports usage in UTC); for
 * America/La_Paz (UTC−4, no DST) this shifts the boundary by four hours.
 */
export function usageMonth(at: Date): string {
  return at.toISOString().slice(0, 7);
}

/** Template categories as named by Meta. Only utility (transactional) templates are allowed. */
export type WhatsAppTemplateCategory = 'utility' | 'authentication' | 'marketing';
export function isAllowedTemplateCategory(c: string): boolean {
  return c.toLowerCase() === 'utility';
}
