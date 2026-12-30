import { prisma } from '@/lib/prisma.js';
import parsePrismaThread from '@/utils/parsePrismaThread.js';
import { requireThreadAccess } from '@/utils/access.js';
import { invalidateUserPermissions } from '@/utils/getPermission.js';
import { fileManager } from '@/cdn/FileManager.js';
import { io } from '@/websocket/ws.js';
import { defaultConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx, errorTag } from '@/services/aiRuntime/conversationResult.js';
import { removeEntriesForThread } from '@/services/aiRuntime/delegationService.js';
import { inGuardedWrite, lockThreadRow, purgeRotationRows, requireRotationsLocked, WriteRefused } from '@/services/keyRotation/keyRotationService.js';
import { evictFromCalls } from '@/utils/LiveKit.js';
import { deleteTranscriptDataOfThreads } from '@/services/callTranscripts/callTranscriptCleanup.js';
import { revokeTranscriptAccess } from '@/services/callTranscripts/callTranscriptService.js';
import { revokeBoardAccess } from '@/websocket/board/boardEvents.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import type { Thread } from '@/types/types.js';
import { deleteIndexForThread } from './searchIndexCleanup.js';
import { allowedCopies } from '@/services/keyRotation/newKeyRecipients.js';
import { isPqSealed } from '@/utils/sealFormat.js';

/** Garde des outils IA : le salon doit appartenir à l'org de la conversation (l'identifiant vient du modèle, cf. audit QI8). */
export async function ensureThreadInOrg(orgId: string, threadId: string): Promise<ServiceResult<null>> {
    const thread = await prisma.thread.findFirst({
        where: { id: threadId, OR: [{ organizationId: orgId }, { workspace: { orgId } }] },
        select: { id: true },
    });
    return thread ? ok(null) : fail(404, 'Salon introuvable dans cette organisation.');
}

/** Organisation réelle d'un salon (accueil ou espace). */
async function threadOrgId(thread: { organizationId: string | null; workspaceId: string | null }): Promise<string | null> {
    if (thread.organizationId) return thread.organizationId;
    if (!thread.workspaceId) return null;
    return (await prisma.workSpace.findUnique({ where: { id: thread.workspaceId }, select: { orgId: true } }))?.orgId ?? null;
}

/** Détail d'un salon (GET /threads/:threadId). */
export async function getThread(userId: string, threadId: string): Promise<ServiceResult<Thread>> {
    // membersId seul ne prouvait plus rien après une expulsion (audit QA2).
    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) return fail(404, 'Thread not found');

    const thread = await prisma.thread.findFirst({ where: { id: threadId, membersId: { has: userId } } });
    if (!thread) return fail(404, 'Thread not found');
    return ok(parsePrismaThread(thread));
}

export interface UpdateThreadInput {
    name?: string;
    type?: 'text' | 'vocal';
    index?: number;
    categoryId?: string;
    isReadOnly?: boolean;
    writersId?: string[];
    isPrivate?: boolean;
}

function emitThreadUpdated(orgId: string, thread: Thread): void {
    const payload = { orgId, thread };
    if (thread.isPrivate) {
        thread.membersId.forEach(uid => io.to(`user:${uid}`).emit('thread:updated', payload));
    } else {
        io.to(`org:${orgId}`).emit('thread:updated', payload);
    }
}

/**
 * Modifie un salon (PATCH /threads/:threadId et socket `thread:update`). `expectedOrgId` : l'org annoncée
 * par l'appelant (socket, outil IA), qui doit être celle du salon.
 */
