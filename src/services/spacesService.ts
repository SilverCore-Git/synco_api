import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import parsePrismaWorkSpace from '@/utils/parsePrismaWorkSpace.js';
import { requireSpaceAccess } from '@/utils/access.js';
import { revokeSpaceMembership } from './membershipRevocation.js';
import { createAndSendNotification } from './notificationService.js';
import { fileManager } from '@/cdn/FileManager.js';
import { deleteTranscriptDataOfThreads } from '@/services/callTranscripts/callTranscriptCleanup.js';
import { io } from '@/websocket/ws.js';
import { defaultConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx, errorTag } from '@/services/aiRuntime/conversationResult.js';
import { removeEntriesForSpace } from '@/services/aiRuntime/delegationService.js';
import { guardThreadWriteTx, lockSpaceRow, purgeRotationRows, requireRotationsLocked, WriteRefused } from '@/services/keyRotation/keyRotationService.js';
import { evictFromCalls } from '@/utils/LiveKit.js';
import { revokeBoardAccess } from '@/websocket/board/boardEvents.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import { excludedFromNewKeys } from '@/services/keyRotation/newKeyRecipients.js';
import { isPqSealed } from '@/utils/sealFormat.js';

export interface CreateSpaceMetaInput {
    name: string;
    logo?: string;
    membersId?: string[];
}

/** Crée un WorkSpace (métadonnées + catégories par défaut) — ne crée aucun salon à l'intérieur. */
export async function createSpaceMeta(userId: string, orgId: string, input: CreateSpaceMetaInput): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm || !perm.permissions['SPACE_CREATE']) {
        return fail(403, 'Forbidden: you do not have permission to create workspaces');
    }

    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) return fail(404, 'Organization not found');

    // Le créateur doit pouvoir accéder à son propre espace (isSpaceMember ne
    // passe que par membersId ou l'appartenance à l'org) — sans cet ajout,
    // un créateur qui n'est pas owner d'org et n'a pas listé son propre id
    // se retrouvait exclu de l'espace qu'il vient de créer.
    const membersId = Array.from(new Set([...(input.membersId || []), userId]));

    // Même règle que PATCH /:spaceId/members (§3) : un membre assigné à
    // l'espace à la création doit appartenir à l'organisation, sinon un
    // tiers extérieur reçoit l'arborescence de l'espace et les événements
    // temps réel de sa room (audit QA19).
    if (membersId.length > 0) {
        const validSpaceMembers = await prisma.orgMember.count({
            where: { userId: { in: membersId }, organizationId: orgId },
        });
        if (validSpaceMembers !== membersId.length) {
            return fail(400, "Un ou plusieurs membres ne font pas partie de l'organisation");
        }
    }

    const workspace = await prisma.workSpace.create({
        data: {
            orgId,
            name: input.name,
            ownerId: userId,
            membersId,
            logo: input.logo || '',
            categories: {
                create: [
                    { name: 'Salons textuels', index: 0, ownerId: userId, membersId },
                    { name: 'Salons vocaux', index: 1, ownerId: userId, membersId }
                ]
            }
        },
        include: { categories: true }
    });

    return ok(parsePrismaWorkSpace(workspace));
}

export interface UpdateSpaceMetaInput {
    name?: string;
    logo?: string;
}

export async function updateSpaceMeta(userId: string, spaceId: string, input: UpdateSpaceMetaInput): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { spaceId });
    if (!perm || (!perm.isOwner && !perm.permissions['SPACE_MANAGE'])) {
        return fail(403, 'Forbidden: you do not have permission to update this workspace');
    }

    const workspace = await prisma.workSpace.update({
        where: { id: spaceId },
        data: {
            ...(input.name && { name: input.name }),
            ...(input.logo && { logo: input.logo }),
        },
        include: {
            categories: { orderBy: { index: 'asc' } },
            threads: {
                where: { OR: [{ isPrivate: false }, { membersId: { has: userId } }] },
                orderBy: { index: 'asc' },
            },
        },
    });

    return ok(parsePrismaWorkSpace(workspace));
}

