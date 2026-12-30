import { z } from 'zod';
import { referencesSidecarSchema } from '@/validators/index.js';
import { err, ok, type Result, type ServiceCtx } from './conversationResult.js';
import type { AuthorizedConversation } from './conversationLease.js';
import { checkToolGate } from './conversationTools.js';
import { beginAgentAction, finishAgentAction, type LockedAction, type TargetedCall } from './actionPlanExec.js';
import { planRefSchema } from './actionPlanSchemas.js';
import { checkAutonomy } from './autonomy.js';
import { formatIntSchema, idSchema } from './conversationValidation.js';
import { channelCodeForStatus, threadOrg, type RuntimeThreadMessage } from './conversationE2ee.js';
import { MAX_TD_LENGTH, checkRuntimeMessageIv, readM3Header } from './textDeclaration.js';

/**
 * Messages et membres de salon écrits par le runtime en mode autonome (synco_ai_runtime/docs/plan/04 §4.3, compléments
 * de L00i ; 12 §4.2, §4.3, §8.4 point 6, §10.7 ; L15-rt). Mêmes services que l'utilisateur (socket `send-message` /
 * `edit-message`, `POST /api/threads/:threadId/members`) avec l'utilisateur de l'autorisation, précédés de :
 *   1. la porte de l'outil (`send_message`, `edit_message`, `add_thread_members` : module IA, D5, bail) ;
 *   2. le mode autonome (délégation `auto`, `autonomous_mode`) ;
 *   3. la portée (salon de l'org, accès ACTUEL, entrée `thread:<id>` de la délégation) ;
 *   4. le verrou du plan, point 6 (condensat de cible, `refs`, cible réelle) et `td` = déclaration rangée, AVANT toute
 *      écriture ; UNE SEULE exécution par `(planId, n)` (`pending` → `executing` conditionné).
 * Le contenu reste opaque : l'API ne lit que le préfixe `m3`, l'auteur, `rev` et la septième partie de l'`iv`.
 */

export const RUNTIME_SEND_TOOL = 'send_message';
export const RUNTIME_EDIT_TOOL = 'edit_message';
export const RUNTIME_MEMBERS_TOOL = 'add_thread_members';

/** `content` d'un message au plus (04 §4.3). */
export const MAX_RUNTIME_CONTENT = 64 * 1024;
/** Destinataires d'une mention par message de l'agent (diffusion bornée, consignes L15). */
export const MAX_RUNTIME_REFERENCES = 10;

const argRefSchema = z.string().regex(/^\$[1-9][0-9]{0,2}\.(id|threadId)$/);
const lockFields = {
    leaseEpoch: formatIntSchema,
    plan: planRefSchema,
    refs: z.record(z.string().min(1).max(32), idSchema).optional(),
};
/** `m3` d'auteur `rt1:` : jusqu'à une signature ML-DSA-87 de la `csk` d'un runtime v2 (6 172 caractères, D44), plus `td`. */
const ivSchema = z.string().min(1).max(12_288 + MAX_TD_LENGTH);
const contentSchema = z.string().min(1).max(MAX_RUNTIME_CONTENT);
const referencesSchema = referencesSidecarSchema.refine((r) => r.length <= MAX_RUNTIME_REFERENCES);

export const runtimeSendMessageSchema = z.object({
    ...lockFields,
    content: contentSchema,
    iv: ivSchema,
    keyVersion: z.number().int().positive().optional(),
    replyToId: idSchema.optional(),
    references: referencesSchema.optional(),
    target: z.object({ threadId: idSchema.optional(), replyTo: idSchema.optional() }).strict(),
    argsRefs: z.object({ threadId: argRefSchema.optional(), replyTo: argRefSchema.optional() }).strict().optional(),
}).strict();

