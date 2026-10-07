import { LRUCache } from 'lru-cache';
import { prisma } from '@/lib/prisma.js';

/**
 * État de bannissement d'une organisation, tel que consommé par
 * orgBanMiddleware.ts, resolvePermissionsFull (utils/resolvePermission.ts) et
 * le serveur socket.io (websocket/ws.ts). Même principe que banService.ts,
 * décliné sur l'organisation plutôt que sur le compte.
 */
export type OrgBanState = {
    banned: boolean;
    bannedAt: Date | null;
    reason: string | null;
};

const NOT_BANNED: OrgBanState = { banned: false, bannedAt: null, reason: null };

// Même raisonnement que banCache (banService.ts) : lu sur chaque requête
// org-scopée, donc mis en cache court ; l'invalidation explicite après
// écriture (invalidateOrgBanState) garantit l'effet immédiat, le TTL n'est
// qu'un filet pour une écriture faite hors de ces routes.
const CACHE_TTL_MS = 15_000;

const orgBanCache = new LRUCache<string, OrgBanState>({
    max: 10_000,
    ttl: CACHE_TTL_MS,
});

/**
 * Renvoie l'état de bannissement d'une organisation.
 *
 * Une organisation inexistante est traitée comme non bannie : ce n'est pas à
 * ce contrôle de décider quoi faire d'une ressource absente, les appelants
 * ont déjà leurs propres 404.
 */
export const getOrgBanState = async (orgId: string): Promise<OrgBanState> => {
    const cached = orgBanCache.get(orgId);
    if (cached) return cached;

    const org = await prisma.organization.findUnique({
        where: { id: orgId },
        select: { bannedAt: true, bannedReason: true },
    });

    const state: OrgBanState = org?.bannedAt
        ? { banned: true, bannedAt: org.bannedAt, reason: org.bannedReason ?? null }
        : NOT_BANNED;

    orgBanCache.set(orgId, state);
    return state;
};

/** À appeler après toute écriture des champs de bannissement d'une organisation. */
export const invalidateOrgBanState = (orgId: string): void => {
    orgBanCache.delete(orgId);
};
