import { createHash } from 'node:crypto';
import { canonicalJson } from './actionPlanGraph.js';
import { ID_PATTERN } from './conversationValidation.js';

/**
 * Déclaration du texte d'un message autonome (synco_ai_runtime/docs/plan/12 §10.7 ; L00j, PC94, PC97 à PC99) et
 * contrôles de l'API sur le format `m3` (12 §4.3). L'API ne voit que la FORME de la déclaration (cible, action,
 * empreinte salée) : elle ne vérifie aucune signature d'utilisateur (03 §12), c'est le rôle des lecteurs.
 *
 *   td = "td1:" b64u(utf8(JCS(déclaration))) ":" b64u(signature)
 *   signature : ECDSA P-256 P1363 (64 octets) ou, pour une identité v5, ML-DSA-87 (4 627 octets, domaine
 *   synco-e5-text-decl, spéc E2EE v5 D29).
 *
 * Vecteurs : tests/vectors/action-plan/text-declaration.json (`apiDecisionCases`, `apiExecuteCases`) et
 * message-v3.json (`apiCases`), copies conformes de synco_ai_runtime/docs/plan/vectors/.
 */

const TD_SEGMENT = /^td1:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ARG_REF = /^\$([1-9][0-9]{0,2})\.(id|spaceId|threadId|peerId)$/;
/** Longueur maximale d'un segment `td` (déclaration de quelques centaines d'octets et signature ML-DSA-87 de 6 170
 * caractères) : borne avant tout décodage. */
export const MAX_TD_LENGTH = 8192;
/** Longueurs de signature admises : ECDSA P-256 P1363, ML-DSA-87. */
const TD_SIGNATURE_BYTES = new Set([64, 4627]);

export type DeclarationKind = 'message.send' | 'message.edit';
const TARGET_FIELDS: Record<DeclarationKind, readonly string[]> = { 'message.send': ['threadId', 'replyTo'], 'message.edit': ['messageId'] };
const DECL_KEYS = new Set(['v', 'orgId', 'userId', 'planId', 'n', 'kind', 'target', 'argsRefs', 'textCommit']);

export interface TextDeclaration {
    orgId: string;
    userId: string;
    planId: string;
    n: number;
    kind: DeclarationKind;
    target: Record<string, string>;
    argsRefs?: Record<string, string>;
    textCommit: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `b64u` strict (sans remplissage, forme canonique) ; `null` sinon. */
function fromB64uStrict(text: string): Buffer | null {
    if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
    const bytes = Buffer.from(text, 'base64url');
    return bytes.toString('base64url') === text ? bytes : null;
}

function readStringMap(value: unknown, allowed: readonly string[], valueOk: (v: string) => boolean): Record<string, string> | null {
    if (!isPlainObject(value)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
        if (!allowed.includes(k) || typeof v !== 'string' || !valueOk(v)) return null;
        out[k] = v;
    }
    return out;
}

/**
 * Forme d'un segment `td1:` : `b64u` stricts, JSON UTF-8 dont la sérialisation JCS redonne les mêmes octets, `v = 1`,
 * champs et types de 12 §10.7, signature de 64 ou 4 627 octets. `null` sinon (`400 invalid_body` à la décision).
 */
export function parseTextDeclaration(td: string): TextDeclaration | null {
    if (td.length > MAX_TD_LENGTH) return null;
    const m = TD_SEGMENT.exec(td);
    if (!m) return null;
    const body = fromB64uStrict(m[1]!);
    const sig = fromB64uStrict(m[2]!);
    if (!body || !sig || !TD_SIGNATURE_BYTES.has(sig.length)) return null;
    let text: string;
    let value: unknown;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(body);
        value = JSON.parse(text);
        if (canonicalJson(value) !== text) return null;
    } catch {
        return null;
    }
    if (!isPlainObject(value) || Object.keys(value).some((k) => !DECL_KEYS.has(k))) return null;
    const { v, orgId, userId, planId, n, kind, target, argsRefs, textCommit } = value;
    if (v !== 1 || typeof orgId !== 'string' || !ID_PATTERN.test(orgId) || typeof userId !== 'string' || !ID_PATTERN.test(userId)
        || typeof planId !== 'string' || !ID_PATTERN.test(planId) || typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > 100
        || (kind !== 'message.send' && kind !== 'message.edit') || typeof textCommit !== 'string' || !HEX64.test(textCommit)) return null;
    const fields = TARGET_FIELDS[kind];
    const t = readStringMap(target, fields, (s) => ID_PATTERN.test(s));
    if (!t) return null;
    const out: TextDeclaration = { orgId, userId, planId, n, kind, target: t, textCommit };
    if (Object.prototype.hasOwnProperty.call(value, 'argsRefs')) {
        const refs = readStringMap(argsRefs, fields, (s) => ARG_REF.test(s));
        if (!refs || Object.keys(refs).some((k) => k in t)) return null;
        out.argsRefs = refs;
    }
    return out;
}

