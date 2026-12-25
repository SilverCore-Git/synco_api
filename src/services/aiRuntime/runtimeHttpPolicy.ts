import type { Request, RequestHandler } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { RUNTIME_CHANNEL_PREFIX } from './runtimeAuthContract.js';

/**
 * Politiques HTTP transverses du mode runtime, appliquées dans index.ts (exceptions accordées à L02) :
 *
 * 1. Journaux (04 §7) : pour `/api/runtime/v1`, morgan journalise le GABARIT de route
 *    (`/api/runtime/v1/conversations/:id/transcript`), jamais les identifiants du chemin ni la requête.
 * 2. `aiLimiter` (30 / min / utilisateur, pensé pour le chat facturé) : les routes utilisateur du mode
 *    runtime (registre, délégations, synchro P11, bascules, tickets) ont leur PROPRE compteur, plus
 *    large (09 §4 : ajout d'entrées 1 / 5 s, plus dépôts, tickets, bascules), pour ne pas se partager
 *    le quota du chat.
 * 3. Synchronisation des clés (P11) derrière un NAT (PC19, L03d) : exemptée du limiteur global par IP,
 *    limitée par utilisateur authentifié (voir `isAiKeySyncRequest`).
 */

/**
 * Segments fixes des routes du canal (04 §4) ; tout autre segment est remplacé par `:id`. Routes de L15-rt (mode
 * autonome) couvertes par les segments existants : `e2ee/threads/:id/messages` (GET, POST), `e2ee/messages/:id` (GET,
 * PATCH), `e2ee/threads/:id/members` (POST) — jamais l'identifiant d'un salon ou d'un message dans un journal.
 */
const CHANNEL_STATIC_SEGMENTS = new Set([
    'register', 'unpair', 'stream', 'llm-policy', 'metrics', 'tickets', 'llm', 'delegations', 'entries', 'status',
    'users', 'sign-key', 'conversations', 'lease', 'transcript', 'inbox', 'tools', 'execute', 'push', 'e2ee',
    'threads', 'messages', 'search-index', 'workspace', 'members', 'keys', 'cdn', 'uploads', 'key-envelope',
    'authorizations', 'repose', 'envelope-resets', 'plans', 'artifacts', 'agent-result',
    'web-guard', 'names', 'web-provider', 'files', 'download',
]);

/** Insensible à la casse, comme le routage Express (`/API/Runtime/V1/…` atteint le canal). */
export const isRuntimeChannelPath = (path: string): boolean => {
    const lower = path.toLowerCase();
    return lower === RUNTIME_CHANNEL_PREFIX || lower.startsWith(`${RUNTIME_CHANNEL_PREFIX}/`);
};

/** Gabarit journalisable d'un chemin du canal (sans requête ni identifiant). */
export function runtimeChannelLogPath(originalUrl: string): string {
    const path = originalUrl.split('?')[0] ?? '';
    const rest = path.slice(RUNTIME_CHANNEL_PREFIX.length);
    const segments = rest.split('/').map((s, i) => (i === 0 || s === '' || CHANNEL_STATIC_SEGMENTS.has(s.toLowerCase()) ? s.toLowerCase() : ':id'));
    return `${RUNTIME_CHANNEL_PREFIX}${segments.join('/')}`;
}

/** Limite par minute et par utilisateur du compteur « mode runtime » d'aiLimiter. */
export const AI_RUNTIME_USER_LIMIT_PER_MIN = 120;

const RUNTIME_USER_PATH = /^\/(?:runtime(?:\/.*)?|feature-policies(?:\/.*)?|memory(?:\/.*)?|gateway-ticket|sessions\/[^/]+\/(?:key|switch-to-runtime|switch-to-local|inbox|runtime-ticket|plans(?:\/.*)?|artifacts(?:\/.*)?))\/?$/;

/** `path` relatif à `/api/orgs/:orgId/ai` (req.path dans aiLimiter). */
export const isAiRuntimeUserApiPath = (path: string): boolean => RUNTIME_USER_PATH.test(path);

