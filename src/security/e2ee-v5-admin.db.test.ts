import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';

/** Administration de la migration E2EE v5 (D12, D13) et clé d'équipe du SAV en ML-KEM (D14), contre une vraie base. */
const mails: Array<{ to: string; subject: string; html: string }> = [];
mock.module('@/services/emailService.js', () => ({ sendEmail: async (m: { to: string; subject: string; html: string }) => { mails.push(m); return true; } }));
mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), in: () => ({ socketsLeave: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {}, notifyOrgBanned: () => {}, notifyOrgUnbanned: () => {},
}));
const RUN = `e5adm-${Date.now()}`;
const MOD = `${RUN}-mod`;

const { prisma } = await import('@/lib/prisma.js');
const { SUPER_ADMIN_ID: BOSS } = await import('@/config/admin.config.js');
const { clearTotalsCache } = await import('@/services/e2eeAdminService.js');
const { staffKeySignedBytes } = await import('@/services/supportStaffKeyPolicy.js');

const DAY = 24 * 60 * 60 * 1000;
const opened = (days: number) => { process.env.E2EE_V5 = 'on'; process.env.E2EE_V5_MIGRATION_OPENS_AT = new Date(Date.now() - days * DAY).toISOString(); };
const SAVED = [process.env.E2EE_V5, process.env.E2EE_V5_MIGRATION_OPENS_AT];
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const kem = (s: number) => JSON.stringify({ alg: 'ML-KEM-1024', kty: 'AKP', pub: b64u(ml_kem1024.keygen(new Uint8Array(64).fill(s)).publicKey) });
const dsa = ml_dsa87.keygen(new Uint8Array(32).fill(7));
const dsaPub = JSON.stringify({ alg: 'ML-DSA-87', kty: 'AKP', pub: b64u(dsa.publicKey) });
const RSA = JSON.stringify({ e: 'AQAB', kty: 'RSA', n: 'n'.repeat(120) });
const sign = (version: number, key: string) => Buffer.from(ml_dsa87.sign(staffKeySignedBytes(version, key)!, dsa.secretKey, { context: new TextEncoder().encode('synco-e5-support-staff-key') })).toString('base64');

