import { prisma } from '@/lib/prisma.js';
import { getFileStats, getTaskStats, listStatsScopes, type StatsScope } from './spaceStats/index.js';
import { getAgendaStats, getAiStats, getMessageStats, getOverviewStats, getWhiteboardStats } from './spaceStats/moduleStatsService.js';
import type { StatsQuery } from './spaceStats/period.js';
import { isWhiteboardModuleOn } from '../middleware/whiteboardModule.js';
import { ensureSpaceInOrg } from './spacesService.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

/** Pages de Paramètres › Statistiques lisibles par l'outil `get_stats`, plus `scopes` (portées accessibles). */
export const STATS_KINDS = ['scopes', 'overview', 'tasks', 'files', 'messages', 'agenda', 'ai', 'whiteboards'] as const;
export type StatsKind = (typeof STATS_KINDS)[number];

/** Statistiques qui n'existent qu'à l'échelle de l'organisation (même règle que `orgOnly` du service). */
export const ORG_ONLY_KINDS: readonly StatsKind[] = ['ai', 'whiteboards'];

export interface GetStatsInput {
    /** Absent : organisation, ou l'espace si `spaceId` est donné. */
    scope?: 'org' | 'space';
    spaceId?: string;
    kind: StatsKind;
    from?: string;
    to?: string;
    /** Fuseau IANA des tranches (Europe/Paris par défaut). */
    timezone?: string;
    /** Filtre par membre : soi seulement, sauf avec le détail par membre (droits vérifiés par le service). */
    memberIds?: string[];
}

function activeModules(raw: unknown): Record<string, unknown> {
    if (typeof raw === 'string') {
        try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
    }
    return (raw as Record<string, unknown> | null) ?? {};
}

/** Mêmes gardes que les middlewares de routes/stats.ts (checkTodoEnabled, checkFilesEnabled, checkAgendaEnabled, checkAiEnabled, checkWhiteboardEnabled). */
async function moduleEnabled(orgId: string, kind: StatsKind): Promise<ServiceResult<null>> {
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { features: true, activeModules: true } });
    if (!org) return fail(404, 'Organisation non trouvée.');
    const features = (org.features as string[] | null) ?? [];
    const modules = activeModules(org.activeModules);
    switch (kind) {
        case 'tasks':
            if (!features.includes('todo')) return fail(403, 'Le module Tâches a été désactivé par l\'administrateur pour cette organisation.');
            if (!modules.todo) return fail(403, 'Le module Tâches n\'est pas activé pour cette organisation.');
            break;
        case 'files':
            if (!features.includes('files')) return fail(403, 'Le module Fichiers a été désactivé par l\'administrateur pour cette organisation.');
            if (modules.files === false) return fail(403, 'Le module Fichiers n\'est pas activé pour cette organisation.');
            break;
        case 'agenda':
            if (!features.includes('agenda')) return fail(403, 'Le module Agenda a été désactivé par l\'administrateur pour cette organisation.');
            if (!modules.agenda) return fail(403, 'Le module Agenda n\'est pas activé pour cette organisation.');
            break;
        case 'ai':
            if (!features.includes('ai') || modules.ai !== true) return fail(403, 'Le module Synco AI n’est pas activé pour cette organisation.');
            break;
        case 'whiteboards':
            if (!isWhiteboardModuleOn(org)) return fail(403, 'Le module Tableau blanc n\'est pas activé pour cette organisation.');
            break;
        default:
            break;
    }
    return ok(null);
}

type Getter = (userId: string, orgId: string, scope: StatsScope, query: StatsQuery) => Promise<ServiceResult<unknown>>;
const GETTERS: Record<Exclude<StatsKind, 'scopes'>, Getter> = {
    overview: getOverviewStats,
    tasks: getTaskStats,
    files: getFileStats,
    messages: getMessageStats,
    agenda: getAgendaStats,
    ai: getAiStats,
    whiteboards: getWhiteboardStats,
};

/**
 * Statistiques de Paramètres › Statistiques pour l'outil `get_stats`. Droits identiques à la page (dans les
 * services) : ORG_STATS pour l'organisation, SPACE_STATS pour un espace, détail des autres membres réservé à qui
 * le voit sur la page. `scopes` dit ce que l'utilisateur peut consulter, sans rien charger d'autre.
 */
export async function getStats(userId: string, orgId: string, input: GetStatsInput): Promise<ServiceResult<unknown>> {
    if (input.kind === 'scopes') return listStatsScopes(userId, orgId);

    const scopeKind = input.scope ?? (input.spaceId ? 'space' : 'org');
    if (scopeKind === 'space') {
        if (!input.spaceId) return fail(400, 'spaceId est requis pour la portée « space ».');
        if (ORG_ONLY_KINDS.includes(input.kind)) return fail(400, 'Ces statistiques ne se lisent qu’à l’échelle de l’organisation.');
        const inOrg = await ensureSpaceInOrg(orgId, input.spaceId);
        if (!inOrg.ok) return inOrg;
    }
    const gate = await moduleEnabled(orgId, input.kind);
    if (!gate.ok) return gate;

    const scope: StatsScope = scopeKind === 'space' && input.spaceId ? { kind: 'space', spaceId: input.spaceId } : { kind: 'org' };
    const query: StatsQuery = {
        from: input.from,
        to: input.to,
        tz: input.timezone,
        members: input.memberIds?.length ? input.memberIds.join(',') : undefined,
    };
    const result = await GETTERS[input.kind](userId, orgId, scope, query);
    return result.ok ? ok({ kind: input.kind, ...(result.data as Record<string, unknown>) }) : result;
}