/**
 * Quotas par utilisateur des routes `/api/orgs/:orgId/ai` (aiLimiter), en trois compteurs :
 *  - `model`   : un appel au fournisseur, payé sur le budget de l'org (proxy, chat, retour d'outil) ;
 *  - `tooling` : exécution d'outils et lectures de la boucle de l'agent, sans appel au fournisseur ;
 *  - `runtime` : routes utilisateur du mode runtime (docs/plan/09 §4).
 * Une longue exécution enchaîne un appel au modèle et une exécution d'outil par étape : 30/min communs la
 * figeaient au bout de quelques dizaines d'étapes.
 */
export type AiLimitBucket = 'runtime' | 'model' | 'tooling';
export const AI_LIMIT_PER_MIN: Readonly<Record<AiLimitBucket, number>> = { runtime: AI_RUNTIME_USER_LIMIT_PER_MIN, model: 60, tooling: 240 };
// La transcription cloud (`transcription/transcribe`) est un appel payé au fournisseur de l'org : même compteur.
const MODEL_CALL_PATH = /^\/(?:proxy|chat(?:\/[^/]+\/tool-result)?|transcription\/transcribe)\/?$/;

/** `path` relatif à `/api/orgs/:orgId/ai` (req.path dans aiLimiter). */
export const aiLimitBucket = (path: string): AiLimitBucket =>
    (isAiRuntimeUserApiPath(path) ? 'runtime' : MODEL_CALL_PATH.test(path) ? 'model' : 'tooling');

const AI_API_PATH = /^\/orgs\/[^/]+\/ai(?:\/|$)/;

/**
 * Requête IA portant un jeton (`path` relatif à `/api`) : le quota global par IP la laisse passer, aiLimiter la
 * compte par utilisateur après authMiddleware. Derrière un NAT, tout un bureau partageait sinon 300 requêtes par
 * 15 min avec les exécutions de l'agent. Sans jeton, elle reste comptée par IP (et refusée par authMiddleware).
 */
export const isAuthenticatedAiApiRequest = (req: Pick<Request, 'path' | 'headers'>): boolean =>
    AI_API_PATH.test(req.path) && /^Bearer\s+\S+/i.test(String(req.headers.authorization ?? ''));

/**
 * Adresse du client d'une requête hors Express (mise à niveau WebSocket), avec la même règle que
 * `app.set('trust proxy', N)` (proxy-addr, confiance numérique `(adresse, i) => i < N`) : chaîne
 * [adresse de la socket, X-Forwarded-For lu de droite à gauche], on retient l'élément d'indice
 * min(N, longueur − 1). N = 0 → adresse de la socket (X-Forwarded-For ignoré, non falsifiable).
 */
export function clientAddressBehindProxies(
    remoteAddress: string | undefined,
    forwardedFor: string | string[] | undefined,
    hops: number,
): string {
    const chain = [remoteAddress ?? 'unknown'];
    const header = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor;
    if (header && hops > 0) {
        const forwarded = header.split(',').map(s => s.trim()).filter(Boolean).reverse();
        chain.push(...forwarded);
    }
    const n = Number.isSafeInteger(hops) && hops > 0 ? hops : 0;
    return chain[Math.min(n, chain.length - 1)] ?? 'unknown';
}

/** TRUST_PROXY_HOPS, lu comme index.ts (`app.set('trust proxy', Number(…))`). */
export const trustProxyHopsFromEnv = (env: NodeJS.ProcessEnv = process.env): number => {
    const n = Number(env.TRUST_PROXY_HOPS);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
};

// ---------------------------------------------------------------------------
// Synchronisation des clés (P11) : limiteur par utilisateur au lieu du limiteur global par IP (PC19)
// ---------------------------------------------------------------------------

