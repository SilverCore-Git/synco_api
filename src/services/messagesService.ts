import { LRUCache } from 'lru-cache';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import getUserProfile from '@/utils/getUserProfile.js';
import { requireThreadAccess } from '@/utils/access.js';
import { io } from '@/websocket/ws.js';
import { emitNewMessageNotif } from '@/websocket/newMessageNotif.js';
import { referencesSidecarSchema } from '@/validators/index.js';
import { createAndSendNotification, filterUnmutedRecipients } from './notificationService.js';
import { validateReferences, persistReferences, replaceReferences, notifyMentionedUsers, type RawReference } from './referencesService.js';
import { validateTransferOrigin, type TransferOriginInput } from './messageTransferService.js';
import { parsePlanHeader } from './aiRuntime/actionPlanSchemas.js';
import { defaultConversationDeps } from './aiRuntime/conversationDeps.js';
import { errorTag, makeCtx } from './aiRuntime/conversationResult.js';
import { threadNonceAllowed } from './aiRuntime/textDeclaration.js';
import { inGuardedWrite } from './keyRotation/keyRotationService.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import { deleteMessageAndIndex } from './searchIndexCleanup.js';
import { parsePollCreate, pollCreateData, type PollCreateInput } from './polls/pollLogic.js';

/**
 * Messages de salon et MP côté serveur (routes/messages.ts, routes/users.ts, outils de l'agent L15f). Le contenu
 * est E2EE : rien ici ne lit ni n'écrit de texte, seulement des identifiants, des droits et des dates.
 */

/**
 * Suppression d'un message de salon (`DELETE /api/messages/message/:id`) : propriétaire du message (le créateur du
 * webhook pour un message webhook) OU permission `MESSAGE_DELETE` sur le salon. `broadcast` : diffuse
 * `delete-message` au salon comme le socket (outil de l'agent) ; la route HTTP garde son comportement (sans).
 */
export async function deleteThreadMessage(userId: string, messageId: string, options: { broadcast?: boolean } = {}): Promise<ServiceResult<{ id: string; threadId: string }>> {
    const message = await prisma.message.findUnique({ where: { id: messageId }, select: { id: true, threadId: true, senderId: true, isWebhook: true, webhookCreatorId: true } });
    if (!message) return fail(404, 'Message not found');
    // Accès au salon d'abord : un ex-membre (même auteur) ne supprime plus rien, et n'apprend pas si l'objet existe.
    const access = await requireThreadAccess(userId, message.threadId);
    if (!access.ok) return fail(403, 'Forbidden: You do not have permission to delete this message');
    const isOwner = message.isWebhook ? message.webhookCreatorId === userId : message.senderId === userId;
    const perm = await getPermission(userId, { threadId: message.threadId });
    if (!perm || (!isOwner && !perm.permissions['MESSAGE_DELETE'])) return fail(403, 'Forbidden: You do not have permission to delete this message');
    await prisma.$transaction((tx) => deleteMessageAndIndex(tx, message.threadId, messageId));
    if (options.broadcast) io.to(`thread:${message.threadId}`).emit('delete-message', messageId);
    return ok({ id: message.id, threadId: message.threadId });
}

export interface RecentDm { userId: string; lastInteraction: Date }

/**
 * Interlocuteurs de MP de l'utilisateur, du plus récent au plus ancien (`GET /api/users/me/dms/recent`). Aucun
 * groupBy ne groupe par « l'autre participant » (expéditeur ou destinataire selon le sens) : chaque sens est agrégé
 * à part puis fusionné.
 */
export async function listRecentDms(userId: string): Promise<RecentDm[]> {
    const [sent, received] = await Promise.all([
        prisma.dMMessage.groupBy({ by: ['recipientId'], where: { senderId: userId }, _max: { createdAt: true } }),
        prisma.dMMessage.groupBy({ by: ['senderId'], where: { recipientId: userId }, _max: { createdAt: true } }),
    ]);
    const last = new Map<string, Date>();
    for (const { recipientId, _max } of sent) if (_max.createdAt) last.set(recipientId, _max.createdAt);
    for (const { senderId, _max } of received) {
        if (!_max.createdAt) continue;
        const existing = last.get(senderId);
        if (!existing || _max.createdAt > existing) last.set(senderId, _max.createdAt);
    }
    return Array.from(last, ([id, lastInteraction]) => ({ userId: id, lastInteraction }))
        .sort((a, b) => b.lastInteraction.getTime() - a.lastInteraction.getTime());
}