export const runtimeEditMessageSchema = z.object({
    ...lockFields,
    content: contentSchema,
    iv: ivSchema,
    keyVersion: z.number().int().positive().optional(),
    references: referencesSchema.optional(),
    target: z.object({ messageId: idSchema.optional() }).strict(),
    argsRefs: z.object({ messageId: argRefSchema.optional() }).strict().optional(),
}).strict();

export const runtimeAddMembersSchema = z.object({
    ...lockFields,
    keyVersion: z.number().int().positive().optional(),
    members: z.array(z.object({ userId: idSchema, encryptedKey: z.string().min(1).max(4096) }).strict()).min(1).max(100)
        .refine((m) => new Set(m.map((x) => x.userId)).size === m.length),
    target: z.object({ threadId: idSchema.optional(), userIds: z.array(idSchema).min(1).max(100) }).strict(),
    argsRefs: z.object({ threadId: argRefSchema.optional() }).strict().optional(),
}).strict();

export type RuntimeSendMessageBody = z.infer<typeof runtimeSendMessageSchema>;
export type RuntimeEditMessageBody = z.infer<typeof runtimeEditMessageSchema>;
export type RuntimeAddMembersBody = z.infer<typeof runtimeAddMembersSchema>;

interface Scope {
    ctx: ServiceCtx;
    conv: AuthorizedConversation;
    runtimeId: string;
}

async function hasThreadEntry(ctx: ServiceCtx, delegationId: string, threadId: string): Promise<boolean> {
    return !!(await ctx.db.aiRuntimeDelegationEntry.findFirst({ where: { delegationId, kind: 'thread', ref: threadId }, select: { id: true } }));
}

/** Portée d'un salon (04 §4.3) : org, accès actuel (permission demandée), entrée de la délégation. */
async function threadInScope(s: Scope, threadId: string, permission: 'READ' | 'WRITE' | null): Promise<Result<null>> {
    const { userId, orgId } = s.conv.session;
    if ((await threadOrg(s.ctx, threadId)) !== orgId) return err('out_of_scope');
    const access = await s.ctx.deps.requireThreadAccess(userId, threadId);
    if (!access.ok || (permission !== null && !access.perm.permissions[permission])) return err('forbidden');
    if (!(await hasThreadEntry(s.ctx, s.conv.delegationId, threadId))) return err('key_not_delegated');
    return ok(null);
}

/**
 * Portée d'un salon atteint par un message (`PATCH`, lecture W) : un salon de l'org sans accès répond comme un message
 * inconnu ou d'une autre org (`out_of_scope`), sans oracle d'existence (relecture M4).
 */
async function messageThreadInScope(s: Scope, threadId: string, permission: 'READ' | 'WRITE' | null): Promise<Result<null>> {
    const r = await threadInScope(s, threadId, permission);
    return !r.ok && r.code === 'forbidden' ? err('out_of_scope') : r;
}

/** Porte de l'outil puis mode autonome (12 §10.4) : avant toute lecture de l'objet visé. */
async function gate(s: Scope, tool: string, leaseEpoch: number): Promise<Result<null>> {
    const { userId, orgId } = s.conv.session;
    const g = await checkToolGate(s.ctx, orgId, tool, { sessionId: s.conv.session.id, authId: s.conv.authId, runtimeId: s.runtimeId, leaseEpoch });
    if (!g.ok) return g;
    return checkAutonomy(s.ctx, s.conv.delegationId, orgId, userId);
}

function lock(s: Scope, plan: { planId: string; n: number }, call: TargetedCall): Promise<Result<LockedAction>> {
    const { userId, orgId } = s.conv.session;
    return beginAgentAction(s.ctx, { sessionId: s.conv.session.id, userId, orgId, authId: s.conv.authId, runtimeId: s.runtimeId }, plan, 'targeted', undefined, call);
}