/**
 * Requêtes de la synchronisation des clés du mode runtime (03 §7.2, P11), faites par CHAQUE client à
 * l'ouverture de Synco puis en temps réel :
 *   GET  /api/orgs/:orgId/ai/runtime/delegations/current            (délégation courante)
 *   GET  /api/orgs/:orgId/ai/runtime/delegations/current/missing    (clés manquantes)
 *   POST /api/orgs/:orgId/ai/runtime/delegations/:delegationId/entries   (ajout des entrées)
 *   POST /api/orgs/:orgId/ai/runtime/delegations                    (renouvellement à l'ouverture)
 * Derrière le NAT d'une entreprise, tous les membres partagent une adresse : le limiteur global
 * (300 / 15 min / IP) les bloquerait ensemble. Ces requêtes en sont exemptées et passent à la place par
 * `createAiKeySyncLimiters` (échecs d'authentification par IP avant `authMiddleware`, puis quota par
 * utilisateur). Insensible à la casse, comme le routage Express. `path` = chemin complet, sans requête.
 */
const KEY_SYNC_GET = /^\/api\/orgs\/[^/]+\/ai\/runtime\/delegations\/current(?:\/missing)?\/?$/i;
const KEY_SYNC_POST = /^\/api\/orgs\/[^/]+\/ai\/runtime\/delegations(?:\/[^/]+\/entries)?\/?$/i;

export function isAiKeySyncRequest(method: string, path: string): boolean {
    const m = method.toUpperCase();
    if (m === 'GET' || m === 'HEAD') return KEY_SYNC_GET.test(path);
    if (m === 'POST') return KEY_SYNC_POST.test(path);
    return false;
}

const fullPath = (req: Request): string => (req.originalUrl || req.url).split('?')[0] ?? '';
export const isAiKeySyncExpressRequest = (req: Request): boolean => isAiKeySyncRequest(req.method, fullPath(req));

export interface AiKeySyncLimits {
    /** Réponses 401 par IP sur ces routes (avant authentification), par fenêtre. */
    authFailuresPerIp: number;
    /** Requêtes par utilisateur authentifié, par fenêtre. */
    perUser: number;
    windowMs: number;
}

/**
 * Seuils (fenêtre de 15 min, comme le limiteur global) :
 * - par utilisateur : 300, soit le quota qu'avait jusqu'ici une IP entière pour TOUTE l'API. Une
 *   ouverture de Synco coûte 2 à 4 requêtes (courante, manquantes, 1 à quelques envois de ≤ 500
 *   entrées), la synchro en temps réel 2 par évènement de clé (nouveau salon, rotation) ; 300 laisse
 *   une large marge à plusieurs appareils et onglets, tout en bornant un client fou. Les services
 *   gardent leurs propres limites plus fines (entrées 3 / 15 s, dépôts 10 / h, aiLimiter 120 / min) ;
 * - échecs d'authentification par IP : 300, l'ancienne limite globale — un attaquant sans jeton
 *   valide n'y gagne rien, et un bureau aux jetons valides n'y consomme rien.
 */
export const DEFAULT_AI_KEY_SYNC_LIMITS: Readonly<AiKeySyncLimits> = Object.freeze({
    authFailuresPerIp: 300,
    perUser: 300,
    windowMs: 15 * 60 * 1000,
});

export function createAiKeySyncLimiters(limits: AiKeySyncLimits = DEFAULT_AI_KEY_SYNC_LIMITS): {
    /** À monter sur `/api` AVANT authMiddleware. */
    authFailures: RequestHandler;
    /** À monter APRÈS authMiddleware (clé = utilisateur authentifié). */
    perUser: RequestHandler;
} {
    const common = { windowMs: limits.windowMs, standardHeaders: true, legacyHeaders: false } as const;
    return {
        authFailures: rateLimit({
            ...common,
            max: limits.authFailuresPerIp,
            skip: (req) => !isAiKeySyncExpressRequest(req),
            skipSuccessfulRequests: true,
            // Relecture M8 : seuls les 401 (jeton absent ou invalide) ; un 403 métier (non-membre, org
            // bannie…) d'un utilisateur authentifié ne consomme pas le quota de toute l'adresse.
            requestWasSuccessful: (_req, res) => res.statusCode !== 401,
            message: { error: 'Too many requests, please try again later.' },
        }),
        perUser: rateLimit({
            ...common,
            max: limits.perUser,
            skip: (req) => !isAiKeySyncExpressRequest(req),
            keyGenerator: (req) => `keysync:${req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown')}`,
            message: { error: 'Trop de synchronisations de clés, réessayez dans un instant.' },
        }),
    };
}
