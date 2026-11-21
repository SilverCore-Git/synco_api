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
 */

/** Segments fixes des routes du canal (04 §4) ; tout autre segment est remplacé par `:id`. */
const CHANNEL_STATIC_SEGMENTS = new Set([
    'register', 'unpair', 'stream', 'llm-policy', 'metrics', 'tickets', 'llm', 'delegations', 'entries', 'status',
    'users', 'sign-key', 'conversations', 'lease', 'transcript', 'inbox', 'tools', 'execute', 'push', 'e2ee',
    'threads', 'messages', 'search-index', 'workspace', 'members', 'keys', 'cdn', 'uploads', 'key-envelope',
    'authorizations',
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

const RUNTIME_USER_PATH = /^\/(?:runtime(?:\/.*)?|gateway-ticket|sessions\/[^/]+\/(?:key|switch-to-runtime|switch-to-local|inbox|runtime-ticket))\/?$/;

/** `path` relatif à `/api/orgs/:orgId/ai` (req.path dans aiLimiter). */
export const isAiRuntimeUserApiPath = (path: string): boolean => RUNTIME_USER_PATH.test(path);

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