/** Plafond de l'outil `list_recent_dms` (orgs de 1000 membres et plus). */
export const RECENT_DMS_CAP = 100;

/**
 * Outil `list_recent_dms` : interlocuteurs MEMBRES de l'org de la conversation seulement (un MP avec une personne
 * d'une autre org ne se révèle pas dans cette conversation), bornés, avec leur nom (texte de tiers).
 */
export async function listRecentDmsInOrg(userId: string, orgId: string): Promise<ServiceResult<{ dms: Array<{ userId: string; name: string; lastInteraction: string }>; truncated: boolean }>> {
    const member = await prisma.orgMember.findFirst({ where: { organizationId: orgId, userId }, select: { userId: true } });
    if (!member) return fail(403, 'Forbidden');
    const recent = await listRecentDms(userId);
    if (!recent.length) return ok({ dms: [], truncated: false });
    const ids = recent.map((r) => r.userId);
    const members = await prisma.orgMember.findMany({
        where: { organizationId: orgId, userId: { in: ids } },
        select: { userId: true, user: { select: { name: true } } },
    });
    const names = new Map(members.map((m) => [m.userId, m.user?.name ?? '']));
    const inOrg = recent.filter((r) => names.has(r.userId));
    return ok({
        dms: inOrg.slice(0, RECENT_DMS_CAP).map((r) => ({ userId: r.userId, name: names.get(r.userId) ?? '', lastInteraction: r.lastInteraction.toISOString() })),
        truncated: inOrg.length > RECENT_DMS_CAP,
    });
}

/** Garde des outils MP : l'interlocuteur est membre de l'org de la conversation (sinon même refus que la route). */
export async function ensurePeerInOrg(orgId: string, peerId: string): Promise<ServiceResult<null>> {
    const m = await prisma.orgMember.findFirst({ where: { organizationId: orgId, userId: peerId }, select: { userId: true } });
    return m ? ok(null) : fail(403, 'Forbidden');
}

// ---------------------------------------------------------------------------
// Envoi et modification d'un message de salon (socket `send-message` / `edit-message`, canal du runtime L15-rt)
// ---------------------------------------------------------------------------

const senderCache = new LRUCache<string, SenderProfile>({ max: 1000, ttl: 1000 * 60 * 5 });

export type SenderProfile = { id: string; name: string; avatarUrl: string | null | undefined };

/** Profil minimal de l'expéditeur, diffusé à tout le salon avec chaque message (jamais l'e-mail). */
export async function senderProfile(userId: string): Promise<SenderProfile> {
    const cached = senderCache.get(userId);
    if (cached) return cached;
    try {
        const user = await getUserProfile(userId);
        if (!user) return { id: userId, name: 'Utilisateur inconnu', avatarUrl: '' };
        const data = { id: user.id, name: user.name, avatarUrl: user.avatarUrl };
        senderCache.set(userId, data);
        return data;
    } catch (e) {
        console.error('Erreur getUser : ', e);
        return { id: userId, name: 'Utilisateur inconnu', avatarUrl: '' };
    }
}

/** Échec d'un envoi : texte de l'accusé de réception (`error`) et de l'évènement socket `error` (`socketError`). */
export type MessageWriteResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string; socketError: string };
const writeFail = (status: number, error: string, socketError: string): MessageWriteResult<never> => ({ ok: false, status, error, socketError });

export interface SendThreadMessageInput {
    threadId: string;
    content: string;
    iv: string;
    nonce: string;
    replyToId?: string;
    references?: RawReference[];
    transferOrigin?: TransferOriginInput;
    /** `"<planId>/<n>"` (12 §4.2) : même sens que l'en-tête `X-Synco-Plan` ; aucun effet sur les droits. */
    plan?: unknown;
    /** Version de la clé du salon sous laquelle `content` est chiffré (14 §4.2) ; brute (non validée), absent = ancien client. */
    keyVersion?: unknown;
    /** Sondage (brut, validé ici) : `content` en est la question, les libellés sont chiffrés sous la même clé. */
    poll?: unknown;
}

/**
 * Envoi d'un message de salon : copie fidèle de la logique du socket `send-message` (droits d'écriture, lecture
 * seule, message cité du même salon, transfert, diffusion `new-message`, références, notifications), pour le canal
 * du runtime (L15-rt, 04 §4.3 « même service que le socket »). `onCreated` est appelé juste après la création, AVANT
 * la diffusion (place de l'accusé de réception du socket).
 *
 * Le socket `send-message` (websocket/routes/thread.ts) appelle cette fonction, refuse un `iv` m3 d'auteur `rt1:` (`userIvAllowed`) et transmet `plan`.
 */
