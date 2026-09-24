// ============================================
// Permissions effectives d'un webhook
// ============================================

// Module sans dépendance : la décision porte sur le payload déjà mappé, et
// doit rester testable sans Prisma ni serveur.

import type { WebhookPayload } from '@/types/webhooks.js';

/**
 * Renvoie les permissions que ce payload exige et que le webhook n'a pas.
 *
 * L'évaluation se fait sur le payload APRÈS mapping (un payload GitHub brut
 * devient des embeds) : c'est pour ça qu'elle vit dans le contrôleur de
 * réception et non dans un middleware d'authentification.
 */
export function missingWebhookPermissions(
  payload: Pick<WebhookPayload, 'content' | 'embeds' | 'attachments'>,
  granted: readonly string[]
): string[] {
  const missing: string[] = [];

  if (payload.content && !granted.includes('send_messages')) {
    missing.push('send_messages');
  }
  if (payload.embeds?.length && !granted.includes('send_embeds')) {
    missing.push('send_embeds');
  }
  if (payload.attachments?.length && !granted.includes('send_attachments')) {
    missing.push('send_attachments');
  }

  return missing;
}
