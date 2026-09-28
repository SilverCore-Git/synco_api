/**
 * Poller des rapports d'activité — tourne chaque minute (`node-cron`), mêmes
 * conventions que `agendaReminders.ts`.
 *
 * Ces crons tournent DANS le process API (cf. les imports en bas de
 * src/index.ts) : deux instances d'API exécuteraient donc ce tick en
 * parallèle. D'où la réservation par `updateMany` conditionné sur le
 * `nextRunAt` qu'on vient de lire — seule l'instance dont la mise à jour
 * touche effectivement une ligne poursuit l'envoi. C'est l'équivalent d'un
 * compare-and-swap, obtenu sans SQL brut ni verrou consultatif.
 */
import cron from 'node-cron';
import { prisma } from '@/lib/prisma.js';
import { computeNextRunAt, type ReportSchedule } from '@/services/activityReport/schedule.js';
import { generateAndSend } from '@/services/activityReport/generate.js';

const BATCH_SIZE = 100;

/**
 * Marge de rattrapage : un rapport dû dans les dernières 24 h part encore
 * (tolère un redémarrage du poller), au-delà on le replanifie sans envoyer —
 * un rapport de la semaine dernière n'intéresse plus personne.
 */
const CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;

function scheduleOf(report: {
    rhythm: string;
    sendTimes: number[];
    activeWeekdays: number[];
    intervalHours: number | null;
    activeFromMinute: number | null;
    activeUntilMinute: number | null;
    dayOfMonth: number | null;
    timezone: string;
    startsAt: Date | null;
    endsAt: Date | null;
}): ReportSchedule {
    return {
        rhythm: report.rhythm as ReportSchedule['rhythm'],
        sendTimes: report.sendTimes,
        activeWeekdays: report.activeWeekdays,
        intervalHours: report.intervalHours,
        activeFromMinute: report.activeFromMinute,
        activeUntilMinute: report.activeUntilMinute,
        dayOfMonth: report.dayOfMonth,
        timezone: report.timezone,
        startsAt: report.startsAt,
        endsAt: report.endsAt,
    };
}

async function tick(): Promise<void> {
    const now = new Date();

    const due = await prisma.activityReport.findMany({
        where: { enabled: true, nextRunAt: { not: null, lte: now } },
        orderBy: { nextRunAt: 'asc' },
        take: BATCH_SIZE,
    });

    for (const report of due) {
        const claimedAt = report.nextRunAt;
        if (!claimedAt) continue;

        const next = computeNextRunAt(scheduleOf(report), now);

        // Réservation : la clause sur nextRunAt fait échouer la mise à jour si
        // une autre instance est passée avant. count === 0 signifie « déjà
        // pris », et on passe au suivant sans rien envoyer.
        const claim = await prisma.activityReport.updateMany({
            where: { id: report.id, nextRunAt: claimedAt },
            data: { nextRunAt: next, lastRunAt: now },
        });
        if (claim.count === 0) continue;

        // Trop en retard : on a déjà replanifié ci-dessus, on n'envoie pas.
        if (now.getTime() - claimedAt.getTime() > CATCH_UP_WINDOW_MS) {
            console.warn(`[activityReports] ${report.id} dû depuis plus de 24 h, replanifié sans envoi`);
            continue;
        }

        try {
            const { outcome, totalItems } = await generateAndSend(report.id, { now });

            // lastSentAt n'avance QUE sur un envoi réussi : c'est le filigrane
            // de la prochaine fenêtre. L'avancer sur un saut ferait disparaître
            // définitivement l'activité de la période écartée.
            if (outcome === 'SENT') {
                await prisma.activityReport.update({
                    where: { id: report.id },
                    data: { lastSentAt: now },
                });
            }

            console.log(`[activityReports] ${report.id}: ${outcome} (${totalItems} éléments)`);
        } catch (error) {
            // nextRunAt a déjà avancé (réservation plus haut), donc cette
            // occurrence-ci est perdue — volontairement, pour ne pas boucler
            // sur un rapport qui échoue. Le contenu ne l'est pas : lastSentAt
            // n'ayant pas bougé, le prochain envoi couvrira la période manquée.
            console.error(`[activityReports] Échec de génération pour ${report.id}:`, error);
        }
    }
}

/**
 * Rattrape les rapports actifs dont `nextRunAt` est nul — créés avant que le
 * poller ne tourne, ou laissés sans échéance par une modification.
 */
async function backfillMissingSchedules(): Promise<void> {
    const orphans = await prisma.activityReport.findMany({
        where: { enabled: true, nextRunAt: null },
        take: BATCH_SIZE,
    });

    for (const report of orphans) {
        const next = computeNextRunAt(scheduleOf(report), new Date());

        // Pas de prochaine échéance = le rapport a passé sa date de fin. On le
        // désactive, sinon il ressort de cette requête à chaque minute sans
        // qu'aucun passage ne puisse jamais lui donner un nextRunAt.
        await prisma.activityReport.update({
            where: { id: report.id },
            data: next ? { nextRunAt: next } : { enabled: false },
        });
    }
}

cron.schedule('* * * * *', () => {
    backfillMissingSchedules()
        .then(() => tick())
        .catch(error => console.error('[activityReports] tick error', error));
});

console.log("[activityReports] Poller de rapports d'activité démarré (toutes les minutes).");
