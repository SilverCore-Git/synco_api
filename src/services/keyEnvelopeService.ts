import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import { inGuardedWrite } from '@/services/keyRotation/keyRotationService.js';
import { requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { verifyIdentitySignature } from '@/utils/identitySig.js';
import { SIGNATURE_B64_MAX } from '@/validators/index.js';
import { fail, ok, type ServiceResult } from '@/services/ai/serviceResult.js';

/**
 * Enveloppe signée posée APRÈS coup sur les copies d'une clé de salon ou d'espace (FC4 §2).
 *
 * L'enveloppe signe `contexte | version | engagement sur la clé` : elle ne dépend pas du destinataire. Un membre dont
 * l'appareil connaît la clé la signe donc une fois, et elle vaut pour toutes les copies de cette version. Sert aux salons
 * créés sans enveloppe, et aux copies dont le signataire n'est plus vérifiable (parti, ou identité réinitialisée).
 *
 *  - la signature est vérifiée avec la clé de signature ACTUELLE de l'appelant, qui doit détenir une copie ;
 *  - sa propre copie est toujours mise à jour ; celle d'un autre seulement si elle n'a pas d'enveloppe, ou si son
 *    signataire n'est plus vérifiable ET que l'engagement est le même. La clé scellée elle-même n'est jamais touchée ;
 *  - l'API ne peut pas vérifier l'engagement (elle ne connaît pas la clé) : c'est le lecteur qui le compare.
 */
export type EnvelopeKind = 'thread' | 'space';

export const keyEnvelopeSchema = z.object({
    version: z.number().int().positive(),
    commitment: z.string().length(44).regex(/^[A-Za-z0-9+/]+=$/),
    signature: z.string().min(80).max(SIGNATURE_B64_MAX),
});

export type KeyEnvelopeBody = z.infer<typeof keyEnvelopeSchema>;

const RT1 = 'rt1:';

async function envelopeSignedBy(publicSignKey: string | null | undefined, ctx: string, version: number, commitment: string, signature: string): Promise<boolean> {
    if (!publicSignKey) return false;
    return verifyIdentitySignature(publicSignKey, signature, new TextEncoder().encode(`synco-key-envelope-v1|${ctx}|${version}|${commitment}`), 'keyEnvelope');
}

type Db = Pick<typeof prisma, 'user' | 'orgMember' | 'thread' | 'workSpace' | 'threadKey' | 'workspaceKey'>;

async function orgOf(db: Db, kind: EnvelopeKind, ref: string): Promise<string | null> {
    if (kind === 'space') return (await db.workSpace.findUnique({ where: { id: ref }, select: { orgId: true } }))?.orgId ?? null;
    const t = await db.thread.findUnique({ where: { id: ref }, select: { organizationId: true, workspace: { select: { orgId: true } } } });
    return t?.organizationId ?? t?.workspace?.orgId ?? null;
}

const COPY = { id: true, userId: true, creatorId: true, commitment: true, signature: true } as const;
const copiesOf = (db: Db, kind: EnvelopeKind, ref: string, version: number) => (kind === 'thread'
    ? db.threadKey.findMany({ where: { threadId: ref, version }, select: COPY })
    : db.workspaceKey.findMany({ where: { workspaceId: ref, version }, select: COPY }));

/** Clés de signature actuelles des signataires encore membres de l'organisation. */
async function currentSigners(db: Db, orgId: string, ids: string[]): Promise<Map<string, string | null>> {
    if (ids.length === 0) return new Map();
    const members = await db.orgMember.findMany({ where: { organizationId: orgId, userId: { in: ids } }, select: { userId: true } });
    const users = await db.user.findMany({ where: { id: { in: members.map((m) => m.userId) } }, select: { id: true, publicSignKey: true } });
    return new Map(users.map((u) => [u.id, u.publicSignKey]));
}

/** Pose l'enveloppe ; rend les membres dont la copie a été complétée, à prévenir ; l'auteur compris, pour ses autres appareils. */
export async function attestKeyCopies(userId: string, kind: EnvelopeKind, ref: string, body: KeyEnvelopeBody): Promise<ServiceResult<{ signed: number; userIds: string[] }>> {
    const access = kind === 'thread' ? await requireThreadAccess(userId, ref) : await requireSpaceAccess(userId, ref);
    if (!access.ok) return fail(access.status, access.error);
    const ctx = `${kind}:${ref}`;
    const { version, commitment, signature } = body;
    const me = await prisma.user.findUnique({ where: { id: userId }, select: { publicSignKey: true } });
    if (!(await envelopeSignedBy(me?.publicSignKey, ctx, version, commitment, signature))) return fail(400, 'Enveloppe invalide.');

    const written = await inGuardedWrite(kind, ref, version, async (tx) => {
        const copies = await copiesOf(tx as unknown as Db, kind, ref, version);
        if (!copies.some((c) => c.userId === userId)) return null;
        const orgId = await orgOf(tx as unknown as Db, kind, ref);
        if (!orgId) return null;

        const others = copies.filter((c) => c.userId !== userId && !c.creatorId?.startsWith(RT1));
        const signers = await currentSigners(tx as unknown as Db, orgId, [...new Set(others.map((c) => c.creatorId).filter((c): c is string => !!c))]);
        // Une même enveloppe couvre souvent tout un lot : vérifiée une fois.
        const verdicts = new Map<string, Promise<boolean>>();
        const stillVerifiable = (creatorId: string, sig: string) => {
            const slot = `${creatorId}|${sig}`;
            let v = verdicts.get(slot);
            if (!v) verdicts.set(slot, v = envelopeSignedBy(signers.get(creatorId), ctx, version, commitment, sig));
            return v;
        };
        const due: typeof others = [];
        for (const c of others) {
            if (!c.creatorId || !c.commitment || !c.signature) due.push(c);
            else if (c.commitment === commitment && !(await stillVerifiable(c.creatorId, c.signature))) due.push(c);
        }
        const own = copies.filter((c) => c.userId === userId);
        const ownWasUnsigned = own.some((c) => !c.creatorId || !c.commitment || !c.signature);

        const where = { id: { in: [...due, ...own].map((c) => c.id) } };
        const data = { creatorId: userId, commitment, signature };
        const { count } = kind === 'thread'
            ? await tx.threadKey.updateMany({ where, data: { ...data, envelopeResetAt: null, envelopeResetBy: null, envelopeDelegationId: null } })
            : await tx.workspaceKey.updateMany({ where, data });
        return { signed: count, userIds: [...due.map((c) => c.userId), ...(ownWasUnsigned ? [userId] : [])] };
    });
    if (!written.ok) return fail(written.status, written.error);
    if (!written.value) return fail(403, 'Seul un membre qui détient cette clé peut la signer.');
    return ok(written.value);
}

/**
 * Des copies de cette version attendent-elles une enveloppe vérifiable ? Indice donné à un détenteur, qui signe s'il
 * connaît la clé : copie sans enveloppe, ou signée par une personne qui n'est plus dans l'organisation.
 */
export async function copiesNeedEnvelope(kind: EnvelopeKind, ref: string, version: number): Promise<boolean> {
    // `creatorId` nul : écrit à part, une condition NOT l'écarterait.
    const where = { version, OR: [{ creatorId: null }, { NOT: { creatorId: { startsWith: RT1 } } }] };
    const signers = kind === 'thread'
        ? await prisma.threadKey.groupBy({ by: ['creatorId'], where: { ...where, threadId: ref }, _count: { _all: true, signature: true } })
        : await prisma.workspaceKey.groupBy({ by: ['creatorId'], where: { ...where, workspaceId: ref }, _count: { _all: true, signature: true } });
    if (signers.some((s) => !s.creatorId || s._count.signature < s._count._all)) return true;
    const orgId = await orgOf(prisma, kind, ref);
    if (!orgId || signers.length === 0) return false;
    const ids = signers.map((s) => s.creatorId!);
    return (await prisma.orgMember.count({ where: { organizationId: orgId, userId: { in: ids } } })) < ids.length;
}

// ── Clé de conversation (MP) ──────────────────────────────────────────
// Deux participants, pas d'organisation à consulter. Le contexte signé est `dm:<l'autre participant>` : il dépend du
// signataire, et l'engagement avec lui. Deux signataires différents donnent donc deux engagements pour la même clé.

const dmPair = (a: string, b: string) => (a < b ? { userOneId: a, userTwoId: b } : { userOneId: b, userTwoId: a });

/** La copie porte-t-elle une enveloppe que la clé de signature ACTUELLE de son signataire vérifie ? */
async function dmCopySigned(copy: { creatorId: string | null; commitment: string | null; signature: string | null; version: number }, userId: string, peerId: string): Promise<boolean> {
    const { creatorId, commitment, signature, version } = copy;
    if (!creatorId || !commitment || !signature || (creatorId !== userId && creatorId !== peerId)) return false;
    const signer = await prisma.user.findUnique({ where: { id: creatorId }, select: { publicSignKey: true } });
    return envelopeSignedBy(signer?.publicSignKey, `dm:${creatorId === userId ? peerId : userId}`, version, commitment, signature);
}

/** La copie que `userId` détient de la clé courante est-elle signée par une identité actuelle ? */
export async function ownDmKeySigned(userId: string, peerId: string): Promise<boolean> {
    const own = await prisma.dMConversationKey.findFirst({ where: { ...dmPair(userId, peerId), ownerId: userId }, orderBy: { version: 'desc' } });
    return !!own && dmCopySigned(own, userId, peerId);
}

/** Indice pour un appareil qui connaît la clé : une copie de cette version n'a pas d'enveloppe. */
export async function dmCopiesNeedEnvelope(userId: string, peerId: string, version: number): Promise<boolean> {
    return (await prisma.dMConversationKey.count({
        where: { ...dmPair(userId, peerId), version, OR: [{ creatorId: null }, { commitment: null }, { signature: null }] },
    })) > 0;
}

/**
 * Un participant qui connaît la clé la garantit à l'autre et à ses propres appareils. Sa copie est toujours mise à jour ;
 * celle de l'autre seulement si elle n'a pas d'enveloppe, ou si elle portait une ancienne signature de l'appelant pour la
 * même clé. L'enveloppe que l'autre a lui-même signée n'est jamais remplacée.
 */
export async function attestDmKeyCopies(userId: string, peerId: string, body: KeyEnvelopeBody): Promise<ServiceResult<{ signed: number; userIds: string[] }>> {
    const { version, commitment, signature } = body;
    const me = await prisma.user.findUnique({ where: { id: userId }, select: { publicSignKey: true } });
    if (!(await envelopeSignedBy(me?.publicSignKey, `dm:${peerId}`, version, commitment, signature))) return fail(400, 'Enveloppe invalide.');

    const copies = await prisma.dMConversationKey.findMany({ where: { ...dmPair(userId, peerId), version } });
    const own = copies.find((c) => c.ownerId === userId);
    if (!own) return fail(403, 'Seul un participant qui détient cette clé peut la signer.');
    const due = copies.filter((c) => c.ownerId !== userId && (
        !c.creatorId || !c.commitment || !c.signature || (c.creatorId === userId && c.commitment === commitment)));
    const { count } = await prisma.dMConversationKey.updateMany({
        where: { id: { in: [own, ...due].map((c) => c.id) }, version },
        data: { creatorId: userId, commitment, signature },
    });
    return ok({ signed: count, userIds: [userId, ...due.map((c) => c.ownerId)] });
}