/** Exécute l'écriture d'une action verrouillée : `failed` (refus du service) ou `unknown_outcome` (exception). */
async function settle<T>(s: Scope, locked: LockedAction, write: () => Promise<{ ok: true; value: T; output: { id?: string; threadId?: string } } | { ok: false; code: Parameters<typeof err>[0] }>): Promise<Result<T>> {
    let r: Awaited<ReturnType<typeof write>>;
    try {
        r = await write();
    } catch (error) {
        await finishAgentAction(s.ctx, locked, { state: 'unknown_outcome' });
        throw error;
    }
    if (!r.ok) {
        await finishAgentAction(s.ctx, locked, { state: 'failed' });
        return err(r.code);
    }
    await finishAgentAction(s.ctx, locked, { state: 'done', output: r.output });
    return ok(r.value);
}

const nonce = (): string => `rt_${Date.now()}`;

/** Refus de la garde de rotation (14 §4.2) : `key_rotation_required` / `key_rotated`. */
const isKeyRotationError = (error: string): error is 'key_rotation_required' | 'key_rotated' => error === 'key_rotation_required' || error === 'key_rotated';

/** Code du canal d'un échec d'écriture : les codes de rotation voyagent tels quels (le worker les rend en `key_unavailable`). */
function writeFailureCode(r: { status: number; error: string }): Parameters<typeof err>[0] {
    return isKeyRotationError(r.error) ? r.error : channelCodeForStatus(r.status);
}

/** `POST /e2ee/threads/:threadId/messages` : message `m3` `rt1:` à sept parties (12 §4.3, §10.7). */
export async function postRuntimeThreadMessage(s: Scope, threadId: string, body: RuntimeSendMessageBody): Promise<Result<{ id: string; threadId: string }>> {
    // L'auteur avant tout : le runtime n'écrit jamais un message qui se présenterait comme humain (400).
    if (checkRuntimeMessageIv(body.iv, s.conv.delegationId, null) === 'invalid_body') return err('invalid_body');
    // Un envoi est toujours la révision 0 (une révision passe par le `PATCH`).
    if (readM3Header(body.iv)?.rev !== 0) return err('invalid_body');
    const g = await gate(s, RUNTIME_SEND_TOOL, body.leaseEpoch);
    if (!g.ok) return g;
    const scope = await threadInScope(s, threadId, 'READ');
    if (!scope.ok) return scope;
    const routeTarget: Record<string, string> = { threadId, ...(body.replyToId ? { replyTo: body.replyToId } : {}) };
    const locked = await lock(s, body.plan, {
        kind: 'message.send', target: body.target, argsRefs: body.argsRefs, refs: body.refs, routeTarget,
        // 12 §10.7 étape 5 : septième partie = déclaration rangée pour (planId, n), octet pour octet.
        check: (a) => checkRuntimeMessageIv(body.iv, s.conv.delegationId, a.textDeclaration),
    });
    if (!locked.ok) return locked;
    const userId = s.conv.session.userId;
    return settle(s, locked.value, async () => {
        const r = await s.ctx.deps.sendThreadMessage(userId, {
            threadId, content: body.content, iv: body.iv, nonce: nonce(), replyToId: body.replyToId, references: body.references,
            keyVersion: body.keyVersion,
        });
        if (!r.ok) return { ok: false, code: writeFailureCode(r) };
        const id = String(r.data.id);
        return { ok: true, value: { id, threadId }, output: { id, threadId } };
    });
}

/**
 * Le message est-il un `m3` d'auteur `rt1:<d>`, `d` une délégation du MÊME utilisateur vers CE runtime dans CETTE org
 * (12 §4.3) ? Sert au `PATCH` (`409 not_agent_message`) et à `authoredByRuntime` (exécutant conditionnel du worker,
 * 12 §4.2). Une délégation révoquée ou expirée depuis compte encore (le message a été écrit pendant sa validité).
 */
export async function isRuntimeAuthored(ctx: ServiceCtx, iv: string | null, userId: string, orgId: string, runtimeId: string): Promise<boolean> {
    const h = iv ? readM3Header(iv) : null;
    if (!h || !h.author.startsWith('rt1:')) return false;
    const d = await ctx.db.aiRuntimeDelegation.findFirst({ where: { id: h.author.slice(4), userId, orgId, runtimeId }, select: { id: true } });
    return !!d;
}

