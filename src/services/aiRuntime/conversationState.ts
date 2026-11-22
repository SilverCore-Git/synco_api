import { CONV_SCHEME, ENCRYPTION_SCHEMES, encryptedMessagesSchema, isGcm1, type InboxKind } from './conversationValidation.js';

/**
 * Règles pures de la machine à états d'une conversation (synco_ai_runtime/docs/plan/08) et de
 * `encryptionScheme` (03 §6.3, 07 §4). Aucune I/O : testées sans base.
 */

export interface RegimeView {
    regime: string | null;
    encryptionScheme: string | null;
    status: string;
}

/** Une conversation en régime `runtime` n'est écrite que par le runtime (03 §6.2). */
export function isRuntimeOwned(session: Pick<RegimeView, 'regime'>): boolean {
    return session.regime === 'runtime';
}

/**
 * Transitions de `encryptionScheme` (07 §4) : `null → *` (valeurs connues), `gateway-aes-gcm-v1 →
 * conv-gcm1-v1` par la bascule uniquement, toute autre transition refusée ; jamais de retour à
 * `null` ni de `conv-gcm1-v1` vers un autre schéma.
 */
export function canChangeEncryptionScheme(from: string | null, to: string | null, viaSwitch: boolean): boolean {
    if (from === to) return true;
    if (to === null) return false;
    if (!(ENCRYPTION_SCHEMES as readonly string[]).includes(to)) return false;
    if (from === null) return true;
    return viaSwitch && from === 'gateway-aes-gcm-v1' && to === CONV_SCHEME;
}

/** Statuts du régime server qui interdisent la bascule (08 §2, première ligne). */
const SERVER_BUSY = new Set(['awaiting_confirmation', 'awaiting_client_tool']);

export type SwitchRefusal = 'already_runtime' | 'session_busy' | 'encryption_scheme_conflict';

export function checkSwitchToRuntime(session: RegimeView): SwitchRefusal | null {
    if (isRuntimeOwned(session)) return 'already_runtime';
    if (SERVER_BUSY.has(session.status)) return 'session_busy';
    if (!canChangeEncryptionScheme(session.encryptionScheme, CONV_SCHEME, true)) return 'encryption_scheme_conflict';
    return null;
}

/**
 * Transition écrite par l'API au dépôt d'un élément de boîte (08 §2). `null` = pas de changement
 * (le worker en cours, ou le suivant, consommera l'élément ; un élément hors d'état est consommé
 * et ignoré par le worker : `stale_decision`).
 */
export function inboxTransition(status: string, kind: InboxKind): string | null {
    switch (kind) {
        case 'message':
            return ['idle', 'failed', 'cancelled', 'awaiting_confirmation', 'awaiting_user', 'awaiting_key'].includes(status)
                ? 'queued'
                : null;
        case 'confirm':
            return status === 'awaiting_confirmation' ? 'queued' : null;
        case 'answer':
        case 'upload':
            return status === 'awaiting_user' ? 'queued' : null;
        case 'cancel':
            return ['queued', 'awaiting_confirmation', 'awaiting_user', 'awaiting_key'].includes(status) ? 'cancelled' : null;
        case 'plan_result':
            // Transition décidée par actionPlanService (dépend du graphe : action d'agent prête, plan fini).
            return null;
    }
}

/** Réveil à envoyer au runtime pour une transition vers `queued` (04 §6). */
export function wakeReason(kind: InboxKind): 'inbox' | 'decision' {
    return kind === 'message' ? 'inbox' : 'decision';
}

/** Push dû à une transition écrite par le runtime ou l'API (08 §2, règles communes). */
/** État que doit avoir la conversation pour qu'un push du runtime de ce type soit envoyé (07 §7, L03d). */
export const PUSH_STATUS: Readonly<Record<'AI_TURN_DONE' | 'AI_AWAITING_CONFIRMATION' | 'AI_AWAITING_KEY' | 'AI_AWAITING_USER' | 'AI_FAILED', string>> = {
    AI_TURN_DONE: 'idle',
    AI_AWAITING_CONFIRMATION: 'awaiting_confirmation',
    AI_AWAITING_KEY: 'awaiting_key',
    AI_AWAITING_USER: 'awaiting_user',
    AI_FAILED: 'failed',
};

