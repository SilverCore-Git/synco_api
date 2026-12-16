import { createHash } from 'crypto';
import type { UsageInfo } from './types.js';

/**
 * Compte d'un fournisseur IA relié par l'org (paramètres Synco AI), comme pour la recherche web (`web/webSearchAccount.ts`).
 * Ce que l'on peut savoir avec une clé d'INFÉRENCE (documentations relues le 2026-12-14) :
 *
 * | Fournisseur | Solde / coûts | Limites renvoyées à chaque réponse |
 * |---|---|---|
 * | OpenAI | clé d'administration seulement (non stockée) | `x-ratelimit-{limit,remaining,reset}-{requests,tokens}` (par minute) |
 * | Anthropic | clé d'administration seulement (non stockée) | `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-{limit,remaining,reset}` |
 * | Mistral | aucune API | `x-ratelimit-{limit,remaining}-{req,tokens}-{minute,…}` |
 * | Gemini | aucune API | aucun en-tête |
 *
 * D'où deux sources :
 *  1. la CONSOMMATION mesurée par Synco : chaque appel fait avec la clé de l'org (jamais une clé personnelle de membre)
 *     ajoute ses jetons au compteur du mois (`AiProviderUsage`) ;
 *  2. les LIMITES relevées sur la dernière réponse du fournisseur, en mémoire, rattachées à l'empreinte de la clé (une
 *     nouvelle clé efface l'ancienne mesure). Jamais la clé elle-même.
 */

export const ACCOUNT_PROVIDERS = ['openai', 'mistral', 'gemini', 'anthropic'] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];
export const isAccountProvider = (v: unknown): v is AccountProvider =>
    typeof v === 'string' && (ACCOUNT_PROVIDERS as readonly string[]).includes(v);

export interface RateLimit {
    /** Ce qui est compté. */
    unit: 'requests' | 'tokens' | 'input_tokens' | 'output_tokens';
    /** Fenêtre, quand le fournisseur la donne ou la documente. */
    window: 'minute' | 'day' | 'month' | null;
    limit: number;
    remaining: number;
    /** Remise à zéro (ISO), quand le fournisseur la donne. */
    resetsAt?: string;
}

export interface RateLimitSnapshot {
    limits: RateLimit[];
    observedAt: string;
}

const MAX_LIMITS = 8;

const nonNeg = (v: string | null): number | null => {
    if (v === null || v.trim() === '') return null;
    const n = Number(v.trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
};

/** Durée d'OpenAI (« 1s », « 6m0s », « 20ms », « 1h2m3.5s ») ou nombre de secondes → millisecondes. */
export function parseDuration(v: string | null): number | null {
    if (!v) return null;
    const s = v.trim();
    if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
    const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
    let total = 0;
    let matched = '';
    for (let m = re.exec(s); m; m = re.exec(s)) {
        matched += m[0];
        const n = Number(m[1]);
        total += m[2] === 'ms' ? n : m[2] === 's' ? n * 1000 : m[2] === 'm' ? n * 60_000 : n * 3_600_000;
    }
    return matched === s && matched !== '' ? total : null;
}

const UNIT_OF: Record<string, RateLimit['unit']> = {
    requests: 'requests', req: 'requests', tokens: 'tokens', 'input-tokens': 'input_tokens', 'output-tokens': 'output_tokens',
};
const WINDOW_OF: Record<string, RateLimit['window']> = { minute: 'minute', min: 'minute', day: 'day', month: 'month' };

/** Limites lues dans les en-têtes d'une réponse ; `null` si le fournisseur n'en donne pas. */
export function parseRateLimits(provider: AccountProvider, headers: Headers, now: Date): RateLimitSnapshot | null {
    const limits: RateLimit[] = [];
    const at = (ms: number | null) => (ms === null ? undefined : new Date(now.getTime() + ms).toISOString());
    if (provider === 'anthropic') {
        for (const key of ['requests', 'tokens', 'input-tokens', 'output-tokens']) {
            const limit = nonNeg(headers.get(`anthropic-ratelimit-${key}-limit`));
            const remaining = nonNeg(headers.get(`anthropic-ratelimit-${key}-remaining`));
            if (limit === null || remaining === null) continue;
            const reset = headers.get(`anthropic-ratelimit-${key}-reset`);
            const resetMs = reset ? Date.parse(reset) : NaN;
            limits.push({ unit: UNIT_OF[key]!, window: 'minute', limit, remaining, ...(Number.isFinite(resetMs) && { resetsAt: new Date(resetMs).toISOString() }) });
        }
    } else if (provider === 'openai' || provider === 'mistral') {
        // OpenAI : `x-ratelimit-limit-requests` (fenêtre d'une minute, documentée). Mistral : `x-ratelimit-limit-req-minute`.
        const seen = new Set<string>();
        headers.forEach((_v, name) => {
            const m = /^x-ratelimit-limit-(.+)$/.exec(name.toLowerCase());
            if (m) seen.add(m[1]!);
        });
        for (const suffix of [...seen].sort()) {
            const parts = /^(requests|req|tokens|input-tokens|output-tokens)(?:-(minute|min|day|month))?$/.exec(suffix);
            if (!parts) continue;
            const limit = nonNeg(headers.get(`x-ratelimit-limit-${suffix}`));
            const remaining = nonNeg(headers.get(`x-ratelimit-remaining-${suffix}`));
            // Limite 0 (Mistral) : modèle hors de l'offre, pas une limite à afficher.
            if (limit === null || remaining === null || limit === 0) continue;
            const window = parts[2] ? WINDOW_OF[parts[2]]! : provider === 'openai' ? 'minute' : null;
            const resetsAt = at(parseDuration(headers.get(`x-ratelimit-reset-${suffix}`)));
            limits.push({ unit: UNIT_OF[parts[1]!]!, window, limit, remaining: Math.min(remaining, limit), ...(resetsAt && { resetsAt }) });
        }
    }
    return limits.length ? { limits: limits.slice(0, MAX_LIMITS), observedAt: now.toISOString() } : null;
}

const fingerprint = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 16);