/** Un espace avec ses catégories et les salons visibles de l'utilisateur (GET /spaces/:spaceId). */
export async function getSpace(userId: string, spaceId: string): Promise<ServiceResult<any>> {
    // membersId seul ne suffit pas : l'appartenance à l'org est revérifiée
    // (audit QA2 — un ex-membre resté dans membersId relisait l'espace).
    const access = await requireSpaceAccess(userId, spaceId);
    if (!access.ok) return fail(404, 'WorkSpace not found');

    const workspace = await prisma.workSpace.findFirst({
        where: { id: spaceId, membersId: { has: userId } },
        include: {
            categories: { orderBy: { index: 'asc' } },
            threads: {
                where: { OR: [{ isPrivate: false }, { membersId: { has: userId } }] },
                orderBy: { index: 'asc' },
            },
        },
    });
    if (!workspace) return fail(404, 'WorkSpace not found');
    return ok(parsePrismaWorkSpace(workspace));
}

export interface ThreadKeysInput {
    threadId: string;
    keys: Array<{ userId: string; encryptedKey: string }>;
    commitment?: string;
    signature?: string;
    /** Version de la clé scellée (14 §4.2) ; absent = ancien client, accepté seulement sur un salon jamais renouvelé. */
    keyVersion?: number;
}

export interface UpdateSpaceMembersInput {
    membersId: string[];
    /** Retrait : la liste finale est calculée dans la transaction, à partir de la ligne relue (pas d'écrasement concurrent). */
    removeUserIds?: string[];
    keys?: ThreadKeysInput[];
}

