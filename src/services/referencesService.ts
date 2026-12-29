import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { canAccessTaskScope, requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { canAccessStoredFile, canAccessFolder } from '@/cdn/fileAccess.js';
import { io } from '@/websocket/ws.js';
import { createAndSendNotification, dmRoomOf } from './notificationService.js';
import type { ReferenceTargetType } from '@prisma/client';

export interface RawReference {
    type: 'user' | 'thread' | 'task' | 'file' | 'folder' | 'role';
    id: string;
}

const TARGET_TYPE_MAP: Record<RawReference['type'], ReferenceTargetType> = {
    user: 'USER',
    thread: 'THREAD',
    task: 'TASK',
    file: 'FILE',
    folder: 'FOLDER',
    role: 'ROLE',
};

/**
 * Un token <@:id>/<#:id>/<task:id>/<file:id> extrait côté client d'un
 * contenu qui restera chiffré côté serveur (E2EE) — on ne peut donc jamais
 * vérifier que la référence correspond réellement à ce que dit le ciphertext,
 * seulement que la cible existe, appartient à la même org que la source, et
 * que l'émetteur y a accès. Une entrée invalide est juste écartée, jamais
 * bloquante (l'envoi du message est déjà commis côté client).
 */
export async function validateReferences(
    senderId: string,
    scope: { orgId: string; spaceId?: string },
    raw: RawReference[]
): Promise<RawReference[]> {
    const seen = new Set<string>();
    const deduped = raw.filter(r => {
        const key = `${r.type}:${r.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });

    const results = await Promise.all(deduped.map(async (ref): Promise<RawReference | null> => {
        switch (ref.type) {
            case 'user': {
                const member = await prisma.orgMember.findUnique({
                    where: { organizationId_userId: { organizationId: scope.orgId, userId: ref.id } },
                });
                return member ? ref : null;
            }
            case 'thread': {
                const thread = await prisma.thread.findUnique({
                    where: { id: ref.id },
                    select: { organizationId: true, workspace: { select: { orgId: true } } },
                });
                const threadOrgId = thread?.organizationId ?? thread?.workspace?.orgId;
                if (!thread || threadOrgId !== scope.orgId) return null;
                // Accès réel au salon (privé, espace), pas seulement à l'org
                // (audit QA9).
                return (await requireThreadAccess(senderId, ref.id)).ok ? ref : null;
            }
            case 'task': {
                const task = await prisma.task.findUnique({
                    where: { id: ref.id },
                    select: { organizationId: true, spaceId: true },
                });
                if (!task || task.organizationId !== scope.orgId) return null;
                return (await canAccessTaskScope(senderId, scope.orgId, task.spaceId)) ? ref : null;
            }
            case 'file': {
                const file = await prisma.storedFile.findUnique({
                    where: { id: ref.id },
                    select: { id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, threadId: true, taskId: true, folderId: true },
                });
                if (!file || file.orgId !== scope.orgId) return null;
                return (await canAccessStoredFile(senderId, file, 'READ')) ? ref : null;
            }
            case 'folder': {
                const folder = await prisma.folder.findUnique({
                    where: { id: ref.id },
                    select: { id: true, ownerId: true, orgId: true, workspaceId: true },
                });
                if (!folder || folder.orgId !== scope.orgId) return null;
                return (await canAccessFolder(senderId, folder, 'READ')) ? ref : null;
            }
            case 'role': {
                // Un rôle n'est pas une ressource privée avec sa propre ACL
                // (contrairement à thread/task/file) : n'importe quel
                // membre de l'org peut référencer n'importe quel rôle de
                // son org, exactement comme pour 'user' ci-dessus — pas de
                // getPermission ici, juste la vérification d'org.
                const role = await prisma.role.findUnique({
                    where: { id: ref.id },
                    select: { orgId: true },
                });
                if (!role || role.orgId !== scope.orgId) return null;
                return ref;
            }
            default:
                return null;
        }
    }));

    return results.filter((r): r is RawReference => r !== null);
}

type ReferenceSource = { messageId?: string; dmMessageId?: string; taskId?: string };

function sourceWhere(source: ReferenceSource) {
    if (source.messageId) return { sourceMessageId: source.messageId };
    if (source.dmMessageId) return { sourceDmMessageId: source.dmMessageId };
    if (source.taskId) return { sourceTaskId: source.taskId };
    throw new Error('referencesService: exactly one source id is required');
}

/** Persiste les références validées pour une source neuve (première création). */
export async function persistReferences(source: ReferenceSource, references: RawReference[]): Promise<void> {
    if (references.length === 0) return;
    await prisma.messageReference.createMany({
        data: references.map(r => ({
            ...sourceWhere(source),
            targetType: TARGET_TYPE_MAP[r.type],
            targetId: r.id,
        })),
    });
}

/**
 * Remplace les références d'une source déjà existante (édition d'un message
 * ou d'une tâche) — renvoie celles qui n'existaient pas avant, pour que
 * l'appelant ne renotifie pas un utilisateur déjà mentionné avant l'édition.
 */
export async function replaceReferences(source: ReferenceSource, references: RawReference[]): Promise<{ added: RawReference[] }> {
    const where = sourceWhere(source);
    const existing = await prisma.messageReference.findMany({ where, select: { targetType: true, targetId: true } });
    const existingKeys = new Set(existing.map(e => `${e.targetType}:${e.targetId}`));

    await prisma.messageReference.deleteMany({ where });
    await persistReferences(source, references);

    const added = references.filter(r => !existingKeys.has(`${TARGET_TYPE_MAP[r.type]}:${r.id}`));
    return { added };
}

interface NotifyMentionsArgs {
    senderId: string;
    scope: { orgId: string; spaceId?: string; threadId?: string; dmParticipantIds?: string[] };
    references: RawReference[];
    notify: { title: string; body: string; route?: string; metadata?: Record<string, unknown> };
}

/**
 * Envoie NotificationType.MENTION aux users référencés — jamais à
 * l'émetteur, et seulement à ceux qui ont effectivement accès à la source
 * (sinon on notifierait quelqu'un de l'existence d'un salon/DM/tâche privé
 * rien qu'en le taguant).
 */
export async function notifyMentionedUsers(args: NotifyMentionsArgs): Promise<void> {
    const directUserIds = args.references
        .filter(r => r.type === 'user')
        .map(r => r.id);

    const roleIds = args.references
        .filter(r => r.type === 'role')
        .map(r => r.id);

    let roleExpandedUserIds: string[] = [];
    if (roleIds.length > 0) {
        // Un <role:id> mentionné notifie tous les membres qui portent ce
        // rôle — on repasse par MemberRole -> OrgMember pour retrouver les
        // userId, scopé à l'org de la source (un rôle appartient à une org,
        // pas à un membre en particulier).
        const memberRoles = await prisma.memberRole.findMany({
            where: {
                roleId: { in: roleIds },
                member: { organizationId: args.scope.orgId },
            },
            select: { member: { select: { userId: true } } },
        });
        roleExpandedUserIds = memberRoles.map(mr => mr.member.userId);
    }

    // Dédupe (un user peut être @mentionné directement ET couvert par un
    // rôle mentionné dans le même message) et on exclut toujours l'émetteur.
    const mentionedUserIds = Array.from(new Set([...directUserIds, ...roleExpandedUserIds]))
        .filter(userId => userId !== args.senderId);
    if (mentionedUserIds.length === 0) return;

    await Promise.all(mentionedUserIds.map(async (userId) => {
        let hasAccess: boolean;
        if (args.scope.dmParticipantIds) {
            hasAccess = args.scope.dmParticipantIds.includes(userId);
        } else if (args.scope.threadId) {
            // Un @rôle dans un salon privé notifiait tous les porteurs du rôle
            // avec le nom du salon (audit QA9).
            hasAccess = (await requireThreadAccess(userId, args.scope.threadId)).ok;
        } else if (args.scope.spaceId) {
            hasAccess = (await requireSpaceAccess(userId, args.scope.spaceId)).ok;
        } else {
            hasAccess = (await getPermission(userId, { orgId: args.scope.orgId })) !== null;
        }
        if (!hasAccess) return;

        try {
            const notification = await createAndSendNotification({
                userId,
                senderId: args.senderId,
                type: 'MENTION',
                watchRoom: args.scope.threadId
                    ? `thread:${args.scope.threadId}`
                    : args.scope.dmParticipantIds?.length === 2
                        ? dmRoomOf(args.scope.dmParticipantIds[0], args.scope.dmParticipantIds[1])
                        : undefined,
                title: args.notify.title,
                body: args.notify.body,
                data: {
                    orgId: args.scope.orgId,
                    spaceId: args.scope.spaceId,
                    route: args.notify.route,
                },
                metadata: args.notify.metadata,
            });
            io.to(`user:${userId}`).emit('notification:push', notification);
        } catch (err) {
            console.error('[referencesService] Failed to notify mention for user', userId, err);
        }
    }));
}
