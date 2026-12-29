import type { z } from 'zod';
import type { createThreadSchema } from '@/validators/index.js';
import type { Thread } from '@/types/types.js';
import type { PermissionResult } from '@/utils/getPermission.js';
import parsePrismaThread from '@/utils/parsePrismaThread.js';
import { fail, ok, type ServiceResult } from '@/services/ai/serviceResult.js';
import { V5_REQUIRED_FOR_KEYS, excludedFromNewKeys } from '@/services/keyRotation/newKeyRecipients.js';
import { isPqSealed } from '@/utils/sealFormat.js';

/**
 * Création d'un salon (logique métier de `POST /api/threads/org/:orgId` et
 * `POST /api/threads/space/:spaceId`), partagée par :
 *   - les routes HTTP de l'utilisateur (routes/threads.ts) : `keyCreatorId` = l'appelant ;
 *   - le canal du runtime Synco AI (`POST /api/runtime/v1/e2ee/threads`,
 *     synco_ai_runtime/docs/plan/04 §4.3) : `keyCreatorId` = `rt1:<delegationId>` posé par l'API à
 *     partir de l'autorisation de session (03 §10).
 * Même service = mêmes permissions : l'IA a EXACTEMENT les droits de l'utilisateur (03_securite §4).
 *
 * Les messages d'erreur et les statuts sont ceux des routes historiques (inchangés, testés par
 * threadCreationService.test.ts). Base, permissions et socket sont injectables et chargés
 * PARESSEUSEMENT : le module s'importe sans DATABASE_URL.
 */

export type CreateThreadBody = z.infer<typeof createThreadSchema>;

export type ThreadTarget = { kind: 'org'; orgId: string } | { kind: 'space'; spaceId: string };

export interface ThreadCreator {
    /** Utilisateur au nom duquel le salon est créé (propriétaire, membre d'office). */
    userId: string;
    /**
     * `creatorId` des ThreadKey (FC4 §2) : l'utilisateur authentifié pour la route HTTP,
     * `rt1:<delegationId>` pour le runtime. Jamais lu du corps de la requête.
     */
    keyCreatorId: string;
}

type Db = typeof import('@/lib/prisma.js')['prisma'];

export interface ThreadCreationDeps {
    db(): Promise<Db>;
    getPermission(userId: string, target: { orgId?: string; spaceId?: string }): Promise<PermissionResult | null>;
    isSpaceMember(userId: string, spaceId: string, perm: { isOwner: boolean }): Promise<boolean>;
    /** `thread:created` sur les rooms données. */
    emit(rooms: string[], payload: { orgId: string; thread: Thread }): Promise<void>;
}

export const defaultThreadCreationDeps: ThreadCreationDeps = {
    async db() {
        return (await import('@/lib/prisma.js')).prisma;
    },
    async getPermission(userId, target) {
        return (await import('@/utils/getPermission.js')).default(userId, target);
    },
    async isSpaceMember(userId, spaceId, perm) {
        return (await import('@/utils/access.js')).isSpaceMember(userId, spaceId, perm);
    },
    async emit(rooms, payload) {
        const { io } = await import('@/websocket/ws.js');
        for (const room of rooms) io.to(room).emit('thread:created', payload);
    },
};

const MESSAGES = {
    org: {
        notFound: 'Organization not found',
        forbidden: 'Forbidden: you cannot create threads in this organization',
        privateForbidden: 'Vous ne pouvez pas créer de thread privé ici',
        categoryNotFound: 'Category not found in this organization',
    },
    space: {
        notFound: 'WorkSpace not found',
        forbidden: 'Forbidden: you cannot create threads in this space',
        privateForbidden: 'Vous ne pouvez pas créer de thread privé dans ce space',
        categoryNotFound: 'Category not found in this space',
    },
} as const;

export interface CreatedThread {
    thread: Thread;
    /** Org porteuse (celle de l'espace pour un salon d'espace). */
    orgId: string;
}