export function pushForStatus(status: string, lastErrorCode: string | null):
    | 'AI_TURN_DONE' | 'AI_AWAITING_CONFIRMATION' | 'AI_AWAITING_KEY' | 'AI_AWAITING_USER' | 'AI_FAILED' | null {
    switch (status) {
        case 'idle':
            return lastErrorCode === null || lastErrorCode === 'step_limit' ? 'AI_TURN_DONE' : null;
        case 'awaiting_confirmation':
            return 'AI_AWAITING_CONFIRMATION';
        case 'awaiting_user':
            return 'AI_AWAITING_USER';
        case 'awaiting_key':
            return 'AI_AWAITING_KEY';
        case 'failed':
            return 'AI_FAILED';
        default:
            return null;
    }
}

// ---------------------------------------------------------------------------
// Routes historiques (aiSessions.ts, aiChat.ts)
// ---------------------------------------------------------------------------

export interface LegacyPatchBody {
    title?: unknown;
    messages?: unknown;
    status?: unknown;
    pendingToolCall?: unknown;
    encryptionScheme?: unknown;
}

export type LegacyPatchRefusal =
    | { status: 409; error: 'runtime_owned' }
    | { status: 400; error: string };

/**
 * PATCH /api/orgs/:orgId/ai/sessions/:sessionId : en régime runtime, `messages`, `status` et
 * `pendingToolCall` sont refusés (409 runtime_owned, 03 §6.2) ; le titre reste modifiable.
 * `encryptionScheme` : garde historique conservée (une fois posé, inchangé), plus `null → *`
 * limité aux schémas connus.
 */
export function checkLegacyPatch(existing: RegimeView, body: LegacyPatchBody): LegacyPatchRefusal | null {
    if (isRuntimeOwned(existing) && (body.messages !== undefined || body.status !== undefined || body.pendingToolCall !== undefined)) {
        return { status: 409, error: 'runtime_owned' };
    }
    if (body.encryptionScheme !== undefined) {
        const to = body.encryptionScheme;
        if (existing.encryptionScheme) {
            if (to !== existing.encryptionScheme) {
                return { status: 400, error: 'encryptionScheme ne peut pas être modifié une fois défini' };
            }
        } else if (to !== null && (typeof to !== 'string' || !canChangeEncryptionScheme(null, to, false))) {
            return { status: 400, error: 'encryptionScheme inconnu' };
        }
    }
    const scheme = existing.encryptionScheme ?? (typeof body.encryptionScheme === 'string' ? body.encryptionScheme : null);
    const content = checkConvContent(scheme, body);
    if (content) return { status: 400, error: content };
    return null;
}

/**
 * Le régime server (D7, inchangé) ne pilote jamais une conversation du runtime ni une
 * conversation `conv-gcm1-v1` (l'API ne peut pas la lire, 03 §6.3).
 */
export function serverRegimeRefusal(session: RegimeView): 'runtime_owned' | null {
    if (isRuntimeOwned(session) || session.encryptionScheme === CONV_SCHEME) return 'runtime_owned';
    return null;
}

/**
 * Une conversation `conv-gcm1-v1` ne contient jamais de clair (03 §6.3), quel que soit son régime :
 * `messages` au format chiffré et `title` en `gcm1:`, au POST comme au PATCH. `scheme` = schéma
 * effectif après l'écriture.
 */
export function checkConvContent(scheme: string | null, body: { messages?: unknown; title?: unknown }): string | null {
    if (scheme !== CONV_SCHEME) return null;
    if (body.messages !== undefined && !encryptedMessagesSchema.safeParse(body.messages).success) {
        return 'messages chiffrés (gcm1:) attendus pour une conversation conv-gcm1-v1';
    }
    if (body.title !== undefined && !isGcm1(body.title)) return 'titre chiffré (gcm1:) attendu pour une conversation conv-gcm1-v1';
    return null;
}
