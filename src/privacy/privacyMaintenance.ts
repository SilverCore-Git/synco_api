import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { SUPER_ADMIN_ID } from '@/config/admin.config.js';
import { resumePendingExports, type ExportDeps } from './exportService.js';
import { SIZE_JOB_ID, SIZE_JOB_INTERVAL_MS, allAlerts } from './overview.js';
import { buildPrivacyDigestEmail } from './privacyEmails.js';
import type { PrivacyMessenger } from './privacyMessenger.js';
import { acquireLease, errorCodeOf, type PurgeTask } from './purgeEngine.js';
import { runSizeSnapshot, type SizeSource } from './sizeSnapshots.js';

/**
 * Entretien quotidien du tableau de bord RGPD (R3, C2 §5) :
 * 1. mesure de la taille des données (`PrivacySizeSnapshot`, une fois par nuit) ;
 * 2. mémorise l'arriéré de chaque purge (alerte « l'arriéré augmente sur 24 h ») ;
 * 3. envoie au super-admin AU PLUS UN e-mail récapitulatif par jour (`buildEmail()`), s'il y a des alertes.
 *
 * Le bail de `PrivacyJobRun('privacy.sizeSnapshot')` garantit un seul passage par jour, même avec
 * plusieurs instances de l'API. La trace ne garde que des codes machine.
 */

export interface MaintenanceDeps {
    svc: ServiceCtx;
    tasks: readonly PurgeTask[];
    source: SizeSource;
    messenger: PrivacyMessenger;
    holder: string;
    rand?: () => number;
}

export type MaintenanceOutcome = 'ran' | 'not_due' | 'busy' | 'failed';

const DUE_MARGIN_MS = 60 * 60_000;

export async function runDailyMaintenance(deps: MaintenanceDeps): Promise<MaintenanceOutcome> {
    const { svc } = deps;
    const { db, now } = svc;
    const last = await db.privacyJobRun.findUnique({ where: { jobId: SIZE_JOB_ID }, select: { lastSuccessAt: true } });
    if (last?.lastSuccessAt && now.getTime() - last.lastSuccessAt.getTime() < SIZE_JOB_INTERVAL_MS - DUE_MARGIN_MS) return 'not_due';
    if (!(await acquireLease(db, SIZE_JOB_ID, deps.holder, now, 30 * 60_000))) return 'busy';
    try {
        const report = await runSizeSnapshot(db, deps.source, now, deps.rand);
        // Arriéré d'hier soir : sert à l'alerte « augmente » de demain.
        const runs = await db.privacyJobRun.findMany({ select: { jobId: true, backlog: true }, take: 200 });
        for (const run of runs) await db.privacyJobRun.updateMany({ where: { jobId: run.jobId }, data: { backlogDayAgo: run.backlog } });
        const alerts = await allAlerts(db, deps.tasks, now);
        if (alerts.length > 0) {
            const admin = await db.user.findUnique({ where: { id: SUPER_ADMIN_ID }, select: { email: true } });
            if (admin?.email) await deps.messenger.email(admin.email, buildPrivacyDigestEmail({ alerts }));
        }
        await db.privacyJobRun.updateMany({
            where: { jobId: SIZE_JOB_ID, leaseHolder: deps.holder },
            data: {
                leaseUntil: null, leaseHolder: null, lastSuccessAt: now, lastDeleted: report.measured,
                lastErrorCode: report.failed.length > 0 ? 'partial_measure' : null, consecutiveFailures: 0, backlog: 0,
            },
        });
        return 'ran';
    } catch (error) {
        await db.privacyJobRun.updateMany({
            where: { jobId: SIZE_JOB_ID, leaseHolder: deps.holder },
            data: { leaseUntil: null, leaseHolder: null, lastErrorCode: errorCodeOf(error), consecutiveFailures: { increment: 1 } },
        });
        return 'failed';
    }
}

/** Démarre l'entretien au lancement de l'API : vérifie toutes les 30 minutes si le passage quotidien est dû. */
export function startPrivacyMaintenance(timing: { firstDelayMs: number; tickMs: number } = { firstDelayMs: 5 * 60_000, tickMs: 30 * 60_000 }): NodeJS.Timeout {
    let running = false;
    const tick = (): void => {
        if (running) return;
        running = true;
        (async () => {
            const [{ randomUUID }, wiring, { plainClient }, sizes] = await Promise.all([
                import('node:crypto'),
                import('./privacyWiring.js'),
                import('./plainPrisma.js'),
                import('./sizeSnapshots.js'),
            ]);
            const routeDeps = wiring.defaultPrivacyRouteDeps();
            const exportDeps: ExportDeps = await routeDeps.exports();
            await resumePendingExports(exportDeps);
            await runDailyMaintenance({
                svc: await routeDeps.svc(),
                tasks: await routeDeps.tasks(),
                source: sizes.plainSource(plainClient()),
                messenger: exportDeps.messenger,
                holder: randomUUID(),
            });
        })()
            .catch((error: unknown) => console.error('[privacyMaintenance] échec :', errorCodeOf(error)))
            .finally(() => { running = false; });
    };
    setTimeout(tick, timing.firstDelayMs).unref?.();
    const timer = setInterval(tick, timing.tickMs);
    timer.unref?.();
    return timer;
}
