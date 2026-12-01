import { SlidingWindowLimiter } from '@/services/aiRuntime/conversationRateLimit.js';

/**
 * Recherche de membres d'une org côté serveur (PC121, option B). Les champs de profil (nom, e-mail, pseudo) sont
 * chiffrés au repos : aucun filtre en base. On parcourt les membres par lots triés par identifiant, on déchiffre
 * (couche Prisma), on filtre en mémoire (minuscules, sans accents) et on s'arrête à `RESULT_LIMIT` résultats ou
 * `MAX_PAGES` lots (5 000 membres). L'accès est celui de la liste des membres : l'appelant doit être membre.
 */
export const PAGE_SIZE = 500;
export const MAX_PAGES = 10;
export const RESULT_LIMIT = 8;
export const MIN_QUERY = 2;
export const MAX_QUERY = 64;

export interface MemberRow { id: string; userId: string; role: string | null; name: string; email: string; pseudo: string | null; avatarUrl: string | null }
export interface MemberSearchHit { userId: string; name: string; role: string | null; avatarUrl: string | null }

export interface MemberSearchPort {
    isMember(orgId: string, userId: string): Promise<boolean>;
    /** Membres de l'org triés par `id` croissant, ceux d'id strictement supérieur à `afterId`, au plus `take`. */
    page(orgId: string, afterId: string | null, take: number): Promise<MemberRow[]>;
}

export type MemberSearchResult =
    | { ok: true; people: MemberSearchHit[]; truncated: boolean }
    | { ok: false; status: 400 | 403; error: string };

/** 30 recherches / 10 s par utilisateur (frappes débouncées côté app). */
export const memberSearchLimiter = new SlidingWindowLimiter(30, 10_000);

export const normalizeText = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export async function searchOrgMembers(port: MemberSearchPort, userId: string, orgId: string, rawQuery: string): Promise<MemberSearchResult> {
    const q = normalizeText(rawQuery.trim());
    if (q.length < MIN_QUERY || q.length > MAX_QUERY) return { ok: false, status: 400, error: 'invalid_query' };
    if (!(await port.isMember(orgId, userId))) return { ok: false, status: 403, error: 'Unauthorized' };

    const people: MemberSearchHit[] = [];
    let after: string | null = null;
    for (let i = 0; i < MAX_PAGES; i++) {
        const rows = await port.page(orgId, after, PAGE_SIZE);
        for (const m of rows) {
            if ([m.name, m.email, m.pseudo ?? ''].some((f) => normalizeText(f).includes(q))) {
                people.push({ userId: m.userId, name: m.name || m.email, role: m.role, avatarUrl: m.avatarUrl });
                if (people.length >= RESULT_LIMIT) return { ok: true, people, truncated: true };
            }
        }
        if (rows.length < PAGE_SIZE) return { ok: true, people, truncated: false };
        after = rows[rows.length - 1]!.id;
    }
    return { ok: true, people, truncated: true };
}
