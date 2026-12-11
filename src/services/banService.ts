import { LRUCache } from 'lru-cache';
import { prisma } from '@/lib/prisma.js';

/**
 * État de bannissement d'un compte, tel que consommé par le middleware HTTP
 * (banMiddleware.ts) et par le serveur socket.io (websocket/ws.ts).
 */
export type BanState = {
    banned: boolean;
    // Compte supprimé par son titulaire (accountDeletion.ts).
    deleted?: boolean;
    bannedAt: Date | null;
    reason: string | null;
};

const NOT_BANNED: BanState = { banned: false, bannedAt: null, reason: null };

// Le contrôle de bannissement est fait sur CHAQUE requête authentifiée (c'est
// tout l'intérêt : aucune route ne doit pouvoir être contournée). Une lecture
// en base par requête sur les chemins chauds (messages, présence, CDN) serait
// un coût inutile, d'où ce cache court.
//
// Le TTL n'est PAS la garantie de fraîcheur : bannir/débannir invalide
// explicitement l'entrée via invalidateBanState() (même processus que l'API —
// cf. `import './websocket/ws.js'` dans index.ts), donc l'effet est immédiat.
// Le TTL ne sert que de filet en cas d'écriture faite hors de ces routes
// (script, accès direct à la base).
const CACHE_TTL_MS = 15_000;

const banCache = new LRUCache<string, BanState>({
    max: 10_000,
    ttl: CACHE_TTL_MS,
});

/**
 * Renvoie l'état de bannissement d'un utilisateur.
 *
 * Un utilisateur inexistant en base est traité comme non banni : ce n'est pas
 * à ce contrôle de décider quoi faire d'un compte absent (les routes ont déjà
 * leurs propres 404, et l'API crée l'utilisateur local à la volée pour un
 * compte Keycloak tout juste créé).
 */
export const getBanState = async (userId: string): Promise<BanState> => {
    const cached = banCache.get(userId);
    if (cached) return cached;

    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { bannedAt: true, bannedReason: true, deletedAt: true },
    });

    const state: BanState = user?.deletedAt
        ? { banned: false, deleted: true, bannedAt: null, reason: null }
        : user?.bannedAt
        ? { banned: true, bannedAt: user.bannedAt, reason: user.bannedReason ?? null }
        : NOT_BANNED;

    banCache.set(userId, state);
    return state;
};

/** À appeler après toute écriture des champs de bannissement d'un compte. */
export const invalidateBanState = (userId: string): void => {
    banCache.delete(userId);
};
