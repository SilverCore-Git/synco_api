/**
 * Job de fond pour les connexions Google Calendar (`node-cron`, même
 * conventions que agendaReminders.ts) :
 *  - renouvelle les canaux de notification push (`events.watch`) avant leur
 *    expiration (Google plafonne à 7 jours) ;
 *  - fait un pull de secours pour les connexions sans canal actif (pas
 *    d'API_PUBLIC_URL HTTPS en local, ou webhook manqué) plutôt que de
 *    dépendre uniquement des notifications push.
 */
import cron from 'node-cron';
import { prisma } from '@/lib/prisma.js';
import { pullConnection } from '@/services/googleCalendar/syncService.js';
import { ensureWatchChannel, needsWatchRenewal } from '@/services/googleCalendar/watchService.js';

const BATCH_SIZE = 100;
// Filet de sécurité quand aucun canal push n'est actif — pas de "temps réel"
// dans ce cas, mais jamais plus de 15 min de retard sur le calendrier externe.
const FALLBACK_POLL_INTERVAL_MS = 15 * 60 * 1000;

async function runCycle(): Promise<void> {
    // provider: 'GOOGLE' — les connexions ICS_URL ont leur propre cron
    // (icsCalendarSync.ts) ; ensureWatchChannel/pullConnection sont
    // spécifiques à l'API Google et planteraient sur une connexion ICS.
    const connections = await prisma.externalCalendarConnection.findMany({
        where: { status: 'ACTIVE', provider: 'GOOGLE' },
        take: BATCH_SIZE
    });

    for (const connection of connections) {
        try {
            if (needsWatchRenewal(connection)) {
                await ensureWatchChannel(connection);
            }

            const hasActiveChannel = !!connection.watchExpiresAt && connection.watchExpiresAt.getTime() > Date.now();
            const staleSince = !connection.lastSyncedAt || Date.now() - connection.lastSyncedAt.getTime() > FALLBACK_POLL_INTERVAL_MS;

            if (!hasActiveChannel && staleSince) {
                await pullConnection(connection);
            }
        } catch (err) {
            // Une connexion en échec ne doit jamais interrompre le cycle des autres.
            console.error('[googleCalendarSync] échec pour la connexion', connection.id, err instanceof Error ? err.message : err);
        }
    }
}

cron.schedule('*/5 * * * *', () => {
    runCycle().catch(err => console.error('[googleCalendarSync] échec du cycle', err));
});
