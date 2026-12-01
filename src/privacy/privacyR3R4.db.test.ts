import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type { BuiltEmail } from '@/services/emailBuilder.js';
import { generateExport, getExport, startExport } from './exportService.js';
import type { PrivacyMessenger } from './privacyMessenger.js';
import { accessLogFor, createRequestByAdmin, createRequestByPerson, listOwnRequests, openSubjectFile } from './privacyRequests.js';
import { plainSource, runSizeSnapshot } from './sizeSnapshots.js';
import { studySource } from './sizeStudy.js';

/**
 * R3 et R4 avec la VRAIE base (à lancer APRÈS `prisma db push`) : numéro de demande (autoincrement),
 * champ chiffré, cascade de l'export, export lu avec l'extension de chiffrement, mesure de taille
 * sur le client SANS extension (on mesure le chiffré), isolation entre personnes. Ignoré sans DATABASE_URL.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), in: () => ({ socketsLeave: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('RGPD R3/R4 (avec base)', () => {
    const RUN = `ra-${Date.now()}`;
    const A = `${RUN}-alice`;
    const B = `${RUN}-bob`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    const sent: Array<{ to: string; mail: BuiltEmail }> = [];
    const messenger: PrivacyMessenger = {
        async notify(userId, title, body, data) {
            await prisma.notification.create({ data: { userId, type: 'CUSTOM', title, body, data } });
        },
        async email(to, mail) {
            sent.push({ to, mail });
            return true;
        },
    };
    const deps = () => ({ db: prisma, now: () => new Date(), messenger });
    const measuredAt = new Date(Date.now() + 3_600_000);

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        await prisma.user.createMany({ data: [A, B].map((id) => ({ id, email: `${id}@test.local`, name: id })) });
    }, 60_000);

    afterAll(async () => {
        await prisma.privacyExport.deleteMany({ where: { userId: { in: [A, B] } } });
        await prisma.privacyRequest.deleteMany({ where: { OR: [{ subjectUserId: { in: [A, B] } }, { handledById: RUN }] } });
        await prisma.privacyAdminLog.deleteMany({ where: { actorId: RUN } });
        await prisma.privacySizeSnapshot.deleteMany({ where: { measuredAt } });
        await prisma.notification.deleteMany({ where: { userId: { in: [A, B] } } });
        await prisma.user.deleteMany({ where: { id: { in: [A, B] } } });
        await prisma.$disconnect();
    });

    test('numéro de demande croissant, adresse de contact chiffrée au repos, lisible par le service', async () => {
        const first = await createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'MAIL', subjectEmail: `${RUN}-x@test.local` }, RUN);
        const second = await createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'MAIL', subjectEmail: `${RUN}-y@test.local` }, RUN);
        expect(Number(second.number.slice(2))).toBeGreaterThan(Number(first.number.slice(2)));
        const read = await prisma.privacyRequest.findUnique({ where: { id: first.id } });
        expect(read?.contactEmail).toBe(`${RUN}-x@test.local`);
        const { plainClient } = await import('./plainPrisma.js');
        const stored = await plainClient().privacyRequest.findUnique({ where: { id: first.id }, select: { contactEmail: true } });
        expect(stored?.contactEmail).not.toBe(`${RUN}-x@test.local`);
        expect(stored?.contactEmail).not.toContain(RUN);
    }, 30_000);

    test("une personne ne voit que ses demandes et son historique d'accès", async () => {
        const mine = await createRequestByPerson(deps(), A, 'ACCESS');
        await createRequestByPerson(deps(), B, 'ACCESS');
        expect((await listOwnRequests(prisma, A)).map((request) => request.id)).toEqual([mine.id]);
        await openSubjectFile(deps(), mine.id, 'vérification de la demande d’accès', RUN);
        expect((await accessLogFor(prisma, A)).map((entry) => entry.action)).toEqual(['file_opened']);
        expect(await accessLogFor(prisma, B)).toEqual([]);
        expect(JSON.stringify(await accessLogFor(prisma, A))).not.toContain(RUN);
    }, 30_000);

    test("export : lignes de la personne en clair pour les champs S, rien de l'autre ; cascade avec le compte", async () => {
        await prisma.notification.create({ data: { userId: A, type: 'MESSAGE', title: `${RUN} pour alice`, body: 'b' } });
        await prisma.notification.create({ data: { userId: B, type: 'MESSAGE', title: `${RUN} POUR BOB`, body: 'b' } });
        const { id } = await startExport(deps(), A, null);
        await generateExport(deps(), id);
        const { view, archive } = await getExport(prisma, A, id, { download: true }, new Date());
        expect(view.status).toBe('READY');
        expect(archive).toContain(`${RUN} pour alice`);
        expect(archive).not.toContain('POUR BOB');
        expect(archive).not.toContain(`${B}@test.local`);
        await expect(getExport(prisma, B, id, { download: true }, new Date())).rejects.toThrow('not_found');
        const stored = await (await import('./plainPrisma.js')).plainClient().privacyExport.findUnique({ where: { id }, select: { archive: true } });
        expect(stored?.archive).not.toContain(`${RUN} pour alice`);
        expect((await prisma.privacyExport.findUnique({ where: { id }, select: { downloadedAt: true } }))?.downloadedAt).not.toBeNull();
        // L'export part avec le compte (clé étrangère en cascade).
        await prisma.user.delete({ where: { id: A } });
        expect(await prisma.privacyExport.count({ where: { id } })).toBe(0);
    }, 60_000);

    test('mesure de taille : estimation sans lire de valeur, étude précise sur le client sans extension (valeurs chiffrées)', async () => {
        const { plainClient } = await import('./plainPrisma.js');
        const source = plainSource(plainClient());
        const report = await runSizeSnapshot(prisma, source, measuredAt);
        expect(report.failed).toEqual([]);
        const snapshots = await prisma.privacySizeSnapshot.findMany({ where: { measuredAt } });
        expect(snapshots.length).toBe(report.measured);
        const users = snapshots.find((snapshot) => snapshot.dataTypeId === 'account.profile');
        expect(users?.rows).toBeGreaterThanOrEqual(2);
        expect(Number(users?.estimatedBytes)).toBeGreaterThan(0);
        // Étude précise d'un seul type (le curseur par id et les colonnes mesurées sont vérifiés en vrai).
        const page = await studySource(plainClient()).page('User', 'id', null, 5, ['id', 'email']);
        expect(page.length).toBeGreaterThan(0);
        expect(page.every((row) => typeof row.email === 'string' && !String(row.email).includes('@test.local'))).toBe(true);
    }, 120_000);
});