/** `PATCH /e2ee/messages/:messageId` : révision `rt1:` d'un message écrit par l'agent autonome (même `clientMsgId`, `rev` + 1). */
export async function editRuntimeThreadMessage(s: Scope, messageId: string, body: RuntimeEditMessageBody): Promise<Result<{ id: string; threadId: string }>> {
    if (checkRuntimeMessageIv(body.iv, s.conv.delegationId, null) === 'invalid_body') return err('invalid_body');
    const g = await gate(s, RUNTIME_EDIT_TOOL, body.leaseEpoch);
    if (!g.ok) return g;
    const { userId, orgId } = s.conv.session;
    const message = await s.ctx.db.message.findUnique({ where: { id: messageId }, select: { id: true, threadId: true, senderId: true, iv: true } });
    // Message inconnu ou d'un salon d'une autre org : même réponse (aucun oracle d'existence).
    if (!message || (await threadOrg(s.ctx, message.threadId)) !== orgId) return err('out_of_scope');
    const scope = await messageThreadInScope(s, message.threadId, null);
    if (!scope.ok) return scope;
    const locked = await lock(s, body.plan, {
        kind: 'message.edit', target: body.target, argsRefs: body.argsRefs, refs: body.refs, routeTarget: { messageId },
        check: (a) => checkRuntimeMessageIv(body.iv, s.conv.delegationId, a.textDeclaration),
    });
    if (!locked.ok) return locked;
    return settle(s, locked.value, async () => {
        // Seul un message de l'utilisateur, écrit par l'agent autonome de CE runtime pour lui (12 §4.3).
        if (message.senderId !== userId || !(await isRuntimeAuthored(s.ctx, message.iv, userId, orgId, s.runtimeId))) {
            return { ok: false, code: 'not_agent_message' };
        }
        const current = readM3Header(message.iv ?? '');
        const next = readM3Header(body.iv);
        const sameMessage = current && next && clientMsgIdOf(message.iv ?? '') === clientMsgIdOf(body.iv) && next.rev === current.rev + 1;
        if (!sameMessage) return { ok: false, code: 'invalid_body' };
        // Écriture conditionnée à l'`iv` lu (relecture M1) : une révision concurrente déjà écrite fait échouer celle-ci.
        const r = await s.ctx.deps.editThreadMessage(userId, {
            id: messageId, content: body.content, iv: body.iv, references: body.references, expectedIv: message.iv ?? null,
            keyVersion: body.keyVersion,
        });
        if (!r.ok) return { ok: false, code: r.status === 409 && !isKeyRotationError(r.error) ? 'rev_conflict' : writeFailureCode(r) };
        return { ok: true, value: r.data, output: { id: messageId, threadId: r.data.threadId } };
    });
}

const clientMsgIdOf = (iv: string): string | undefined => iv.slice(3).split('.')[1];

/**
 * `POST /e2ee/threads/:threadId/members` : accès à un salon privé, clé du salon scellée par le worker pour chaque
 * membre ; enveloppe FC4 COMPLÈTE (`creatorId`, `commitment`, `signature`, `envelopeDelegationId`) RECOPIÉE par l'API
 * depuis la `ThreadKey` de l'utilisateur (PC109 ; le runtime ne la fournit pas) : la signature reste celle de son vrai
 * créateur (un membre, ou `rt1:<d>` pour un salon créé par le runtime), jamais attribuée à l'utilisateur. Une
 * enveloppe réinitialisée et pas encore reposée (`envelopeResetAt` non nul, `commitment` et `signature` nuls) n'est pas recopiée :
 * `envelope_not_set`. Ajout et clés en une transaction (service `addThreadMembers`, tout ou rien).
 */
