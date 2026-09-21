/**
 * Job de fond pour les connexions ICS_URL (`node-cron`, même conventions que
 * googleCalendarSync.ts) : pas d'équivalent à un canal de notification push
 * côté ICS (flux statique) — resync horaire pour tout le monde, c'est le
 * seul mécanisme de fraîcheur possible. ICS_FILE n'est jamais touché ici
 * (pas d'URL à refetch, resync = ré-upload manuel par l'utilisateur).
 */
import cron from 'node-cron';
import { prisma } from '@/lib/prisma.js';
import { pullIcsConnection } from '@/services/icsCalendar/icsSyncService.js';

const BATCH_SIZE = 100;

async function runCycle(): Promise<void> {
    const connections = await prisma.externalCalendarConnection.findMany({
        where: { status: 'ACTIVE', provider: 'ICS_URL' },
        take: BATCH_SIZE
    });

    for (const connection of connections) {
        try {
            await pullIcsConnection(connection);
        } catch (err) {
            // Une connexion en échec ne doit jamais interrompre le cycle des autres.
            console.error('[icsCalendarSync] échec pour la connexion', connection.id, err instanceof Error ? err.message : err);
        }
    }
}

cron.schedule('0 * * * *', () => {
    runCycle().catch(err => console.error('[icsCalendarSync] échec du cycle', err));
});
