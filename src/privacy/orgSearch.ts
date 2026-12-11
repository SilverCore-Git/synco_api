import type { Db } from '@/services/aiRuntime/conversationDeps.js';

/**
 * Liste d'orgs cherchable pour l'admin (R3, C2 §6) : `GET orgs?search=&cursor=`.
 * `Organization.name` est chiffré de façon non déterministe : le filtre se fait EN MÉMOIRE, par pages
 * de 500 triées par identifiant, jamais en chargeant tout. Chaque appel lit au plus `MAX_PAGES` pages
 * et rend au plus `RESULT_LIMIT` résultats, avec un curseur pour la suite. Résultat gardé 5 minutes.
 */

export const ORG_SCAN_PAGE = 500;
export const MAX_PAGES = 4;
export const RESULT_LIMIT = 20;
export const ORG_CACHE_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 200;

export interface OrgSearchResult {
    items: Array<{ id: string; name: string }>;
    nextCursor: string | null;
}

const normalize = (value: string): string => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

const cache = new Map<string, { at: number; value: OrgSearchResult }>();

export function clearOrgSearchCache(): void {
    cache.clear();
}

export async function searchOrgs(db: Pick<Db, 'organization'>, search: string, cursor: string | undefined, now: Date): Promise<OrgSearchResult> {
    const needle = normalize(search.slice(0, 100));
    const key = `${needle}|${cursor ?? ''}`;
    const hit = cache.get(key);
    if (hit && now.getTime() - hit.at < ORG_CACHE_MS) return hit.value;

    const items: Array<{ id: string; name: string }> = [];
    let after = cursor;
    let nextCursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
        const rows = await db.organization.findMany({
            orderBy: { id: 'asc' },
            take: ORG_SCAN_PAGE,
            select: { id: true, name: true },
            ...(after ? { where: { id: { gt: after } } } : {}),
        });
        let stoppedAt: string | null = null;
        for (const row of rows) {
            if (needle === '' || normalize(row.name).includes(needle)) items.push({ id: row.id, name: row.name });
            if (items.length >= RESULT_LIMIT) {
                stoppedAt = row.id;
                break;
            }
        }
        if (stoppedAt !== null) {
            nextCursor = stoppedAt;
            break;
        }
        if (rows.length < ORG_SCAN_PAGE) break;
        after = rows[rows.length - 1]!.id;
        if (page === MAX_PAGES - 1) nextCursor = after;
    }
    const value = { items, nextCursor };
    if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
    cache.set(key, { at: now.getTime(), value });
    return value;
}
