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
// Un fetch borné à 30s (TOTAL_TIMEOUT_MS, icsFetchService.ts) × 100
// connexions séquentielles reste jusqu'à 50 minutes pour un seul cycle
// horaire — un petit parallélisme raccourcit le pire cas sans permettre à
// une poignée de flux lents de monopoliser tout le réseau sortant du
// processus à la fois (audit QI9).
const CONCURRENCY = 5;

let running = false;

async function runCycle(): Promise<void> {
    // `take: BATCH_SIZE` sans `orderBy` renvoyait le même sous-ensemble à
    // chaque cycle dès que la plateforme dépasse 100 connexions ICS actives :
    // les suivantes n'étaient jamais synchronisées. Trier par la plus
    // ancienne synchronisation fait tourner équitablement toutes les
    // connexions au fil des cycles (audit QI9).
    const connections = await prisma.externalCalendarConnection.findMany({
        where: { status: 'ACTIVE', provider: 'ICS_URL' },
        orderBy: { lastSyncedAt: { sort: 'asc', nulls: 'first' } },
        take: BATCH_SIZE
    });

    let cursor = 0;
    async function worker(): Promise<void> {
        for (;;) {
            const connection = connections[cursor++];
            if (!connection) return;
            try {
                await pullIcsConnection(connection);
            } catch (err) {
                // Une connexion en échec ne doit jamais interrompre le cycle des autres.
                console.error('[icsCalendarSync] échec pour la connexion', connection.id, err instanceof Error ? err.message : err);
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, connections.length) }, worker));
}

cron.schedule('0 * * * *', () => {
    // Un cycle qui dépasse l'heure (flux lents cumulés d'une exécution à
    // l'autre) ne doit jamais en chevaucher un second : sans ce verrou,
    // chaque nouveau déclenchement horaire empilait ses propres requêtes et
    // tampons par-dessus celles du cycle précédent, encore en cours (audit QI9).
    if (running) {
        console.warn('[icsCalendarSync] cycle précédent toujours en cours, ce déclenchement est ignoré');
        return;
    }
    running = true;
    runCycle()
        .catch(err => console.error('[icsCalendarSync] échec du cycle', err))
        .finally(() => { running = false; });
});