export async function sendThreadMessage(
    userId: string,
    payload: SendThreadMessageInput,
    onCreated?: (message: Record<string, unknown>) => void,
): Promise<MessageWriteResult<Record<string, unknown>>> {
    // Même règle que la lecture (join-thread) : getPermission({ threadId })
    // n'évaluait que l'organisation, si bien que tout membre de l'org
    // pouvait écrire dans les salons d'espaces auxquels il n'a aucun lien.
    // Le nonce est libre côté expéditeur : jamais un m3/d3 d'auteur non permis (l'app ne les lit que dans `iv`).
    if (!threadNonceAllowed(payload.nonce)) return writeFail(400, 'Format de message refusé.', 'Format de message refusé.');
    const access = await requireThreadAccess(userId, payload.threadId);
    if (!access.ok) return writeFail(403, 'Accès refusé', 'Accès refusé au salon.');
    const perms = access.perm;

    const thread = await prisma.thread.findUnique({
        where: { id: payload.threadId },
        select: { isReadOnly: true, ownerId: true, writersId: true },
    });
    if (!thread) return writeFail(403, 'Accès refusé', 'Accès refusé au salon.');

    if (thread.isReadOnly) {
        const canWrite = thread.ownerId === userId
            || thread.writersId.includes(userId)
            || perms.isOwner
            || perms.permissions['THREAD_MANAGE'];
        if (!canWrite) return writeFail(403, 'Ce salon est en lecture seule', 'Ce salon est en lecture seule.');
    }

    // POST /api/messages refuse l'envoi sans WRITE ; ce chemin (le
    // seul réellement utilisé par synco_app) ne regardait que
    // isReadOnly — un rôle/une surcharge d'espace qui retire WRITE
    // n'avait donc aucun effet (audit QW10).
    if (!perms.permissions['WRITE']) return writeFail(403, "Vous n'avez pas la permission d'écrire ici.", "Vous n'avez pas la permission d'écrire ici.");

    if (payload.replyToId) {
        // Le message cité doit appartenir à CE salon : sans ce
        // contrôle, connaître l'id (cuid) d'un message d'un salon
        // privé tiers suffisait à en obtenir le contenu complet via
        // l'accusé de réception puis l'historique (audit QW10).
        const replied = await prisma.message.findFirst({
            where: { id: payload.replyToId, threadId: payload.threadId },
            select: { id: true },
        });
        if (!replied) return writeFail(404, 'Message cité introuvable.', 'Message cité introuvable.');
    }

    const transferOrigin = await validateTransferOrigin(userId, payload.transferOrigin);

    let poll: PollCreateInput | null = null;
    if (payload.poll !== undefined && payload.poll !== null) {
        const parsedPoll = parsePollCreate(payload.poll);
        if (!parsedPoll.ok) return writeFail(400, parsedPoll.error, parsedPoll.error);
        poll = parsedPoll.data;
    }

    // Rotation des clés (14 §4.2, I1) : garde et écriture dans la même transaction, sous le verrou de ligne du salon ;
    // aucune écriture sous une clé à renouveler ou retirée, même si un retrait ou un commit se glisse entre-temps.
    const written = await inGuardedWrite('thread', payload.threadId, payload.keyVersion, (tx, version) => tx.message.create({
        data: {
            threadId: payload.threadId,
            senderId: userId,
            content: payload.content,
            iv: payload.iv,
            replyToId: payload.replyToId,
            nonce: payload.nonce,
            // null = version 1 (14 §6) : un salon jamais renouvelé n'écrit rien de nouveau.
            keyVersion: version === 1 ? null : version,
            transferId: transferOrigin?.kind === 'thread' ? transferOrigin.id : undefined,
            transferOriginDmMessageId: transferOrigin?.kind === 'dm' ? transferOrigin.id : undefined,
            ...(poll ? { isPoll: true, poll: { create: pollCreateData(poll, userId, version === 1 ? null : version) } } : {}),
        },
        include: {
            replyMessage: {
                include: { sender: { select: { id: true, name: true, avatarUrl: true } } },
            },
        },
    }));
    if (!written.ok) return writeFail(written.status, written.error, written.error);
    const newMessage = written.value;

    const sender = await senderProfile(userId);
    const messageWithSender = {
        id: newMessage.id,
        threadId: newMessage.threadId,
        senderId: newMessage.senderId,
        content: newMessage.content,
        iv: newMessage.iv,
        nonce: newMessage.nonce,
        replyToId: newMessage.replyToId,
        replyMessage: newMessage.replyMessage,
        keyVersion: newMessage.keyVersion,
        isPoll: newMessage.isPoll,
        createdAt: newMessage.createdAt,
        sender,
    };

    onCreated?.(messageWithSender);

    const threadData = await prisma.thread.findUnique({
        where: { id: payload.threadId },
        select: { workspaceId: true, organizationId: true, membersId: true, name: true },
    });

    io.to(`thread:${payload.threadId}`).emit('new-message', messageWithSender);

    let orgId = threadData?.organizationId;
    if (threadData?.workspaceId && !orgId) {
        const space = await prisma.workSpace.findUnique({ where: { id: threadData.workspaceId }, select: { orgId: true } });
        orgId = space?.orgId || null;
    }

    // Plan d'action (12 §4.2, §8.5) : lien message ↔ action, sans effet sur les droits ni sur l'envoi.
    if (orgId) await recordSocketPlanOutput(userId, payload.plan, { id: newMessage.id, threadId: payload.threadId }, orgId);

    let validatedReferences: RawReference[] = [];
    if (orgId && payload.references?.length) {
        const parsedRefs = referencesSidecarSchema.safeParse(payload.references);
        if (parsedRefs.success) {
            validatedReferences = await validateReferences(userId, { orgId, spaceId: threadData?.workspaceId || undefined }, parsedRefs.data);
            await persistReferences({ messageId: newMessage.id }, validatedReferences);
        }
    }

    // threadName voyage à part du message : le client l'affiche dans le
    // toast de notification (nom de l'expéditeur + salon), qui ne doit
    // jamais montrer le contenu du message, chiffré E2EE ou non.
    await emitNewMessageNotif(payload.threadId, messageWithSender, { threadName: threadData?.name });

    // Un membre mentionné reçoit MENTION (via notifyMentionedUsers, qui
    // revérifie son accès au salon) au lieu de MESSAGE, jamais les deux —
    // sinon double notification pour le même envoi.
    const mentionedMemberIds = new Set(validatedReferences.filter(r => r.type === 'user').map(r => r.id));
    if (mentionedMemberIds.size > 0) {
        notifyMentionedUsers({
            senderId: userId,
            scope: { orgId: orgId || '', spaceId: threadData?.workspaceId || undefined, threadId: payload.threadId },
            references: validatedReferences,
            notify: {
                title: `Vous avez été mentionné dans ${threadData?.name}`,
                body: `${sender.name} vous a mentionné`,
                route: orgId
                    ? `/${orgId}/${threadData?.workspaceId || 'home'}/${payload.threadId}?type=text&select=${messageWithSender.id}`
                    : undefined,
                metadata: { senderName: sender.name, senderAvatar: sender.avatarUrl, spaceName: threadData?.name },
            },
        }).catch(err => console.error('[WS] Error notifying mentions', err));
    }

    // Create notification for other members (async, no await to not block WS)
    if (threadData && threadData.membersId.length > 0) {
        const otherMembers = threadData.membersId.filter(id => id !== userId && !mentionedMemberIds.has(id));

        filterUnmutedRecipients(otherMembers, { threadId: payload.threadId, spaceId: threadData.workspaceId })
            .then(recipients => Promise.all(recipients.map(async (memberId) => {
                try {
                    // Les salons vivent sous `/:orgId/:spaceId/:threadId` (ou `/:orgId/home/:threadId`) ;
                    // `orgId` est celui résolu plus haut, jamais threadData.organizationId seul (null pour un
                    // salon d'espace).
                    const notification = await createAndSendNotification({
                        userId: memberId,
                        senderId: userId,
                        type: 'MESSAGE',
                        watchRoom: `thread:${payload.threadId}`,
                        title: `Nouveau message dans ${threadData.name}`,
                        body: `${sender.name} vous a écrit`, // We don't send content to avoid leak
                        data: {
                            threadId: payload.threadId,
                            spaceId: threadData.workspaceId || undefined,
                            orgId: orgId || undefined,
                            route: orgId
                                ? `/${orgId}/${threadData.workspaceId || 'home'}/${payload.threadId}?type=text&select=${messageWithSender.id}`
                                : undefined,
                        },
                        metadata: {
                            senderName: sender.name,
                            senderAvatar: sender.avatarUrl,
                            spaceName: threadData.name,
                        },
                    });

                    if (notification) {
                        io.to(`user:${memberId}`).emit('notification:push', notification);
                    }
                } catch (err) {
                    console.error('[WS] Error sending notification to member', memberId, err);
                }
            })))
            .catch(err => console.error('[WS] Error filtering muted members', err));
    }

    return { ok: true, data: messageWithSender };
}

