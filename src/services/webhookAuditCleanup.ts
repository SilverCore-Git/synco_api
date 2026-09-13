import { prisma } from '../lib/prisma.js';

/**
 * Purge les entrées de WebhookAuditLog plus anciennes que `retentionDays`.
 *
 * Sans purge, une table alimentée par des requêtes publiques non
 * authentifiées croît sans borne (cf. audit M7) — dégradation des requêtes
 * sur la table, croissance de l'espace disque, journal dilué au point de
 * devenir inexploitable pour un usage forensique.
 *
 * À invoquer via une tâche planifiée (cron applicatif ou tâche PostgreSQL) ;
 * ce fichier n'en déclenche aucune lui-même.
 */
export async function purgeOldWebhookAuditLogs(retentionDays = 90): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const { count } = await prisma.webhookAuditLog.deleteMany({
    where: { timestamp: { lt: cutoff } },
  });
  return count;
}
