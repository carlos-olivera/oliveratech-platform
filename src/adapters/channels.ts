import type { Logger } from '../observability/logger.js';
import type { ChannelGateway } from '../ports/misc.js';

/**
 * Development gateway: records deliveries and logs only the message id (never body or recipient).
 * Real channel adapters (WhatsApp Business, web chat push …) implement the same port.
 */
export class RecordingChannelGateway implements ChannelGateway {
  readonly delivered: Array<{ channel: string; to: string; body: string; messageId: string }> = [];
  constructor(private readonly logger?: Logger) {}
  async deliver(msg: { channel: string; to: string; body: string; messageId: string }): Promise<void> {
    this.delivered.push(msg);
    this.logger?.info('outbound message delivered (recording gateway)', {
      messageId: msg.messageId,
      channel: msg.channel,
    });
  }
}