const observations = new Map<string, { fp: string; snapshot: RateLimitSnapshot }>();
const obsKey = (orgId: string, provider: AccountProvider) => `${orgId}:${provider}`;

/** À brancher sur chaque réponse d'un fournisseur appelé avec la clé de l'org. Jamais bloquant. */
export function observeProviderResponse(orgId: string, provider: AccountProvider, apiKey: string, headers: Headers, now: Date = new Date()): void {
    try {
        const snapshot = parseRateLimits(provider, headers, now);
        if (!snapshot) return;
        if (observations.size > 20_000) observations.clear();
        observations.set(obsKey(orgId, provider), { fp: fingerprint(apiKey), snapshot });
    } catch {
        /* lecture des limites : jamais bloquante */
    }
}

/** Dernière mesure, seulement si elle a été faite avec la clé actuelle. */
export function lastRateLimits(orgId: string, provider: AccountProvider, apiKey: string): RateLimitSnapshot | null {
    const o = observations.get(obsKey(orgId, provider));
    return o && o.fp === fingerprint(apiKey) ? o.snapshot : null;
}

/** Tests seulement. */
export function resetProviderObservations(): void {
    observations.clear();
}

/** Mois civil UTC « AAAA-MM », décalé de `offset` mois. */
export function monthOf(now: Date, offset = 0): string {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Sous-ensemble de Prisma utilisé ici (vrai client ou base en mémoire des tests). */
export interface UsageDb {
    aiProviderUsage: {
        upsert(args: any): Promise<unknown>;
        findMany(args: any): Promise<Array<{ month: string; requests: number; inputTokens: bigint | number; outputTokens: bigint | number; reasoningTokens: bigint | number }>>;
    };
}

const tokens = (n: number | undefined): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/**
 * Ajoute un appel (et ses jetons, s'ils sont connus) au compteur du mois. Jamais bloquant : une erreur est journalisée
 * sans détail et l'appel au fournisseur continue.
 */
export async function recordProviderUsage(db: UsageDb, orgId: string, provider: AccountProvider, usage: Partial<UsageInfo> | null, now: Date = new Date()): Promise<void> {
    const input = tokens(usage?.promptTokens);
    const output = tokens(usage?.completionTokens);
    const reasoning = tokens(usage?.reasoningTokens);
    const month = monthOf(now);
    try {
        await db.aiProviderUsage.upsert({
            where: { organizationId_provider_month: { organizationId: orgId, provider, month } },
            create: { organizationId: orgId, provider, month, requests: 1, inputTokens: input, outputTokens: output, reasoningTokens: reasoning },
            update: { requests: { increment: 1 }, inputTokens: { increment: input }, outputTokens: { increment: output }, reasoningTokens: { increment: reasoning } },
        });
    } catch {
        console.warn('[ai] consommation du fournisseur non enregistrée');
    }
}

export interface MonthUsage {
    month: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
}

export interface ProviderAccountStatus {
    provider: AccountProvider;
    /** Mois en cours, puis mois précédent (zéros si rien). */
    usage: MonthUsage[];
    /** Dernières limites relevées avec la clé actuelle ; `null` si aucune réponse depuis le démarrage, ou Gemini. */
    rateLimits: RateLimitSnapshot | null;
    /** Le fournisseur ne renvoie aucune limite (Gemini). */
    rateLimitsUnsupported: boolean;
}

export async function providerAccountStatus(db: UsageDb, orgId: string, provider: AccountProvider, apiKey: string | null, now: Date = new Date()): Promise<ProviderAccountStatus> {
    const months = [monthOf(now), monthOf(now, -1)];
    const rows = await db.aiProviderUsage.findMany({
        where: { organizationId: orgId, provider, month: { in: months } },
        select: { month: true, requests: true, inputTokens: true, outputTokens: true, reasoningTokens: true },
    });
    const usage = months.map((month) => {
        const r = rows.find((x) => x.month === month);
        return {
            month,
            requests: r?.requests ?? 0,
            inputTokens: Number(r?.inputTokens ?? 0),
            outputTokens: Number(r?.outputTokens ?? 0),
            reasoningTokens: Number(r?.reasoningTokens ?? 0),
        };
    });
    return {
        provider,
        usage,
        rateLimits: apiKey && provider !== 'gemini' ? lastRateLimits(orgId, provider, apiKey) : null,
        rateLimitsUnsupported: provider === 'gemini',
    };
}
