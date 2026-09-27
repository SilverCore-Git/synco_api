// ============================================
// Aiguillage des requêtes /api/webhooks
// ============================================

// Module volontairement sans dépendance : il est monté dans la chaîne
// Express avant tout le reste, et doit rester testable sans démarrer
// Prisma ni le serveur Socket.IO.

// Sous-chemins de GESTION d'un webhook : ils partagent le préfixe
// /api/webhooks/<id>/… avec la route publique de réception
// /api/webhooks/<id>/<token>, mais doivent aller au routeur privé
// (authMiddleware + express.json()).
const MANAGEMENT_SUBPATHS = new Set([
  'test',
  'regenerate',
  'stats',
  'messages',
  'audit-logs'
]);

/**
 * Le routeur de réception (src/routes/webhookReception.ts) se termine par un
 * 404 attrape-tout : lui confier une requête qui ne lui est pas destinée la
 * condamne avec « Webhook endpoint not found ». Il ne doit donc voir que la
 * forme exacte de la réception — /<webhookId>/<token>, avec ou sans suffixe
 * /github — et laisser tout le reste (GET/PUT/DELETE sur /api/webhooks/<id>
 * et les sous-chemins de gestion) descendre vers le routeur de gestion.
 *
 * Le chemin attendu est relatif au point de montage /api/webhooks.
 */
export function isWebhookReceptionPath(path: string): boolean {
  const segments = path.split('/').filter(Boolean);

  if (segments.length === 2) return !MANAGEMENT_SUBPATHS.has(segments[1]!);
  if (segments.length === 3) return segments[2] === 'github';

  return false;
}
