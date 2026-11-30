import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Services réels appelés par le canal du runtime (L15-rt, relecture M1 et PC109), contre une vraie base. Ignoré sans
 * DATABASE_URL. Données sous un préfixe unique, supprimées à la fin.
 *   - `editThreadMessage` avec `expectedIv` : écriture conditionnée à l'`iv` courant (`updateMany`), 409 sinon ;
 *   - `addThreadMembers` : `creatorId` / `envelopeDelegationId` fournis (enveloppe FC4 recopiée) gardés tels quels ;
 *     sans eux, `creatorId` = l'appelant (route `POST /api/threads/:id/members` inchangée).
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('canal du runtime : services réels de modification et d’ajout de membres', () => {
    const RUN = `l15rt-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OWN = `${RUN}-own`;
    const MEM = `${RUN}-mem`;
    const GST = `${RUN}-gst`;
    const SPACE = `${RUN}-space`;
    const CAT = `${RUN}-cat`;
    const PRIV = `${RUN}-priv`;
    const DELEG = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
    let prisma: typeof import('@/lib/prisma.js').prisma;

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        for (const id of [OWN, MEM, GST]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWN, name: ORG } });
        for (const [userId, role] of [[OWN, 'OWNER'], [MEM, 'MEMBER'], [GST, 'MEMBER']] as const) {
            await prisma.orgMember.create({ data: { organizationId: ORG, userId, role } });
        }
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'Espace', ownerId: OWN, membersId: [OWN, MEM, GST] } });
        await prisma.category.create({ data: { id: CAT, index: 0, name: 'Cat', workspaceId: SPACE, ownerId: OWN, membersId: [OWN, MEM, GST] } });
        await prisma.thread.create({ data: { id: PRIV, categoryId: CAT, index: 0, name: 'Privé', isPrivate: true, workspaceId: SPACE, ownerId: OWN, membersId: [OWN] } });
        // Clé de l'appelant signée par un AUTRE créateur (le runtime, `rt1:<d>`).
        await prisma.threadKey.create({
            data: { threadId: PRIV, userId: OWN, encryptedKey: 'k', creatorId: `rt1:${DELEG}`, commitment: 'Y29tbWl0', signature: 'c2ln', envelopeDelegationId: DELEG },
        });
    });

    afterAll(async () => {
        await prisma.message.deleteMany({ where: { threadId: PRIV } });
        await prisma.threadKey.deleteMany({ where: { threadId: PRIV } });
        await prisma.thread.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workSpace.deleteMany({ where: { orgId: ORG } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: { in: [OWN, MEM, GST] } } });
        await prisma.$disconnect();
    });

    test('editThreadMessage + expectedIv : iv courant → écrit ; iv périmé (révision concurrente) → 409, rien n’est écrit', async () => {
        const { editThreadMessage } = await import('./messagesService.js');
        const msg = await prisma.message.create({ data: { threadId: PRIV, senderId: OWN, content: 'v0', nonce: 'n', iv: 'iv-0' } });
        const first = await editThreadMessage(OWN, { id: msg.id, content: 'v1', iv: 'iv-1', expectedIv: 'iv-0' });
        expect(first.ok).toBe(true);
        // Même révision de départ : la seconde écriture perd la course.
        const second = await editThreadMessage(OWN, { id: msg.id, content: 'v1-bis', iv: 'iv-1-bis', expectedIv: 'iv-0' });
        expect(second.ok ? 0 : second.status).toBe(409);
        const row = await prisma.message.findUniqueOrThrow({ where: { id: msg.id } });
        expect({ content: row.content, iv: row.iv, edited: row.edited }).toEqual({ content: 'v1', iv: 'iv-1', edited: true });
    });

    test('addThreadMembers : creatorId fourni (enveloppe recopiée) gardé ; sans lui, creatorId = l’appelant', async () => {
        const { addThreadMembers } = await import('./threadsService.js');
        const copied = await addThreadMembers(OWN, PRIV, {
            userIds: [MEM],
            keys: [{ userId: MEM, encryptedKey: 'k-mem', creatorId: `rt1:${DELEG}`, commitment: 'Y29tbWl0', signature: 'c2ln', envelopeDelegationId: DELEG }],
        });
        expect(copied.ok).toBe(true);
        const mem = await prisma.threadKey.findUniqueOrThrow({ where: { threadId_userId: { threadId: PRIV, userId: MEM } } });
        expect({ creatorId: mem.creatorId, commitment: mem.commitment, signature: mem.signature, envelopeDelegationId: mem.envelopeDelegationId })
            .toEqual({ creatorId: `rt1:${DELEG}`, commitment: 'Y29tbWl0', signature: 'c2ln', envelopeDelegationId: DELEG });

        const plain = await addThreadMembers(OWN, PRIV, { userIds: [GST], keys: [{ userId: GST, encryptedKey: 'k-gst', commitment: 'Yw==', signature: 'cw==' }] });
        expect(plain.ok).toBe(true);
        const gst = await prisma.threadKey.findUniqueOrThrow({ where: { threadId_userId: { threadId: PRIV, userId: GST } } });
        expect({ creatorId: gst.creatorId, envelopeDelegationId: gst.envelopeDelegationId }).toEqual({ creatorId: OWN, envelopeDelegationId: null });
    });
});