/** Remplace la liste des membres d'un espace (PATCH /spaces/:spaceId/members), propriétaire de l'espace seulement. */
export async function updateSpaceMembers(userId: string, spaceId: string, input: UpdateSpaceMembersInput): Promise<ServiceResult<{ membersId: string[] }>> {
    const workspace = await prisma.workSpace.findFirst({ where: { id: spaceId } });
    if (!workspace) return fail(404, 'WorkSpace not found');
    if (workspace.ownerId !== userId) return fail(403, 'Unauthorized');

    const membersId = input.membersId;
    const submittedKeys = input.keys ?? [];

    // 1. Every targeted thread must belong to THIS space. The Zod schema
    //    only validates that threadId is a string, never its scope.
    const submittedThreadIds = [...new Set(submittedKeys.map(t => t.threadId))];
    if (submittedThreadIds.length > 0) {
        const validThreads = await prisma.thread.count({
            where: { id: { in: submittedThreadIds }, workspaceId: spaceId },
        });
        if (validThreads !== submittedThreadIds.length) {
            return fail(403, "Un ou plusieurs salons n'appartiennent pas à cet espace");
        }
    }

    // 2. Every key recipient must be a member of the organization.
    const recipientIds = [...new Set(submittedKeys.flatMap(t => t.keys.map(k => k.userId)))];
    if (recipientIds.length > 0) {
        const validMembers = await prisma.orgMember.count({
            where: { userId: { in: recipientIds }, organizationId: workspace.orgId },
        });
        if (validMembers !== recipientIds.length) {
            return fail(403, "Un ou plusieurs destinataires ne sont pas membres de l'organisation");
        }
    }

    // 3. Same for members assigned to the space itself.
    if (membersId.length > 0) {
        const validSpaceMembers = await prisma.orgMember.count({
            where: { userId: { in: membersId }, organizationId: workspace.orgId },
        });
        if (validSpaceMembers !== membersId.length) {
            return fail(400, "Un ou plusieurs membres ne font pas partie de l'organisation");
        }
    }

    // Un compte banni ne peut pas être ajouté.
    const alreadyIn = new Set(workspace.membersId || []);
    const addedIds = membersId.filter(id => !alreadyIn.has(id));
    if (addedIds.length > 0 && (await prisma.user.count({ where: { id: { in: addedIds }, bannedAt: { not: null } } })) > 0) {
        return fail(400, 'Un ou plusieurs comptes sont suspendus');
    }

    let finalMembers: string[];
    try {
        finalMembers = await prisma.$transaction(async (tx) => {
            // Rotation des clés (14 §4.2, I2) : sceller la clé d'un salon est une écriture. Verrou de ligne (espace puis
            // salons, par identifiant), version du client comparée à la version courante, rotation exigée refusée.
            await lockSpaceRow(tx, spaceId);
            const versions = new Map<string, number>();
            for (const entry of [...submittedKeys].sort((a, b) => a.threadId.localeCompare(b.threadId))) {
                const guard = await guardThreadWriteTx(tx, entry.threadId, entry.keyVersion);
                if (!guard.ok) throw new WriteRefused(guard);
                versions.set(entry.threadId, guard.version);
            }
            let next = membersId;
            if (input.removeUserIds) {
                const fresh = await tx.workSpace.findUnique({ where: { id: spaceId }, select: { membersId: true } });
                const gone = new Set(input.removeUserIds);
                next = (fresh?.membersId ?? []).filter(id => !gone.has(id));
            }
            await tx.workSpace.update({ where: { id: spaceId }, data: { membersId: next } });
            await tx.category.updateMany({ where: { workspaceId: spaceId }, data: { membersId: next } });
            await tx.thread.updateMany({ where: { workspaceId: spaceId, isPrivate: false }, data: { membersId: next } });
            // Création uniquement : une copie existante n'est jamais remplacée
            // (audit QW5, même règle que /key/share et distribute-thread-keys).
            const lateUsers = await excludedFromNewKeys(tx, [...new Set(submittedKeys.flatMap((t) => t.keys.map((k) => k.userId)))]);
            await tx.threadKey.createMany({
                data: submittedKeys.flatMap((threadKeys) =>
                    threadKeys.keys.filter((k) => !lateUsers.has(k.userId)).map((k) => ({
                        version: versions.get(threadKeys.threadId) ?? 1,
                        userId: k.userId,
                        encryptedKey: k.encryptedKey,
                        pq: isPqSealed(k.encryptedKey),
                        threadId: threadKeys.threadId,
                        creatorId: userId,
                        commitment: threadKeys.commitment ?? null,
                        signature: threadKeys.signature ?? null,
                    }))
                ),
                skipDuplicates: true,
            });
            return next;
        });
    } catch (e) {
        if (e instanceof WriteRefused) return fail(e.guard.status, e.guard.error);
        throw e;
    }

    // Les membres retirés perdent tout ce que /leave aurait nettoyé : salons
    // privés, clés de salon et d'espace, rooms WebSocket (audit QW3).
    const nextMemberIds = new Set(finalMembers);
    const removedUserIds = (workspace.membersId || []).filter(
        id => !nextMemberIds.has(id) && id !== workspace.ownerId
    );
    await revokeSpaceMembership(spaceId, removedUserIds);

    // Nouveaux membres uniquement : sans ça, chaque simple réédition de la
    // liste aurait renvoyé une notification "ajouté" à tout le monde.
    const previousMemberIds = new Set(workspace.membersId || []);
    const newlyAddedUserIds = finalMembers.filter(id => !previousMemberIds.has(id) && id !== userId);

    if (newlyAddedUserIds.length > 0) {
        const adder = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, avatarUrl: true } });

        await Promise.all(newlyAddedUserIds.map(async (addedUserId) => {
            try {
                const notification = await createAndSendNotification({
                    userId: addedUserId,
                    senderId: userId,
                    type: 'WORKSPACE_ADDED',
                    title: 'Ajouté à un espace',
                    body: `${adder?.name || 'Quelqu\'un'} vous a ajouté à ${workspace.name}`,
                    data: { spaceId, orgId: workspace.orgId, route: `/${workspace.orgId}/${spaceId}` },
                    metadata: { senderName: adder?.name, senderAvatar: adder?.avatarUrl, spaceName: workspace.name },
                });
                io.to(`user:${addedUserId}`).emit('notification:push', notification);
            } catch (e) {
                console.error('[Spaces] Échec de la notification d\'ajout au workspace:', e);
            }
        }));
    }

    return ok({ membersId: finalMembers });
}

