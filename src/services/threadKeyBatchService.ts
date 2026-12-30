import { z } from 'zod';
import { signatureB64 } from '@/validators/index.js';
import { prisma } from '@/lib/prisma.js';
import { inGuardedWrite } from '@/services/keyRotation/keyRotationService.js';
import { allowedCopies } from '@/services/keyRotation/newKeyRecipients.js';
import { isPqSealed } from '@/utils/sealFormat.js';
import { fail, ok, type ServiceResult } from '@/services/ai/serviceResult.js';

/**
 * Distribution par lots de la clé d'un salon qui vient d'être créé (POST /api/threads/:threadId/keys).
 *
 * La création (POST /api/threads/{org|space}/:id) porte au plus THREAD_KEYS_BATCH_MAX copies scellées : dans une
 * organisation ou un espace plus grand, le créateur envoie les suivantes ici, par lots de la même taille.
 *
 * Règles (mêmes garanties que bootstrap-e2ee et distribute-thread-keys) :
 *  - seul le créateur du salon (ownerId), qui détient lui-même une copie, distribue par lots ;
 *  - chaque destinataire a accès au salon : membre de l'organisation porteuse, et selon le salon membre de sa
 *    liste (privé) ou de l'espace (public d'espace) ;
 *  - une copie existante n'est jamais remplacée (skipDuplicates) : rejouer un lot après un échec est sans effet
 *    sur ceux qui l'ont déjà reçu ;
 *  - salon public : la création déduit membersId des destinataires de clé, chaque lot y ajoute les siens ;
 *  - garde de rotation (inGuardedWrite) : on ne distribue que la version courante.
 */

/** Plafond d'un lot, et du premier lot porté par la création (createThreadSchema.keys). */
export const THREAD_KEYS_BATCH_MAX = 500;

export const threadKeyBatchSchema = z.object({
    keys: z.array(z.object({
        userId: z.string().min(1).max(64),
        encryptedKey: z.string().min(1).max(8192),
    })).min(1).max(THREAD_KEYS_BATCH_MAX),
    keyVersion: z.number().int().positive().optional(),
    // FC4 §2 : enveloppe optionnelle, partagée par tout le lot comme à la création.
    commitment: z.string().max(200).optional(),
    signature: signatureB64.optional(),
});

export type ThreadKeyBatch = z.infer<typeof threadKeyBatchSchema>;

export async function distributeThreadKeyBatch(
    userId: string,
    threadId: string,
    body: ThreadKeyBatch,
): Promise<ServiceResult<{ count: number; version: number }>> {
    const thread = await prisma.thread.findUnique({
        where: { id: threadId },
        select: {
            ownerId: true,
            isPrivate: true,
            membersId: true,
            organizationId: true,
            workspaceId: true,
            workspace: { select: { orgId: true, membersId: true } },
        },
    });
    // 403 plutôt que 404 : ne pas confirmer l'existence d'un salon à un tiers (cf. requireThreadAccess).
    const orgId = thread?.organizationId ?? thread?.workspace?.orgId;
    if (!thread || !orgId || thread.ownerId !== userId) {
        return fail(403, 'Seul le créateur du salon peut en distribuer la clé par lots.');
    }

    // Le créateur doit toujours être membre de l'org et détenir sa propre copie (il l'a reçue à la création).
    const [callerMember, callerKey] = await Promise.all([
        prisma.orgMember.findFirst({ where: { organizationId: orgId, userId }, select: { userId: true } }),
        prisma.threadKey.findUnique({ where: { threadId_userId: { threadId, userId } }, select: { id: true } }),
    ]);
    if (!callerMember || !callerKey) {
        return fail(403, 'Seul le créateur du salon peut en distribuer la clé par lots.');
    }

    const recipients = body.keys.map((k) => k.userId);
    if (new Set(recipients).size !== recipients.length) return fail(400, 'Un destinataire figure deux fois dans le lot.');

    const inOrg = await prisma.orgMember.count({ where: { organizationId: orgId, userId: { in: recipients } } });
    if (inOrg !== recipients.length) {
        return fail(400, "Un ou plusieurs destinataires ne sont pas membres de l'organisation");
    }
    if (thread.isPrivate) {
        const members = new Set(thread.membersId);
        if (recipients.some((id) => !members.has(id))) return fail(400, 'Un ou plusieurs destinataires ne sont pas membres du salon');
    } else if (thread.workspaceId) {
        const members = new Set(thread.workspace?.membersId ?? []);
        if (recipients.some((id) => !members.has(id))) return fail(400, "Un ou plusieurs destinataires ne sont pas membres de l'espace");
    }

    const written = await inGuardedWrite('thread', threadId, body.keyVersion, async (tx, version) => {
        const created = await tx.threadKey.createMany({
            data: (await allowedCopies(tx, body.keys)).map((k) => ({
                threadId,
                userId: k.userId,
                version,
                encryptedKey: k.encryptedKey,
                pq: isPqSealed(k.encryptedKey),
                creatorId: userId,
                commitment: body.commitment ?? null,
                signature: body.signature ?? null,
            })),
            skipDuplicates: true,
        });
        if (!thread.isPrivate) {
            // Relu sous le verrou de ligne pris par la garde : deux lots concurrents n'ajoutent personne deux fois.
            const current = await tx.thread.findUniqueOrThrow({ where: { id: threadId }, select: { membersId: true } });
            const known = new Set(current.membersId);
            const added = recipients.filter((id) => !known.has(id));
            if (added.length) await tx.thread.update({ where: { id: threadId }, data: { membersId: { push: added } } });
        }
        return created.count;
    });
    if (!written.ok) return fail(written.status, written.error);

    return ok({ count: written.value, version: written.version });
}