export interface EditThreadMessageInput {
    id: string;
    content: string;
    iv: string;
    references?: RawReference[];
    plan?: unknown;
    /**
     * `iv` courant attendu (canal du runtime, L15-rt) : l'écriture est conditionnée à cet `iv` (`updateMany`), une
     * révision concurrente déjà écrite fait échouer celle-ci (409) — jamais deux révisions de même `rev`. Absent : sans
     * condition (socket `edit-message`).
     */
    expectedIv?: string | null;
    /** Version de la clé du salon sous laquelle `content` est rechiffré (14 §4.2) ; brute, absent = ancien client. */
    keyVersion?: unknown;
}

/**
 * Modification d'un message de salon, copie de la logique du socket `edit-message` : seul l'expéditeur, encore membre
 * du salon ; diffusion `edit-message`, références ajoutées notifiées. Appelée par le socket `edit-message` (qui refuse un `iv` `rt1:`) et par le canal du runtime (L15-rt).
 */
export async function editThreadMessage(userId: string, payload: EditThreadMessageInput): Promise<MessageWriteResult<{ id: string; threadId: string }>> {
    const { id, content, iv, references } = payload;
    const message = await prisma.message.findUnique({ where: { id } });
    if (!message) return writeFail(404, 'Message non trouvé.', 'Message non trouvé.');
    if (message.senderId !== userId) return writeFail(403, 'Interdit.', 'Interdit.');
    // Un ex-membre réécrivait encore ses anciens messages (audit QA2).
    const editAccess = await requireThreadAccess(userId, message.threadId);
    if (!editAccess.ok) return writeFail(403, 'Interdit.', 'Interdit.');
    const include = {
        sender: { select: { id: true, name: true, avatarUrl: true } },
        reactions: { include: { user: { select: { id: true, name: true, avatarUrl: true } } } },
    } as const;
    // `iv` est chiffré au repos (@encrypted) : un `where` sur lui ne correspond jamais. On compare l'iv déchiffré
    // lu plus haut, puis on écrit sous condition de `updatedAt` (en clair), qui change à chaque écriture.
    if (payload.expectedIv !== undefined && message.iv !== payload.expectedIv) return writeFail(409, 'Message modifié entre-temps.', 'Message modifié entre-temps.');
    // Rotation des clés (14 §4.2, I1) : une modification rechiffre sous la version courante et met `keyVersion` à jour ;
    // garde et écriture dans la même transaction, sous le verrou de ligne du salon.
    const written = await inGuardedWrite('thread', message.threadId, payload.keyVersion, async (tx, version) => {
        const keyVersion = version === 1 ? null : version;
        if (payload.expectedIv !== undefined) {
            const { count } = await tx.message.updateMany({ where: { id, updatedAt: message.updatedAt }, data: { content, iv, edited: true, keyVersion } });
            if (count !== 1) return null;
            return tx.message.findUnique({ where: { id }, include });
        }
        return tx.message.update({ where: { id }, data: { content, iv, edited: true, keyVersion }, include });
    });
    if (!written.ok) return writeFail(written.status, written.error, written.error);
    if (written.value === null) return writeFail(409, 'Message modifié entre-temps.', 'Message modifié entre-temps.');
    const updatedMessage = written.value;

    io.to(`thread:${message.threadId}`).emit('edit-message', updatedMessage);

    const perms = await getPermission(userId, { threadId: message.threadId });
    const needsOrg = (perms && references?.length) || payload.plan !== undefined;
    if (!needsOrg) return { ok: true, data: { id, threadId: message.threadId } };

    const threadData = await prisma.thread.findUnique({
        where: { id: message.threadId },
        select: { workspaceId: true, organizationId: true, name: true },
    });
    const orgId = threadData?.organizationId
        ?? (threadData?.workspaceId ? (await prisma.workSpace.findUnique({ where: { id: threadData.workspaceId }, select: { orgId: true } }))?.orgId : undefined);
    if (orgId) await recordSocketPlanOutput(userId, payload.plan, { id, threadId: message.threadId }, orgId);

    if (perms && references?.length) {
        const parsedRefs = referencesSidecarSchema.safeParse(references);
        if (parsedRefs.success && orgId) {
            const validated = await validateReferences(userId, { orgId, spaceId: threadData?.workspaceId || undefined }, parsedRefs.data);
            const { added } = await replaceReferences({ messageId: id }, validated);
            if (added.some(r => r.type === 'user')) {
                notifyMentionedUsers({
                    senderId: userId,
                    scope: { orgId, spaceId: threadData?.workspaceId || undefined, threadId: message.threadId },
                    references: added,
                    notify: {
                        title: `Vous avez été mentionné dans ${threadData?.name}`,
                        body: `${updatedMessage.sender?.name} vous a mentionné`,
                        route: `/${orgId}/${threadData?.workspaceId || 'home'}/${message.threadId}?type=text&select=${id}`,
                        metadata: { senderName: updatedMessage.sender?.name, senderAvatar: updatedMessage.sender?.avatarUrl, spaceName: threadData?.name },
                    },
                }).catch(err => console.error('[WS] Error notifying mentions on edit', err));
            }
        }
    }
    return { ok: true, data: { id, threadId: message.threadId } };
}

