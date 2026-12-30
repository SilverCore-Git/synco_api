import { prisma } from '@/lib/prisma.js';
import { migrationSchedule } from '@/utils/e2eeMigration.js';
import { rotationEnabled, type RotationRequirement } from './keyRotationService.js';

/**
 * Renouvellement des clés de salon et d'espace encore scellées en RSA (D14, D11) :
 * - dès que tous les détenteurs d'une copie sont en v5 ;
 * - sinon à l'échéance des 30 jours, sans ceux qui n'ont pas migré (il faut au moins un détenteur v5 pour le faire).
 *
 * L'API ne voit aucune clé : elle ne fait que demander la rotation (raison `pq_upgrade`, qui ne bloque pas les écritures) ;
 * l'appareil d'un membre la réalise. Étalement (organisations de 1 000 membres et plus) : au plus `PQ_UPGRADE_PER_ORG`
 * demandes récentes en attente par organisation, complétées à chaque passage quand des appareils en ont réalisé.
 */
export const PQ_UPGRADE_PER_ORG = 20;
/** Une demande plus ancienne ne compte plus dans le plafond : un salon dont personne ne vient ne bloque pas les autres. */
export const PQ_UPGRADE_RECENT_MS = 24 * 60 * 60 * 1000;
const INTERVAL_MS = 10 * 60 * 1000;
const ORG_BATCH = 200;

async function orgCandidates(orgId: string, deadlinePassed: boolean, room: number): Promise<RotationRequirement[]> {
    const late = (await prisma.orgMember.findMany({ where: { organizationId: orgId, user: { e2eeV5At: null } }, select: { userId: true } })).map((m) => m.userId);
    // Avant l'échéance : aucun détenteur en retard. Après : au moins un détenteur à jour.
    const holders = deadlinePassed ? { some: { userId: { notIn: late } } } : { none: { userId: { in: late } } };
    const asked = await prisma.e2eeKeyRotation.findMany({ where: { orgId, completedAt: null }, select: { kind: true, ref: true } });
    const pendingOf = (kind: string) => asked.filter((r) => r.kind === kind).map((r) => r.ref);

    // Espaces d'abord : leur clé ouvre les fichiers et la recherche de tous leurs salons.
    const groups = await prisma.workspaceKey.groupBy({
        by: ['workspaceId', 'version', 'pq'],
        where: { workspace: { orgId, workspaceKeys: holders }, workspaceId: { notIn: pendingOf('space') } },
    });
    // Seule la version courante compte : d'anciennes versions en RSA peuvent subsister (rotation d'avant les maillons).
    const top = new Map<string, number>();
    for (const g of groups) top.set(g.workspaceId, Math.max(top.get(g.workspaceId) ?? 0, g.version));
    const out: RotationRequirement[] = groups
        .filter((g) => !g.pq && g.version === top.get(g.workspaceId))
        .slice(0, room)
        .map((g) => ({ kind: 'space', ref: g.workspaceId, orgId, fromVersion: g.version, reason: 'pq_upgrade' }));

    if (out.length < room) {
        const threads = await prisma.thread.findMany({
            where: {
                id: { notIn: pendingOf('thread') },
                AND: [{ OR: [{ organizationId: orgId }, { workspace: { orgId } }] }, { e2eeKeys: { some: { pq: false } } }, { e2eeKeys: holders }],
            },
            select: { id: true, keyVersion: true }, orderBy: { id: 'asc' }, take: room - out.length,
        });
        out.push(...threads.map((t) => ({ kind: 'thread' as const, ref: t.id, orgId, fromVersion: t.keyVersion, reason: 'pq_upgrade' as const })));
    }
    return out;
}

/** Un passage sur toutes les organisations ; rend le nombre de rotations demandées. Rejouable sans effet double. */
export async function planPqUpgrades(now = Date.now()): Promise<number> {
    const schedule = migrationSchedule(now);
    if (!rotationEnabled() || !schedule.open) return 0;
    let asked = 0;
    let after: string | undefined;
    for (;;) {
        const orgs = await prisma.organization.findMany({
            where: after ? { id: { gt: after } } : {}, orderBy: { id: 'asc' }, take: ORG_BATCH, select: { id: true },
        });
        for (const { id: orgId } of orgs) {
            const recent = await prisma.e2eeKeyRotation.count({
                where: { orgId, reason: 'pq_upgrade', completedAt: null, requiredAt: { gt: new Date(now - PQ_UPGRADE_RECENT_MS) } },
            });
            if (recent >= PQ_UPGRADE_PER_ORG) continue;
            const data = await orgCandidates(orgId, schedule.deadlinePassed, PQ_UPGRADE_PER_ORG - recent);
            if (data.length) asked += (await prisma.e2eeKeyRotation.createMany({ data, skipDuplicates: true })).count;
        }
        if (orgs.length < ORG_BATCH) return asked;
        after = orgs[orgs.length - 1]!.id;
    }
}

export function startPqUpgradePlanner(): NodeJS.Timeout {
    let running = false;
    const tick = () => {
        if (running) return;
        running = true;
        planPqUpgrades()
            .catch((e: unknown) => console.error('[E2EE v5] planification des rotations :', (e as Error)?.message))
            .finally(() => { running = false; });
    };
    const timer = setInterval(tick, INTERVAL_MS);
    timer.unref?.();
    return timer;
}