const run = process.env.DATABASE_URL ? describe : describe.skip;
run('administration de la migration et clé SAV (base)', () => {
    let server: Server;
    let base = '';
    const call = async (method: string, path: string, body?: unknown, user = BOSS) => {
        const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-test-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: r.status, body: await r.json() as any };
    };
    const id = (s: string) => (s === 'boss' ? BOSS : `${RUN}-${s}`);

    beforeAll(async () => {
        const mk = (s: string, data: object) => prisma.user.create({ data: { id: id(s), email: `${id(s)}@test.local`, name: `Élodie ${s} ${RUN}`, ...data } });
        await mk('boss', { pinSalt: 'v4:x', publicKey: kem(1), publicSignKey: dsaPub, e2eeV5At: new Date() });
        await mk('mod', { pinSalt: 'v4:x', publicKey: RSA, publicSignKey: 'ec' });
        await mk('old', { pinSalt: 'v3:x', publicKey: RSA });
        await mk('legacy', { pinSalt: 'abcdef', publicKey: RSA });
        await mk('none', {});
        await prisma.moderatorGrant.create({ data: { userId: MOD, grantedBy: BOSS } });
        const app = express();
        app.use(express.json({ limit: '1mb' }));
        app.use((req: Request, _res: Response, next: NextFunction) => { (req as any).user = { sub: req.header('x-test-user') }; next(); });
        const { adminMiddleware } = await import('@/middleware/adminMiddleware.js');
        app.use('/admin/e2ee', adminMiddleware, (await import('@/routes/adminE2ee.js')).default);
        app.use('/support', (await import('@/routes/support.js')).default);
        await new Promise<void>((ok) => { server = app.listen(0, '127.0.0.1', () => ok()); });
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });
    beforeEach(() => { mails.length = 0; clearTotalsCache(); opened(1); });
    afterAll(async () => {
        server.close();
        if (SAVED[0] === undefined) delete process.env.E2EE_V5; else process.env.E2EE_V5 = SAVED[0];
        if (SAVED[1] === undefined) delete process.env.E2EE_V5_MIGRATION_OPENS_AT; else process.env.E2EE_V5_MIGRATION_OPENS_AT = SAVED[1];
        await prisma.supportStaffKey.deleteMany({ where: { signerId: BOSS } });
        await prisma.moderatorGrant.deleteMany({ where: { userId: MOD } });
        await prisma.user.deleteMany({ where: { OR: [{ id: BOSS }, { id: { startsWith: RUN } }] } });
        await prisma.$disconnect();
    });

    test('réservé aux administrateurs Synco (pas un modérateur)', async () => {
        for (const [m, p] of [['GET', '/overview'], ['GET', '/users'], ['GET', `/users/${id('old')}`], ['POST', `/users/${id('old')}/remind`], ['POST', `/users/${id('old')}/force`], ['DELETE', `/users/${id('old')}/force`]] as const) {
            expect((await call(m, `/admin/e2ee${p}`, undefined, MOD)).status).toBe(403);
        }
    });

    test('totaux, recherche sans accents, filtre par version, aucune clé rendue', async () => {
        const o = (await call('GET', '/admin/e2ee/overview')).body;
        expect(o.open).toBe(true);
        for (const v of ['none', 'legacy', 'v3', 'v4', 'v5']) expect(o.totals[v]).toBeGreaterThanOrEqual(1);
        const all = await call('GET', `/admin/e2ee/users?q=${encodeURIComponent('elodie')}`);
        const mine = all.body.users.filter((u: { id: string }) => u.id === BOSS || u.id.startsWith(RUN));
        expect(Object.fromEntries(mine.map((u: { id: string; version: string }) => [u.id === BOSS ? 'boss' : u.id.slice(RUN.length + 1), u.version]))).toEqual({ boss: 'v5', mod: 'v4', old: 'v3', legacy: 'legacy', none: 'none' });
        expect(JSON.stringify(all.body)).not.toMatch(/pinSalt|publicKey|AQAB/);
        const v3 = await call('GET', `/admin/e2ee/users?q=${RUN}&version=v3`);
        expect(v3.body.users.map((u: { id: string }) => u.id)).toEqual([id('old')]);
        expect((await call('GET', '/admin/e2ee/users?version=v9')).status).toBe(400);
    });

    test('pagination : 25 par page, sans trou ni doublon', async () => {
        await prisma.user.createMany({ data: Array.from({ length: 30 }, (_, i) => ({ id: id(`p${String(i).padStart(2, '0')}`), email: `${id(`p${i}`)}@test.local`, name: `Page ${RUN}` })) });
        const first = (await call('GET', `/admin/e2ee/users?q=${encodeURIComponent(`page ${RUN}`)}`)).body;
        expect(first.users).toHaveLength(25);
        const second = (await call('GET', `/admin/e2ee/users?q=${encodeURIComponent(`page ${RUN}`)}&cursor=${first.next}`)).body;
        expect(second.next).toBeNull();
        expect(new Set([...first.users, ...second.users].map((u: { id: string }) => u.id)).size).toBe(30);
    });

    test('rappeler : notification et e-mail, une fois par 24 h, seulement si utile', async () => {
        const r = await call('POST', `/admin/e2ee/users/${id('old')}/remind`);
        expect(r.status).toBe(200);
        expect(r.body.nextReminderAt).not.toBeNull();
        expect(mails.map((m) => m.to)).toEqual([`${id('old')}@test.local`]);
        expect(mails[0]!.html).toContain('Migrer');
        expect(await prisma.notification.count({ where: { userId: id('old') } })).toBe(1);
        expect((await call('POST', `/admin/e2ee/users/${id('old')}/remind`)).status).toBe(429);
        expect((await call('POST', `/admin/e2ee/users/${BOSS}/remind`)).body.reason).toBe('nothing_to_migrate');
        expect((await call('POST', `/admin/e2ee/users/${id('none')}/remind`)).body.reason).toBe('nothing_to_migrate');
        expect((await call('POST', '/admin/e2ee/users/inconnu/remind')).status).toBe(404);
        delete process.env.E2EE_V5_MIGRATION_OPENS_AT;
        expect((await call('POST', `/admin/e2ee/users/${MOD}/remind`)).body.reason).toBe('migration_closed');
        expect(mails).toHaveLength(1);
    });

    test('forcer puis annuler', async () => {
        expect((await call('POST', `/admin/e2ee/users/${id('old')}/force`)).body.forcedAt).not.toBeNull();
        expect((await call('DELETE', `/admin/e2ee/users/${id('old')}/force`)).body.forcedAt).toBeNull();
    });

    test('clé SAV : signatures renouvelées, version RSA refusée, nouvelle version quand toute l équipe est en v5', async () => {
        const last = (await prisma.supportStaffKey.findFirst({ orderBy: { version: 'desc' } }))?.version ?? 0;
        const v = last + 1;
        await prisma.supportStaffKey.create({ data: { version: v, publicKey: RSA, signature: 'ancienne', signerId: BOSS } });
        expect((await call('PUT', '/support/staff-key/signatures', { signatures: [{ version: v, signature: sign(v + 1, RSA) }] })).status).toBe(400);
        expect((await call('PUT', '/support/staff-key/signatures', { signatures: [{ version: v, signature: sign(v, RSA) }] }, MOD)).status).toBe(403);
        expect((await call('PUT', '/support/staff-key/signatures', { signatures: [{ version: v, signature: sign(v, RSA) }] })).status).toBe(200);

        // Un modérateur en v4 : pas encore ; à l'échéance : oui, sans lui.
        expect((await call('GET', '/support/staff-key')).body.upgradeDue).toBe(false);
        expect((await call('GET', '/support/staff-key', undefined, MOD)).body.upgradeDue).toBeUndefined();
        opened(31);
        expect((await call('GET', '/support/staff-key')).body.upgradeDue).toBe(true);
        expect((await call('POST', '/support/staff-key', { version: v + 1, publicKey: RSA, signature: 'x', shares: [{ userId: BOSS, encryptedPrivateKey: 'v2.a' }] })).body.reason).toBe('v5_required');
        const key = kem(9);
        const made = await call('POST', '/support/staff-key', { version: v + 1, publicKey: key, signature: sign(v + 1, key), shares: [{ userId: BOSS, encryptedPrivateKey: 'v2.a' }, { userId: MOD, encryptedPrivateKey: 'v1.b' }] });
        expect(made.status).toBe(201);
        expect((await prisma.supportStaffKeyShare.findMany({ where: { version: v + 1 } })).map((s) => s.userId)).toEqual([BOSS]);
        expect((await call('GET', '/support/staff-key')).body.upgradeDue).toBe(false);
        expect((await call('GET', '/support/staff-key/missing-shares')).body).toEqual([]);
        // Le modérateur migre : sa copie manque de nouveau, un membre de l'équipe la lui fera.
        await prisma.user.update({ where: { id: MOD }, data: { e2eeV5At: new Date() } });
        expect((await call('GET', '/support/staff-key/missing-shares')).body.map((m: { userId: string }) => m.userId)).toEqual([MOD]);
    });
});