export async function updateThread(
    userId: string,
    threadId: string,
    input: UpdateThreadInput,
    options: { expectedOrgId?: string } = {},
): Promise<ServiceResult<Thread>> {
    const existing = await prisma.thread.findUnique({
        where: { id: threadId },
        select: { organizationId: true, workspaceId: true, ownerId: true, isPrivate: true },
    });
    if (!existing) return fail(404, 'Thread not found');
    if (options.expectedOrgId && (await threadOrgId(existing)) !== options.expectedOrgId) return fail(403, 'Interdit.');

    // Accès réel au salon (privé, espace) avant toute gestion : un porteur
    // de THREAD_MANAGE renommait un salon privé dont il n'était pas membre
    // et en recevait la liste des membres (audit QA13).
    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) return fail(access.status, access.error);
    const perm = access.perm;
    // Le créateur gère toujours son thread ; THREAD_MANAGE porte sur ceux des autres.
    const isThreadOwner = existing.ownerId === userId;
    if (!perm.isOwner && !isThreadOwner && !perm.permissions['THREAD_MANAGE']) {
        return fail(403, 'Forbidden: You do not have permission to update this thread');
    }

    // Changer la confidentialité n'est pas une opération de gestion
    // ordinaire : réservé au propriétaire du salon et de l'organisation
    // (audit P19) ; le rendre privé demande en plus THREAD_CREATE_PRIVATE.
    if (input.isPrivate !== undefined && input.isPrivate !== existing.isPrivate) {
        if (!isThreadOwner && !perm.isOwner) {
            return fail(403, 'Seul le propriétaire du salon peut changer sa confidentialité');
        }
        if (input.isPrivate && !perm.isOwner && !perm.permissions['THREAD_CREATE_PRIVATE']) {
            return fail(403, 'Vous ne pouvez pas rendre ce thread privé');
        }
    }

    // La catégorie doit appartenir au même conteneur que le salon (audit P19).
    if (input.categoryId) {
        const category = await prisma.category.findFirst({
            where: existing.workspaceId
                ? { id: input.categoryId, workspaceId: existing.workspaceId }
                : { id: input.categoryId, organizationId: existing.organizationId ?? undefined },
            select: { id: true },
        });
        if (!category) return fail(400, 'Catégorie invalide pour ce salon');
    }

    const thread = await prisma.thread.update({
        where: { id: threadId },
        data: {
            ...(input.name && { name: input.name }),
            ...(input.type && { type: input.type }),
            ...(input.index !== undefined && { index: input.index }),
            ...(input.categoryId && { categoryId: input.categoryId }),
            ...(input.isReadOnly !== undefined && { isReadOnly: input.isReadOnly }),
            ...(input.isPrivate !== undefined && { isPrivate: input.isPrivate }),
            ...(input.writersId && { writersId: input.writersId }),
        },
    });

    const response = parsePrismaThread(thread);
    const orgIdToEmit = await threadOrgId(thread);
    if (orgIdToEmit) emitThreadUpdated(orgIdToEmit, response);
    return ok(response);
}

/** Supprime un salon et ses messages (DELETE /threads/:threadId et socket `thread:delete`). */
export async function deleteThread(userId: string, threadId: string, options: { expectedOrgId?: string } = {}): Promise<ServiceResult<null>> {
    // Accès réel au salon + surcharges de son espace (audit QA13).
    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) return fail(access.status, access.error);
    const perm = access.perm;

    const thread = await prisma.thread.findUnique({
        where: { id: threadId },
        select: { organizationId: true, workspaceId: true, ownerId: true },
    });

    // Le créateur supprime toujours son thread ; THREAD_DELETE porte sur ceux des autres.
    if (thread && !perm.isOwner && thread.ownerId !== userId && !perm.permissions['THREAD_DELETE']) {
        return fail(403, 'Forbidden: You do not have permission to delete this thread');
    }
    if (!thread) return fail(404, 'Thread not found');
    const orgIdToEmit = await threadOrgId(thread);
    if (options.expectedOrgId && orgIdToEmit !== options.expectedOrgId) return fail(403, 'Interdit.');

    // La cascade supprime les lignes Message et StoredFile, jamais les blobs
    // chiffrés sur disque : fileManager.deleteFile() d'abord.
    const attachments = await prisma.storedFile.findMany({ where: { message: { threadId } }, select: { id: true } });
    for (const file of attachments) {
        await fileManager.deleteFile(file.id).catch(err => console.error('[DELETE /threads] Failed to delete attachment file', file.id, err));
    }

    // Transcriptions d'appel du salon (L19a) : sans sa ThreadKey leurs fichiers sont illisibles, le dossier part avec lui.
    await deleteTranscriptDataOfThreads(prisma, [threadId], (id) => fileManager.deleteFile(id));

    // Index de recherche du salon : `threadId` n'est pas une relation, aucune cascade ne l'efface. Même transaction
    // que le salon : pas d'index orphelin si l'un des deux échoue (lot R7).
    await prisma.$transaction(async (tx) => {
        await tx.thread.delete({ where: { id: threadId } });
        await deleteIndexForThread(tx, threadId);
    });
    // Pas de @relation (14 §9) : ses rotations, copies préparées et maillons partent avec lui.
    await purgeRotationRows('thread', threadId);

    if (orgIdToEmit) io.to(`org:${orgIdToEmit}`).emit('thread:deleted', { threadId, orgId: orgIdToEmit });
    return ok(null);
}