/** Retire des membres d'un espace (outil `remove_space_members`) : même droit que PATCH /members, le propriétaire reste. */
export async function removeSpaceMembers(userId: string, spaceId: string, userIds: string[]): Promise<ServiceResult<{ membersId: string[] }>> {
    const workspace = await prisma.workSpace.findFirst({ where: { id: spaceId } });
    if (!workspace) return fail(404, 'WorkSpace not found');
    if (workspace.ownerId !== userId) return fail(403, 'Unauthorized');
    if (userIds.includes(workspace.ownerId)) return fail(400, "Le propriétaire de l'espace ne peut pas en être retiré");
    return updateSpaceMembers(userId, spaceId, { membersId: [], removeUserIds: userIds });
}

/** L'utilisateur quitte l'espace (POST /spaces/:spaceId/leave). */
export async function leaveSpace(userId: string, spaceId: string): Promise<ServiceResult<{ success: true; membersId: string[] }>> {
    const workspace = await prisma.workSpace.findFirst({ where: { id: spaceId } });
    if (!workspace || !workspace.membersId.includes(userId)) return fail(404, 'WorkSpace not found');

    // Le propriétaire garde un accès total via ownerId (cf. resolvePermission) :
    // le laisser "partir" ne lui retirerait rien et orphelinerait l'espace.
    if (workspace.ownerId === userId) {
        return fail(403, "Le propriétaire ne peut pas quitter son espace, il doit le supprimer.");
    }

    const membersId = workspace.membersId.filter(id => id !== userId);

    // Pas d'opérateur "retirer d'un tableau" côté Prisma : on relit les lignes
    // qui contiennent l'utilisateur et on réécrit leur membersId filtré.
    const [categories, threads] = await Promise.all([
        prisma.category.findMany({ where: { workspaceId: spaceId, membersId: { has: userId } }, select: { id: true, membersId: true } }),
        prisma.thread.findMany({ where: { workspaceId: spaceId, membersId: { has: userId } }, select: { id: true, membersId: true } }),
    ]);

    // Rotation des clés (docs/plan/14 §4.1, départ volontaire ; PC118) : transaction interactive qui verrouille d'abord
    // l'espace et les salons où il détient une copie, crée les rotations exigées, puis retire l'accès et les copies.
    const spaceThreadIds = (await prisma.thread.findMany({ where: { workspaceId: spaceId }, select: { id: true } })).map(t => t.id);
    await prisma.$transaction(async (tx) => {
        await lockSpaceRow(tx, spaceId);
        await requireRotationsLocked(tx, { spaceIds: [spaceId], threadIds: spaceThreadIds, userIds: [userId], reason: 'member_left' });
        const fresh = await tx.workSpace.findUnique({ where: { id: spaceId }, select: { membersId: true } });
        await tx.workSpace.update({ where: { id: spaceId }, data: { membersId: (fresh?.membersId ?? membersId).filter(id => id !== userId) } });
        for (const c of categories) await tx.category.update({ where: { id: c.id }, data: { membersId: c.membersId.filter(id => id !== userId) } });
        const freshThreads = await tx.thread.findMany({ where: { id: { in: threads.map(t => t.id) } }, select: { id: true, membersId: true } });
        for (const t of freshThreads) await tx.thread.update({ where: { id: t.id }, data: { membersId: t.membersId.filter(id => id !== userId) } });
        await tx.threadKey.deleteMany({ where: { userId, thread: { workspaceId: spaceId } } });
        await tx.workspaceKey.deleteMany({ where: { userId, workspaceId: spaceId } });
    }, { timeout: 30_000 });

    // PC120 : il sort des appels en cours des salons de l'espace.
    void evictFromCalls(spaceThreadIds, [userId]);

    // Synco AI Runtime (03 §8) : l'espace et ses salons sortent des délégations actives de l'utilisateur.
    try {
        const spaceThreads = await prisma.thread.findMany({ where: { workspaceId: spaceId }, select: { id: true } });
        await removeEntriesForSpace(await makeCtx(defaultConversationDeps), [userId], spaceId, spaceThreads.map(t => t.id));
    } catch (error) {
        console.error('[spacesService] entrées de délégation non retirées:', errorTag(error));
    }

    // Sortir toutes les sessions de l'utilisateur de la room du space, puis
    // prévenir toute l'org (même room que space:update, cf. websocket/routes/space.ts).
    io.in(`user:${userId}`).socketsLeave(`space:${spaceId}`);
    void revokeBoardAccess([userId]);
    io.to(`org:${workspace.orgId}`).emit('space:updated', {
        orgId: workspace.orgId,
        spaceId,
        data: { name: workspace.name, logo: workspace.logo, members: membersId },
    });

    return ok({ success: true, membersId });
}