/** `hex(SHA-256(JCS({ kind, target, argsRefs })))`, `argsRefs` omis s'il est absent (12 §8.4 point 6). */
export function targetDigest(kind: string, target: Readonly<Record<string, string | readonly string[]>>, argsRefs?: Readonly<Record<string, string>>): string {
    const body: Record<string, unknown> = { kind, target };
    if (argsRefs !== undefined) body.argsRefs = argsRefs;
    return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

/** Condensat de cible d'une déclaration (`kind`, `target`, `argsRefs`). */
export function declarationTargetDigest(d: Pick<TextDeclaration, 'kind' | 'target' | 'argsRefs'>): string {
    return targetDigest(d.kind, d.target, d.argsRefs);
}

export interface DecisionDeclarationContext {
    orgId: string;
    userId: string;
    planId: string;
    /** Actions acceptées après la cascade. */
    accepted: ReadonlySet<number>;
    /** Exécutant de chaque action du plan. */
    executorOf: (n: number) => 'device' | 'agent' | undefined;
    /** `serverDigests` déposé par le runtime (`{ "<n>": hex }`). */
    serverDigests: Readonly<Record<string, string>>;
}

/**
 * Contrôles de `textDeclarations` à la décision (12 §12.1, §10.7 étape 3), sans vérifier la signature :
 *   - `invalid_body` : forme de `td`, plus d'une entrée par `n`, `n` non accepté ou d'exécutant `device` ;
 *   - `plan_digest_mismatch` : `orgId`, `userId`, `planId`, `n` différents de ceux du plan et de l'appelant, ou
 *     `SHA-256(JCS({ kind, target, argsRefs }))` ≠ `serverDigests[n]`.
 * Toutes les formes sont contrôlées avant toute cohérence. Rend la valeur à ranger par `n`.
 */
export function checkTextDeclarations(
    entries: ReadonlyArray<{ n: number; value: string }>,
    ctx: DecisionDeclarationContext,
): { ok: true; byN: Map<number, string> } | { ok: false; code: 'invalid_body' | 'plan_digest_mismatch' } {
    const parsed: Array<{ n: number; value: string; decl: TextDeclaration }> = [];
    const seen = new Set<number>();
    for (const e of entries) {
        const decl = parseTextDeclaration(e.value);
        if (!decl || seen.has(e.n) || !ctx.accepted.has(e.n) || ctx.executorOf(e.n) !== 'agent') return { ok: false, code: 'invalid_body' };
        seen.add(e.n);
        parsed.push({ n: e.n, value: e.value, decl });
    }
    const byN = new Map<number, string>();
    for (const { n, value, decl } of parsed) {
        const stored = ctx.serverDigests[String(n)];
        if (decl.orgId !== ctx.orgId || decl.userId !== ctx.userId || decl.planId !== ctx.planId || decl.n !== n
            || stored === undefined || declarationTargetDigest(decl) !== stored) return { ok: false, code: 'plan_digest_mismatch' };
        byN.set(n, value);
    }
    return { ok: true, byN };
}

// ---------------------------------------------------------------------------
// Format m3 vu par l'API (12 §4.3) : préfixe, auteur, septième partie
// ---------------------------------------------------------------------------

export interface M3Header {
    author: string;
    rev: number;
    /** Septième partie (`td1:…`) ou `null`. */
    td: string | null;
}

/** Analyse minimale d'un `iv` `m3` (l'API ne lit que le préfixe, l'auteur, `rev` et `td`, jamais le contenu) ; `null` si mal formé. */
export function readM3Header(iv: string): M3Header | null {
    if (!iv.startsWith('m3.')) return null;
    const parts = iv.slice(3).split('.');
    if (parts.length !== 5 && parts.length !== 6) return null;
    const [ivB64, clientMsgId, author, signature, rev, td] = parts as [string, string, string, string, string, string | undefined];
    const rt1 = author.startsWith('rt1:') && UUID.test(author.slice(4));
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(ivB64) || !ID_PATTERN.test(clientMsgId) || (author !== 'ai' && !rt1)) return null;
    if (signature !== '' && !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return null;
    if (!/^(?:0|[1-9][0-9]{0,15})$/.test(rev) || !Number.isSafeInteger(Number(rev))) return null;
    if (td !== undefined && (!rt1 || !TD_SEGMENT.test(td))) return null;
    return { author, rev: Number(rev), td: td ?? null };
}

/**
 * E2EE v5 (D31) : `m5.<iv>.<clientMsgId>.<author>.<mkid>.<sig>.<rev>` (salon) et
 * `d5.<iv>.<clientMsgId>.<k>.<author>.<mkid>.<sig>.<rev>` (MP), messages rédigés par l'IA et signés par la
 * clé de messages de l'appareil. Un appareil n'écrit que l'auteur `ai` ; `rt1:` relève du runtime (P3).
 */
function v5AuthorIsAi(field: string, kind: 'm5' | 'd5'): boolean {
    const parts = field.slice(3).split('.');
    if (parts.length !== (kind === 'm5' ? 6 : 7)) return false;
    const author = parts[kind === 'm5' ? 2 : 3];
    const rev = parts[parts.length - 1] ?? '';
    return author === 'ai' && ID_PATTERN.test(parts[1] ?? '') && /^(?:0|[1-9][0-9]{0,15})$/.test(rev);
}

/**
 * Sockets de l'utilisateur (`send-message`, `edit-message`) : un `iv` `m3` d'auteur `rt1:` (ou un `m3` mal formé)
 * est refusé — seul le runtime écrit au nom de sa délégation. `ai` est libre (mention d'honnêteté de l'appareil),
 * `m2` et l'ancien format sont inchangés.
 */
export function userIvAllowed(iv: unknown): boolean {
    if (typeof iv === 'string' && iv.startsWith('m5.')) return v5AuthorIsAi(iv, 'm5');
    if (typeof iv !== 'string' || !iv.startsWith('m3.')) return true;
    const h = readM3Header(iv);
    return h !== null && h.author === 'ai';
}

/**
 * Champ `nonce` d'un message de salon (socket, REST, service) : l'app ne lit m3/d3 QUE dans `iv` (salons) ou dans le
 * nonce d'un MP, mais le champ est libre côté expéditeur ; tout `m3.` ou `d3.` d'auteur non permis y est refusé
 * (pas de contournement de `userIvAllowed` par le nonce).
 */
export function threadNonceAllowed(nonce: unknown): boolean {
    return userIvAllowed(nonce) && userDmNonceAllowed(nonce);
}

/** Sockets MP : un nonce `d3` doit être d'auteur `ai` (aucune MP en mode autonome, EX-13). */
export function userDmNonceAllowed(nonce: unknown): boolean {
    if (typeof nonce === 'string' && nonce.startsWith('d5.')) return v5AuthorIsAi(nonce, 'd5');
    if (typeof nonce !== 'string' || !nonce.startsWith('d3.')) return true;
    const parts = nonce.slice(3).split('.');
    return parts.length === 5 && parts[2] === 'ai' && ID_PATTERN.test(parts[1] ?? '') && /^(?:0|[1-9][0-9]{0,15})$/.test(parts[4] ?? '');
}

/**
 * Nonce d'un MP v5 (`d4.<iv>.<clientMsgId>.<k>.<mkid>.<sig>.<rev>`, ou `d5` avec l'auteur) : chiffré avec la clé de
 * conversation de version `k`, sans clé AES propre au message.
 */
export function isConversationKeyDmNonce(nonce: unknown): boolean {
    if (typeof nonce !== 'string') return false;
    const kind = nonce.slice(0, 3);
    if (kind !== 'd4.' && kind !== 'd5.') return false;
    if (kind === 'd5.' && !v5AuthorIsAi(nonce, 'd5')) return false;
    const parts = nonce.slice(3).split('.');
    return parts.length === (kind === 'd4.' ? 6 : 7) && ID_PATTERN.test(parts[1] ?? '') && /^[1-9][0-9]{0,15}$/.test(parts[2] ?? '');
}

/**
 * Canal du runtime (`POST /e2ee/threads/:threadId/messages`, `PATCH /e2ee/messages/:messageId`, L15-rt) :
 *   - `invalid_body` : `iv` qui n'est pas un `m3` d'auteur `rt1:<délégation de l'autorisation>` (le runtime ne peut
 *     pas écrire un message qui se présenterait comme humain) ;
 *   - `action_not_accepted` : septième partie absente, ou différente OCTET POUR OCTET de la déclaration rangée à la
 *     décision pour `(planId, n)` (ECDSA n'est pas déterministe : jamais de comparaison « sémantique »).
 */
export function checkRuntimeMessageIv(iv: unknown, authDelegationId: string, storedTextDeclaration: string | null): 'ok' | 'invalid_body' | 'action_not_accepted' {
    if (typeof iv !== 'string') return 'invalid_body';
    const h = readM3Header(iv);
    if (!h || h.author !== `rt1:${authDelegationId}`) return 'invalid_body';
    if (h.td === null || storedTextDeclaration === null || h.td !== storedTextDeclaration) return 'action_not_accepted';
    return 'ok';
}