/**
 * Retire l'accès de membres à un salon privé (outil `remove_thread_members`) : même droit que la
 * modification du salon, le propriétaire du salon reste, les clés de salon des retirés sont supprimées.
 */
export async function removeThreadMembers(userId: string, threadId: string, userIds: string[]): Promise<ServiceResult<Thread>> {
    const existing = await prisma.thread.findUnique({
        where: { id: threadId },
        select: { ownerId: true, isPrivate: true, membersId: true, writersId: true },
    });
    if (!existing) return fail(404, 'Thread not found');

    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) return fail(access.status, access.error);
    const perm = access.perm;
    if (!perm.isOwner && existing.ownerId !== userId && !perm.permissions['THREAD_MANAGE']) {
        return fail(403, 'Forbidden: You do not have permission to update this thread');
    }
    // Dans un salon public, l'accès suit celui de l'espace : il n'y a pas d'accès individuel à retirer.
    if (!existing.isPrivate) return fail(400, "Seul l'accès à un salon privé peut être retiré");
    if (userIds.includes(existing.ownerId)) return fail(400, 'Le propriétaire du salon ne peut pas en être retiré');

    const removed = new Set(userIds);
    const thread = await prisma.$transaction(async (tx) => {
        // PC118 : la ligne du salon est verrouillée EN PREMIER, puis version et détenteurs relus sous la transaction et la
        // rotation exigée créée ; un commit concurrent attend ce retrait ou l'a précédé (rotation de la version suivante).
        await lockThreadRow(tx, threadId);
        await requireRotationsLocked(tx, { spaceIds: [], threadIds: [threadId], userIds, reason: 'member_removed' });
        // Relu dans la transaction : un retrait concurrent n'écrase pas l'autre.
        const fresh = await tx.thread.findUnique({ where: { id: threadId }, select: { membersId: true, writersId: true } });
        await tx.threadKey.deleteMany({ where: { threadId, userId: { in: userIds } } });
        // Transcriptions d'appel (L19a, §4.9) : les retirés perdent le droit sur les dossiers de ce salon.
        await revokeTranscriptAccess(tx, [threadId], userIds);
        return tx.thread.update({
            where: { id: threadId },
            data: {
                membersId: (fresh?.membersId ?? []).filter(id => !removed.has(id)),
                writersId: (fresh?.writersId ?? []).filter(id => !removed.has(id)),
            },
        });
    });

    // PC120 : le retiré sort de l'appel en cours du salon (il garde sinon la clé jusqu'à la fin de l'appel).
    void evictFromCalls([threadId], userIds);

    // Synco AI Runtime (03 §8) : l'entrée du salon sort des délégations actives des retirés.
    try {
        await removeEntriesForThread(await makeCtx(defaultConversationDeps), userIds, threadId);
    } catch (error) {
        console.error('[threadsService] entrées de délégation non retirées:', errorTag(error));
    }

    for (const id of userIds) {
        invalidateUserPermissions(id);
        io.in(`user:${id}`).socketsLeave(`thread:${threadId}`);
    }
    void revokeBoardAccess(userIds);
    const response = parsePrismaThread(thread);
    const orgIdToEmit = await threadOrgId(thread);
    if (orgIdToEmit) {
        emitThreadUpdated(orgIdToEmit, response);
        // Les retirés perdent le salon de leur liste : l'event ne leur est plus adressé par la liste des membres.
        for (const id of userIds) io.to(`user:${id}`).emit('thread:deleted', { threadId, orgId: orgIdToEmit });
    }
    return ok(response);
}

export interface AddThreadMembersInput {
    userIds: string[];
    /**
     * Clé du salon scellée pour chaque nouveau membre (étape faite par l'appareil, E2EE) ; enveloppe FC4 facultative.
     * `creatorId` / `envelopeDelegationId` : seulement le canal du runtime (L15-rt, PC109), qui recopie l'enveloppe
     * complète de la ThreadKey de l'utilisateur ; la route `POST /api/threads/:id/members` ne les accepte pas
     * (`creatorId` = l'appelant).
     */
    /** Version de la clé scellée (14 §4.2) ; brute, absent = ancien client. L'ajout est une écriture : refusé pendant une rotation exigée. */
    keyVersion?: unknown;
    keys?: Array<{ userId: string; encryptedKey: string; commitment?: string; signature?: string; creatorId?: string; envelopeDelegationId?: string }>;
}

/**
 * Donne l'accès à un salon privé (POST /threads/:threadId/members, exécutant d'appareil du kind
 * `thread.add_members`). Même droit que la modification du salon ; les nouveaux membres doivent appartenir
 * à l'organisation (et à l'espace du salon). Une clé existante n'est jamais remplacée (audit QW5).
 */
