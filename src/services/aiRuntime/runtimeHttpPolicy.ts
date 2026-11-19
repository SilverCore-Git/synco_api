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
    'threads', 'messages', 'search-index', 'workspace', 'members', 'keys', 'cdn', 'uploads',
]);

export const isRuntimeChannelPath = (path: string): boolean =>
    path === RUNTIME_CHANNEL_PREFIX || path.startsWith(`${RUNTIME_CHANNEL_PREFIX}/`);

/** Gabarit journalisable d'un chemin du canal (sans requête ni identifiant). */
export function runtimeChannelLogPath(originalUrl: string): string {
    const path = originalUrl.split('?')[0] ?? '';
    const rest = path.slice(RUNTIME_CHANNEL_PREFIX.length);
    const segments = rest.split('/').map((s, i) => (i === 0 || s === '' || CHANNEL_STATIC_SEGMENTS.has(s) ? s : ':id'));
    return `${RUNTIME_CHANNEL_PREFIX}${segments.join('/')}`;
}

/** Limite par minute et par utilisateur du compteur « mode runtime » d'aiLimiter. */
export const AI_RUNTIME_USER_LIMIT_PER_MIN = 120;

const RUNTIME_USER_PATH = /^\/(?:runtime(?:\/.*)?|gateway-ticket|sessions\/[^/]+\/(?:key|switch-to-runtime|switch-to-local|inbox|runtime-ticket))\/?$/;

/** `path` relatif à `/api/orgs/:orgId/ai` (req.path dans aiLimiter). */
export const isAiRuntimeUserApiPath = (path: string): boolean => RUNTIME_USER_PATH.test(path);
