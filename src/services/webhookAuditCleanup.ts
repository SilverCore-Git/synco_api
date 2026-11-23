import type { BatchGate } from './purgeGate.js';
import type { prisma as PrismaClientInstance } from '../lib/prisma.js';

type AuditDb = Pick<typeof PrismaClientInstance, 'webhookAuditLog'>;

/**
 * Purge les entrées de WebhookAuditLog plus anciennes que `retentionDays`.
 *
 * Sans purge, une table alimentée par des requêtes publiques non
 * authentifiées croît sans borne (cf. audit M7) — dégradation des requêtes
 * sur la table, croissance de l'espace disque, journal dilué au point de
 * devenir inexploitable pour un usage forensique.
 *
 * Lancée par le moteur de purge (`src/privacy/purgeEngine.ts`, tâche `webhook.audit`, lot R1) ;
 * ce fichier n'en déclenche aucune lui-même. Signature inchangée ; la purge est BORNÉE : au plus
 * `maxBatches` lots de `batchSize` lignes (les plus anciennes d'abord), le reste à la passe suivante.
 */
export async function purgeOldWebhookAuditLogs(
  retentionDays = 90,
  { batchSize = 1_000, maxBatches = 5, db: given, now = Date.now(), gate }: { batchSize?: number; maxBatches?: number; db?: AuditDb; now?: number; gate?: BatchGate } = {},
): Promise<number> {
  // Import paresseux : un test qui fournit sa base n'a pas besoin de DATABASE_URL.
  const db = given ?? (await import('../lib/prisma.js')).prisma;
  const cutoff = new Date(now - retentionDays * 86_400_000);
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    if (gate && !(await gate())) break;
    const batch = await db.webhookAuditLog.findMany({
      where: { timestamp: { lt: cutoff } },
      orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
      take: batchSize,
      select: { id: true },
    });
    if (!batch.length) break;
    const { count } = await db.webhookAuditLog.deleteMany({ where: { id: { in: batch.map((row) => row.id) } } });
    total += count;
    if (batch.length < batchSize) break;
  }
  return total;
}