export async function createThread(
    creator: ThreadCreator,
    target: ThreadTarget,
    body: CreateThreadBody,
    deps: ThreadCreationDeps = defaultThreadCreationDeps,
): Promise<ServiceResult<CreatedThread>> {
    const db = await deps.db();
    const { userId, keyCreatorId } = creator;
    const { id, name, type, index, categoryId, keys, isReadOnly, writersId, isPrivate, accessMembersId, commitment, signature } = body;
    const msg = MESSAGES[target.kind];

    let orgId: string;
    if (target.kind === 'org') {
        const org = await db.organization.findUnique({ where: { id: target.orgId } });
        if (!org) return fail(404, msg.notFound);
        orgId = target.orgId;

        const perm = await deps.getPermission(userId, { orgId });
        if (!perm || !perm.permissions['THREAD_CREATE']) return fail(403, msg.forbidden);
        if (isPrivate && !perm.permissions['THREAD_CREATE_PRIVATE']) return fail(403, msg.privateForbidden);

        const category = await db.category.findFirst({ where: { id: categoryId, organizationId: orgId } });
        if (!category) return fail(404, msg.categoryNotFound);
    } else {
        const spaceId = target.spaceId;
        const space = await db.workSpace.findUnique({ where: { id: spaceId } });
        if (!space) return fail(404, msg.notFound);
        orgId = space.orgId;

        const perm = await deps.getPermission(userId, { spaceId });
        if (!perm || !perm.permissions['THREAD_CREATE']) return fail(403, msg.forbidden);
        if (isPrivate && !perm.permissions['THREAD_CREATE_PRIVATE']) return fail(403, msg.privateForbidden);
        // THREAD_CREATE est accordé à MEMBER par défaut : sans ce contrôle, tout
        // membre de l'org créait des salons dans un espace restreint (audit QA12).
        if (!(await deps.isSpaceMember(userId, spaceId, perm))) {
            return fail(403, "Unauthorized: vous n'êtes pas membre de cet espace");
        }

        const category = await db.category.findFirst({ where: { id: categoryId, workspaceId: spaceId } });
        if (!category) return fail(404, msg.categoryNotFound);
    }

    let calculatedMembers: string[] = [];
    if (isPrivate) {
        calculatedMembers = accessMembersId || [];
    } else {
        calculatedMembers = keys && keys.length > 0 ? keys.map((k) => k.userId) : [userId];
    }
    if (!calculatedMembers.includes(userId)) calculatedMembers.push(userId);

    // Added members must belong to the carrying organization.
    if (calculatedMembers.length > 0) {
        const validMembers = await db.orgMember.count({
            where: { userId: { in: calculatedMembers }, organizationId: orgId },
        });
        if (validMembers !== calculatedMembers.length) {
            return fail(400, "Un ou plusieurs membres ne font pas partie de l'organisation");
        }
    }

    // Same for ThreadKey recipients (same pattern as C7).
    const keyRecipients: string[] = (keys ?? []).map((k) => k.userId);
    if (keyRecipients.length > 0) {
        const validRecipients = await db.orgMember.count({
            where: { userId: { in: keyRecipients }, organizationId: orgId },
        });
        if (validRecipients !== keyRecipients.length) {
            return fail(400, 'Un ou plusieurs destinataires de clé ne sont pas membres');
        }
    }

    if (id && (await db.thread.findUnique({ where: { id }, select: { id: true } }))) return fail(409, 'Identifiant de salon déjà utilisé');

    // Échéance v5 (D11) : copies des comptes non migrés écartées ; le créateur, lui, doit pouvoir lire son salon.
    const late = await excludedFromNewKeys(db, [userId, ...(keys ?? []).map((k) => k.userId)]);
    if (late.has(userId)) return fail(409, V5_REQUIRED_FOR_KEYS);
    const copies = (keys ?? []).filter((k) => !late.has(k.userId));

    let thread: Awaited<ReturnType<typeof db.thread.create>>;
    try {
        thread = await db.thread.create({
            data: {
                // D19 : identifiant tiré par le client (UUID), déjà lié au scellé de la clé ; sinon cuid du serveur.
                ...(id ? { id } : {}),
                name,
                type,
                index,
                categoryId,
                ownerId: userId,
                membersId: calculatedMembers,
                ...(target.kind === 'org' ? { organizationId: orgId } : { workspaceId: target.spaceId }),
                isReadOnly: isReadOnly || false,
                isPrivate: isPrivate || false,
                writersId: writersId || [],
                // Tous les salons (texte ET vocal) doivent être E2EE — un salon
                // vocal créé sans ThreadKey ne pourrait plus jamais être chiffré.
                e2eeKeys: copies.length > 0 ? {
                    // FC4 §2 : creatorId n'est jamais une valeur du corps de la requête
                    // (l'appelant authentifié, ou rt1:<delegationId> pour le runtime) —
                    // commitment/signature sont partagés par tout le lot (une seule
                    // ThreadKey, un scellé par destinataire).
                    create: copies.map((k) => ({
                        userId: k.userId,
                        encryptedKey: k.encryptedKey,
                        pq: isPqSealed(k.encryptedKey),
                        creatorId: keyCreatorId,
                        commitment: commitment ?? null,
                        signature: signature ?? null,
                    })),
                } : undefined,
            },
        });
    } catch (error) {
        // Même identifiant tiré par deux créations simultanées (D19) : la base tranche.
        if (id && (error as { code?: string })?.code === 'P2002') return fail(409, 'Identifiant de salon déjà utilisé');
        throw error;
    }

    const response: Thread = parsePrismaThread(thread);
    const rooms = response.isPrivate ? response.membersId.map((uid) => `user:${uid}`) : [`org:${orgId}`];
    await deps.emit(rooms, { orgId, thread: response });

    return ok({ thread: response, orgId });
}