/**
 * Champ facultatif `plan: "<planId>/<n>"` des sockets (12 §4.2) : même sens que `X-Synco-Plan` (§8.5). Enregistre la
 * sortie `{ id }` de l'action d'appareil ; n'altère jamais l'envoi (erreurs journalisées sans contenu).
 */
export async function recordSocketPlanOutput(userId: string, plan: unknown, output: { id: string; threadId?: string; peerId?: string }, orgId: string): Promise<void> {
    const ref = typeof plan === 'string' ? parsePlanHeader(plan) : null;
    if (!ref) return;
    try {
        const ctx = await makeCtx(defaultConversationDeps);
        const { recordDevicePlanOutput } = await import('@/services/aiRuntime/actionPlanExec.js');
        await recordDevicePlanOutput(ctx, userId, ref, output, orgId);
    } catch (error) {
        console.error('[aiRuntime] champ plan du socket ignoré:', errorTag(error));
    }
}

/**
 * Champ `plan` des sockets MP (12 §4.2, `dm.send`, `dm.edit`) : un MP n'a pas d'org ; la sortie n'est enregistrée que
 * si l'interlocuteur est membre de l'org du plan (un plan ne rattache jamais un objet hors de son org).
 */
export async function recordDmPlanOutput(userId: string, plan: unknown, peerId: string, output: { id: string; peerId?: string }): Promise<void> {
    const ref = typeof plan === 'string' ? parsePlanHeader(plan) : null;
    if (!ref) return;
    try {
        const row = await prisma.aiActionPlan.findFirst({ where: { id: ref.planId, userId }, select: { orgId: true } });
        if (!row || !(await prisma.orgMember.findFirst({ where: { organizationId: row.orgId, userId: peerId }, select: { userId: true } }))) return;
        await recordSocketPlanOutput(userId, plan, output, row.orgId);
    } catch (error) {
        console.error('[aiRuntime] champ plan du socket MP ignoré:', errorTag(error));
    }
}

