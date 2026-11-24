import { prisma } from '@/lib/prisma.js';
import { getFileStats, getTaskStats } from './spaceStats/index.js';
import { ensureSpaceInOrg } from './spacesService.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

export interface GetStatsInput {
    scope: 'org' | 'space';
    spaceId?: string;
    kind: 'tasks' | 'files';
    from?: string;
    to?: string;
}

/** Même garde que les middlewares `checkTodoEnabled` / `checkFilesEnabled` de routes/stats.ts. */
async function moduleEnabled(orgId: string, kind: 'tasks' | 'files'): Promise<ServiceResult<null>> {
    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) return fail(404, 'Organisation non trouvée.');
    const features = (org.features as string[]) || [];
    const modules: Record<string, unknown> = typeof org.activeModules === 'string'
        ? (() => { try { return JSON.parse(org.activeModules as string) as Record<string, unknown>; } catch { return {}; } })()
        : ((org.activeModules as Record<string, unknown> | null) ?? {});
    if (kind === 'tasks') {
        if (!features.includes('todo')) return fail(403, 'Le module Tâches a été désactivé par l\'administrateur pour cette organisation.');
        if (!modules.todo) return fail(403, 'Le module Tâches n\'est pas activé pour cette organisation.');
    } else {
        if (!features.includes('files')) return fail(403, 'Le module Fichiers a été désactivé par l\'administrateur pour cette organisation.');
        if (modules.files === false) return fail(403, 'Le module Fichiers n\'est pas activé pour cette organisation.');
    }
    return ok(null);
}

/** Statistiques d'activité des tâches ou des fichiers (outil `get_stats`) ; droits : ORG_STATS / SPACE_STATS / STATS_MEMBERS, dans les services. */
export async function getStats(userId: string, orgId: string, input: GetStatsInput): Promise<ServiceResult<unknown>> {
    if (input.scope === 'space') {
        if (!input.spaceId) return fail(400, 'spaceId est requis pour la portée « space ».');
        const inOrg = await ensureSpaceInOrg(orgId, input.spaceId);
        if (!inOrg.ok) return inOrg;
    }
    const gate = await moduleEnabled(orgId, input.kind);
    if (!gate.ok) return gate;

    const scope = input.scope === 'space' && input.spaceId ? { kind: 'space' as const, spaceId: input.spaceId } : { kind: 'org' as const };
    const query = { from: input.from, to: input.to };
    return input.kind === 'tasks'
        ? getTaskStats(userId, orgId, scope, query)
        : getFileStats(userId, orgId, scope, query);
}