export async function addRuntimeThreadMembers(s: Scope, threadId: string, body: RuntimeAddMembersBody): Promise<Result<{ threadId: string; added: number }>> {
    const g = await gate(s, RUNTIME_MEMBERS_TOOL, body.leaseEpoch);
    if (!g.ok) return g;
    const scope = await threadInScope(s, threadId, null);
    if (!scope.ok) return scope;
    const userIds = [...new Set(body.members.map((m) => m.userId))].sort();
    const locked = await lock(s, body.plan, {
        kind: 'thread.add_members', target: body.target, argsRefs: body.argsRefs, refs: body.refs, routeTarget: { threadId, userIds },
    });
    if (!locked.ok) return locked;
    const userId = s.conv.session.userId;
    return settle(s, locked.value, async () => {
        const own = await s.ctx.db.threadKey.findFirst({
            where: { threadId, userId },
            select: { creatorId: true, commitment: true, signature: true, envelopeResetAt: true, envelopeDelegationId: true },
        });
        // Réinitialisée et pas encore reposée (PC110) : rien à recopier. Une enveloppe reposée se recopie normalement.
        if (own?.envelopeResetAt && !own.commitment && !own.signature) return { ok: false, code: 'envelope_not_set' };
        let envelope: { creatorId?: string; commitment?: string; signature?: string; envelopeDelegationId?: string } = {};
        if (own && (own.commitment || own.signature)) {
            // Enveloppe incomplète ou sans créateur connu : rien à recopier fidèlement, refus.
            if (!own.commitment || !own.signature || !own.creatorId) return { ok: false, code: 'envelope_not_set' };
            envelope = {
                creatorId: own.creatorId, commitment: own.commitment, signature: own.signature,
                ...(own.envelopeDelegationId ? { envelopeDelegationId: own.envelopeDelegationId } : {}),
            };
        }
        const r = await s.ctx.deps.addThreadMembers(userId, threadId, {
            userIds,
            keyVersion: body.keyVersion,
            keys: body.members.map((m) => ({ userId: m.userId, encryptedKey: m.encryptedKey, ...envelope })),
        });
        if (!r.ok) return { ok: false, code: writeFailureCode(r) };
        return { ok: true, value: { threadId, added: userIds.length }, output: { threadId } };
    });
}

/** `GET /e2ee/messages/:messageId?limit=` (lecture W, catalogue §5.1) : le message, ses réponses, `authoredByRuntime`. */
export async function readRuntimeMessage(
    s: Scope,
    messageId: string,
    limit: number,
): Promise<Result<{ message: RuntimeThreadMessage; replies: RuntimeThreadMessage[]; authoredByRuntime: boolean }>> {
    const { userId, orgId } = s.conv.session;
    const select = { id: true, threadId: true, senderId: true, content: true, nonce: true, iv: true, replyToId: true, edited: true, keyVersion: true, createdAt: true, updatedAt: true } as const;
    const message = await s.ctx.db.message.findUnique({ where: { id: messageId }, select });
    if (!message || (await threadOrg(s.ctx, message.threadId)) !== orgId) return err('out_of_scope');
    const scope = await messageThreadInScope(s, message.threadId, 'READ');
    if (!scope.ok) return scope;
    const replies = limit === 0 ? [] : await s.ctx.db.message.findMany({
        where: { threadId: message.threadId, replyToId: messageId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit,
        select,
    });
    const view = (m: typeof message): RuntimeThreadMessage => ({
        id: m.id, threadId: m.threadId, senderId: m.senderId, content: m.content, nonce: m.nonce, iv: m.iv ?? null,
        replyToId: m.replyToId ?? null, edited: !!m.edited, keyVersion: m.keyVersion ?? null, createdAt: m.createdAt.toISOString(), updatedAt: m.updatedAt.toISOString(),
    });
    const authoredByRuntime = message.senderId === userId && (await isRuntimeAuthored(s.ctx, message.iv, userId, orgId, s.runtimeId));
    return ok({ message: view(message), replies: replies.map(view), authoredByRuntime });
}
