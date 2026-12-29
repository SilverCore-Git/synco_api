import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import { canonicalEc } from '@/services/e2eeV4Service.js';
import { inGuardedWrite } from '@/services/keyRotation/keyRotationService.js';
import { requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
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
    signature: z.string().min(80).max(200),
});

export type KeyEnvelopeBody = z.infer<typeof keyEnvelopeSchema>;

const RT1 = 'rt1:';

async function envelopeSignedBy(publicSignKey: string | null | undefined, ctx: string, version: number, commitment: string, signature: string): Promise<boolean> {
    const canonical = publicSignKey ? canonicalEc(publicSignKey) : null;
    if (!canonical) return false;
    try {
        const key = await crypto.subtle.importKey('jwk', JSON.parse(canonical), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        return await crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' }, key, Uint8Array.from(Buffer.from(signature, 'base64')),
            new TextEncoder().encode(`synco-key-envelope-v1|${ctx}|${version}|${commitment}`),
        );
    } catch {
        return false;
    }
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
