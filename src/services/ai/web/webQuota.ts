/**
 * Quotas de la recherche web par l'API, en mémoire (comme les quotas par heure du proxy du runtime, 09 §4.2) :
 * par membre et par organisation, sur une heure glissante par paliers. Les quotas par tour et par conversation
 * restent ceux de l'appareil (10 recherches et 20 lectures par tour, 50 et 100 par conversation).
 *
 * Variables : `WEB_SEARCH_PER_USER_HOUR` (défaut 60), `WEB_FETCH_PER_USER_HOUR` (200),
 * `WEB_SEARCH_PER_ORG_HOUR` (600), `WEB_FETCH_PER_ORG_HOUR` (2 000).
 */

export type WebKind = 'search' | 'fetch';

export interface WebQuotaLimits {
    searchPerUser: number;
    fetchPerUser: number;
    searchPerOrg: number;
    fetchPerOrg: number;
}

const intOr = (v: string | undefined, d: number): number => {
    const n = Number.parseInt(v ?? '', 10);
    return Number.isSafeInteger(n) && n >= 0 ? n : d;
};

export function readQuotaLimits(env: Record<string, string | undefined> = process.env): WebQuotaLimits {
    return {
        searchPerUser: intOr(env.WEB_SEARCH_PER_USER_HOUR, 60),
        fetchPerUser: intOr(env.WEB_FETCH_PER_USER_HOUR, 200),
        searchPerOrg: intOr(env.WEB_SEARCH_PER_ORG_HOUR, 600),
        fetchPerOrg: intOr(env.WEB_FETCH_PER_ORG_HOUR, 2000),
    };
}

const HOUR_MS = 3_600_000;

interface Window {
    start: number;
    count: number;
}

export class WebQuota {
    private readonly windows = new Map<string, Window>();

    constructor(private readonly limits: WebQuotaLimits = readQuotaLimits(), private readonly now: () => number = Date.now) {}

    /** Admet et compte la requête, ou rend `false` sans rien compter. */
    admit(kind: WebKind, orgId: string, userId: string): boolean {
        const t = this.now();
        const userKey = `${kind}:u:${orgId}:${userId}`;
        const orgKey = `${kind}:o:${orgId}`;
        const u = this.window(userKey, t);
        const o = this.window(orgKey, t);
        const userMax = kind === 'search' ? this.limits.searchPerUser : this.limits.fetchPerUser;
        const orgMax = kind === 'search' ? this.limits.searchPerOrg : this.limits.fetchPerOrg;
        if (u.count >= userMax || o.count >= orgMax) return false;
        u.count += 1;
        o.count += 1;
        return true;
    }

    /** Compteurs de l'org sur l'heure en cours, sans rien compter (affichage dans les paramètres). */
    orgUsage(orgId: string): { search: number; fetch: number; resetsAt: number | null; limits: WebQuotaLimits } {
        const t = this.now();
        const read = (kind: WebKind) => {
            const w = this.windows.get(`${kind}:o:${orgId}`);
            return w && t - w.start < HOUR_MS ? w : null;
        };
        const s = read('search');
        const f = read('fetch');
        const starts = [s?.start, f?.start].filter((v): v is number => v !== undefined);
        return {
            search: s?.count ?? 0,
            fetch: f?.count ?? 0,
            resetsAt: starts.length ? Math.min(...starts) + HOUR_MS : null,
            limits: this.limits,
        };
    }

    private window(key: string, t: number): Window {
        let w = this.windows.get(key);
        if (!w || t - w.start >= HOUR_MS) {
            w = { start: t, count: 0 };
            this.windows.set(key, w);
        }
        if (this.windows.size > 50_000) this.sweep(t);
        return w;
    }

    private sweep(t: number): void {
        for (const [k, w] of this.windows) if (t - w.start >= HOUR_MS) this.windows.delete(k);
    }
}

export const webQuota = new WebQuota();