/**
 * Suppression d'un de SES messages privés : logique du socket `dm:delete-message` (expéditeur seulement, diffusion
 * `dm:delete-message` à la conversation), pour l'outil `delete_dm` (appareil seulement, EX-13).
 */
export async function deleteDmMessage(userId: string, dmMessageId: string): Promise<ServiceResult<{ id: string; peerId: string }>> {
    const message = await prisma.dMMessage.findUnique({ where: { id: dmMessageId }, select: { id: true, senderId: true, recipientId: true } });
    if (!message) return fail(404, 'Message non trouvé.');
    if (message.senderId !== userId) return fail(403, 'Interdit.');
    await prisma.dMMessage.delete({ where: { id: dmMessageId } });
    io.to(`dm:${[userId, message.recipientId].sort().join('_')}`).emit('dm:delete-message', dmMessageId);
    return ok({ id: message.id, peerId: message.recipientId });
}

/** Garde des outils MP : le message privé est une conversation de l'utilisateur avec un membre de l'org (sinon 403). */
export async function ensureDmPeerInOrg(orgId: string, userId: string, dmMessageId: string): Promise<ServiceResult<null>> {
    const dm = await prisma.dMMessage.findUnique({ where: { id: dmMessageId }, select: { senderId: true, recipientId: true } });
    if (!dm || (dm.senderId !== userId && dm.recipientId !== userId)) return fail(403, 'Forbidden');
    return ensurePeerInOrg(orgId, dm.senderId === userId ? dm.recipientId : dm.senderId);
}