export async function addThreadMembers(userId: string, threadId: string, input: AddThreadMembersInput): Promise<ServiceResult<Thread>> {
    const existing = await prisma.thread.findUnique({
        where: { id: threadId },
        select: { ownerId: true, isPrivate: true, membersId: true, organizationId: true, workspaceId: true, workspace: { select: { orgId: true, membersId: true } } },
    });
    if (!existing) return fail(404, 'Thread not found');

    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) return fail(access.status, access.error);
    const perm = access.perm;
    if (!perm.isOwner && existing.ownerId !== userId && !perm.permissions['THREAD_MANAGE']) {
        return fail(403, 'Forbidden: You do not have permission to update this thread');
    }
    // Dans un salon public, l'accès suit celui de l'espace : il n'y a pas d'accès individuel à donner.
    if (!existing.isPrivate) return fail(400, "Seul l'accès à un salon privé peut être donné");

    // Donner l'accès scelle la clé du salon : seul un membre explicite qui détient déjà sa propre clé peut le
    // faire, sans dérogation pour le propriétaire de l'org (il se serait ajouté pour lire tout l'historique).
    const ownKey = existing.membersId.includes(userId)
        ? await prisma.threadKey.findUnique({ where: { threadId_userId: { threadId, userId } }, select: { commitment: true, signature: true } })
        : null;
    if (!ownKey) return fail(403, "Vous devez être membre de ce salon et en détenir la clé pour y donner l'accès");

    const userIds = [...new Set(input.userIds)];
    if (userIds.includes(userId)) return fail(400, 'Vous ne pouvez pas vous ajouter vous-même à ce salon');
    const keys = input.keys ?? [];
    if (keys.some(k => !userIds.includes(k.userId))) return fail(400, 'Une clé est destinée à un utilisateur hors de la liste');
    // L'enveloppe FC4 de la clé de l'appelant est reprise : obligatoire quand elle en porte une.
    if ((ownKey.commitment || ownKey.signature) && keys.some(k => !k.commitment || !k.signature)) {
        return fail(400, 'Enveloppe FC4 (commitment et signature) obligatoire pour ces clés');
    }

    const orgId = existing.organizationId ?? existing.workspace?.orgId;
    if (!orgId) return fail(500, 'Organisation introuvable pour ce salon.');
    if ((await prisma.orgMember.count({ where: { userId: { in: userIds }, organizationId: orgId } })) !== userIds.length) {
        return fail(400, "Un ou plusieurs membres ne font pas partie de l'organisation");
    }
    if (existing.workspace && userIds.some(id => !existing.workspace!.membersId.includes(id))) {
        return fail(400, "Un ou plusieurs membres ne font pas partie de l'espace");
    }
    if ((await prisma.user.count({ where: { id: { in: userIds }, bannedAt: { not: null } } })) > 0) {
        return fail(400, 'Un ou plusieurs comptes sont suspendus');
    }

    // Rotation des clés (14 §4.2, I1) : garde et écriture dans la même transaction, sous le verrou de ligne du salon. Les clés
    // scellées le sont en version courante, jamais sous une clé à renouveler ; l'appelant doit détenir cette version.
    const written = await inGuardedWrite('thread', threadId, input.keyVersion, async (tx, version) => {
        const mine = await tx.threadKey.findUnique({ where: { threadId_userId: { threadId, userId } }, select: { version: true } });
        if (mine?.version !== version) throw new WriteRefused({ ok: false, status: 409, error: 'key_rotated' });
        const fresh = await tx.thread.findUnique({ where: { id: threadId }, select: { membersId: true } });
        const updated = await tx.thread.update({
            where: { id: threadId },
            data: { membersId: [...new Set([...(fresh?.membersId ?? []), ...userIds])] },
        });
        await tx.threadKey.createMany({
            data: (await allowedCopies(tx, keys)).map(k => ({
                threadId, userId: k.userId, encryptedKey: k.encryptedKey, pq: isPqSealed(k.encryptedKey), version, creatorId: k.creatorId ?? userId,
                commitment: k.commitment ?? null, signature: k.signature ?? null, envelopeDelegationId: k.envelopeDelegationId ?? null,
            })),
            skipDuplicates: true,
        });
        return updated;
    });
    if (!written.ok) return fail(written.status, written.error);
    const thread = written.value;

    userIds.forEach(invalidateUserPermissions);
    const response = parsePrismaThread(thread);
    emitThreadUpdated(orgId, response);
    return ok(response);
}