/** Supprime un espace et ses salons (DELETE /spaces/:spaceId) ; `deleteFiles` efface aussi ses fichiers et dossiers. */
export async function deleteSpace(userId: string, spaceId: string, options: { deleteFiles?: boolean } = {}): Promise<ServiceResult<null>> {
    const perm = await getPermission(userId, { spaceId });
    if (!perm || (!perm.isOwner && !perm.permissions['SPACE_DELETE'])) {
        return fail(403, 'Forbidden: You do not have permission to delete this workspace');
    }

    // Les pièces jointes des messages des salons de cet espace sont de toute
    // façon condamnées (cascade) : seul fileManager.deleteFile() supprime le
    // blob chiffré sur disque.
    const threadAttachments = await prisma.storedFile.findMany({
        where: { message: { thread: { workspaceId: spaceId } } },
        select: { id: true },
    });
    for (const file of threadAttachments) {
        await fileManager.deleteFile(file.id).catch(err => console.error('[DELETE /spaces] Failed to delete thread attachment file', file.id, err));
    }

    // Transcriptions d'appel des salons de l'espace (L19a) : toujours supprimées avec leurs salons (clés perdues), que
    // `deleteFiles` soit demandé ou non.
    const doomedThreads = await prisma.thread.findMany({ where: { workspaceId: spaceId }, select: { id: true } });
    await deleteTranscriptDataOfThreads(prisma, doomedThreads.map(t => t.id), (id) => fileManager.deleteFile(id));

    // Fichiers et dossiers du gestionnaire de fichiers (WorkSpace -> StoredFile/Folder
    // en onDelete: SetNull) : supprimés seulement sur demande explicite.
    if (options.deleteFiles) {
        const spaceFiles = await prisma.storedFile.findMany({ where: { workspaceId: spaceId }, select: { id: true } });
        for (const file of spaceFiles) {
            await fileManager.deleteFile(file.id).catch(err => console.error('[DELETE /spaces] Failed to delete workspace file', file.id, err));
        }
        await prisma.folder.deleteMany({ where: { workspaceId: spaceId } });
    }

    const spaceThreadRows = await prisma.thread.findMany({ where: { workspaceId: spaceId }, select: { id: true } });
    await prisma.workSpace.delete({ where: { id: spaceId } });
    // Pas de @relation (14 §9) : rotations, copies préparées et maillons de l'espace et de ses salons.
    for (const ref of spaceThreadRows) await purgeRotationRows('thread', ref.id);
    await purgeRotationRows('space', spaceId);
    return ok(null);
}

/** Garde des outils IA : l'espace doit appartenir à l'org de la conversation (l'identifiant vient du modèle, cf. audit QI8). */
export async function ensureSpaceInOrg(orgId: string, spaceId: string): Promise<ServiceResult<null>> {
    const space = await prisma.workSpace.findFirst({ where: { id: spaceId, orgId }, select: { id: true } });
    return space ? ok(null) : fail(404, 'Espace introuvable dans cette organisation.');
}
