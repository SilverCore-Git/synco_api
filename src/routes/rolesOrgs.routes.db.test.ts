import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { seedMembersOrg, wsMock, type MembersFixture } from '@/services/ai/tools/membersTestFixture.js';

/**
 * Non-régression des routes `roles.ts`, `orgs.users.ts` et `orgs.ts` (PATCH) après l'extraction de leur logique
 * dans les services (L15d) : statuts et corps d'erreur inchangés. Ignoré sans DATABASE_URL. Ces tests ont aussi
 * été passés tels quels contre les routes d'avant l'extraction.
 */

wsMock();
mock.module('@/services/emailService.js', () => ({ sendEmail: async () => true }));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('routes rôles, membres, invitations : comportement inchangé', () => {
    let f: MembersFixture;
    let server: Server;
    let baseUrl = '';

    const call = async (user: string, method: string, path: string, body?: unknown) => {
        const res = await fetch(`${baseUrl}${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
    };

    beforeAll(async () => {
        f = await seedMembersOrg('rt');
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next: NextFunction) => {
            const sub = req.header('x-test-user');
            if (sub) Object.assign(req, { user: { sub } });
            next();
        });
        app.use('/api/orgs/users', (await import('./orgs.users.js')).default);
        app.use('/api/orgs', (await import('./orgs.js')).default);
        app.use('/api/orgs', (await import('./roles.js')).default);
        await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    }, 60_000);

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await f.cleanup();
    }, 60_000);

    test('rôles : liste, création, doublon, validation, droits', async () => {
        const { orgId } = f;
        expect((await call(f.m1, 'GET', `/api/orgs/${orgId}/roles`)).status).toBe(200);
        expect((await call(f.outsider, 'GET', `/api/orgs/${orgId}/roles`)).status).toBe(403);
        expect(await call(f.m1, 'POST', `/api/orgs/${orgId}/roles`, { name: 'x' })).toEqual({ status: 403, body: { error: 'Seuls les administrateurs peuvent créer des rôles' } });
        const created = await call(f.owner, 'POST', `/api/orgs/${orgId}/roles`, { name: 'Equipe', color: '#112233', permissions: { VIEW: 'ALLOW' } });
        expect(created.status).toBe(201);
        expect(created.body.name).toBe('Equipe');
        expect((await call(f.owner, 'POST', `/api/orgs/${orgId}/roles`, { name: 'Equipe' })).status).toBe(409);
        const invalid = await call(f.owner, 'POST', `/api/orgs/${orgId}/roles`, { name: '' });
        expect(invalid.status).toBe(400);
        expect(invalid.body.error).toBe('Données invalides');
        // Anti-escalade : le modérateur ne possède pas ORG_AI.
        const escal = await call(f.mod, 'POST', `/api/orgs/${orgId}/roles`, { name: 'Pirate', permissions: { ORG_AI: 'ALLOW' } });
        expect(escal.status).toBe(403);
        expect(escal.body).toEqual({ error: 'Vous ne pouvez pas accorder une permission que vous ne possédez pas', permissions: ['ORG_AI'] });
    });

    test('rôles : modification, OWNER protégé, hiérarchie, réordonnancement, suppression', async () => {
        const { orgId, prisma } = f;
        const role = (await call(f.owner, 'POST', `/api/orgs/${orgId}/roles`, { name: 'Temp' })).body;
        const patched = await call(f.owner, 'PATCH', `/api/orgs/${orgId}/roles/${role.id}`, { name: 'Temp2', permissions: { READ: 'ALLOW' } });
        expect(patched.status).toBe(200);
        expect(patched.body.name).toBe('Temp2');
        expect((await call(f.owner, 'PATCH', `/api/orgs/${orgId}/roles/${await f.systemRole('OWNER')}`, { color: '#000000' })).body).toEqual({ error: 'Le rôle OWNER ne peut pas être modifié' });
        expect((await call(f.mod, 'PATCH', `/api/orgs/${orgId}/roles/${await f.systemRole('ADMIN')}`, { color: '#000000' })).body).toEqual({ error: 'Vous ne pouvez pas modifier un rôle de rang égal ou supérieur au vôtre' });
        expect((await call(f.owner, 'PATCH', `/api/orgs/${orgId}/roles/inconnu`, {})).status).toBe(404);
        expect((await call(f.owner, 'PUT', `/api/orgs/${orgId}/roles/reorder`, { roleIds: [role.id] })).status).toBe(200);
        expect((await prisma.role.findUniqueOrThrow({ where: { id: role.id } })).position).toBe(10);
        expect((await call(f.owner, 'PUT', `/api/orgs/${orgId}/roles/reorder`, { roleIds: 'non' })).status).toBe(400);
        expect((await call(f.owner, 'DELETE', `/api/orgs/${orgId}/roles/${await f.systemRole('MEMBER')}`)).body).toEqual({ error: 'Un rôle système ne peut pas être supprimé' });
        expect((await call(f.owner, 'DELETE', `/api/orgs/${orgId}/roles/${role.id}`)).status).toBe(204);
        expect(await prisma.role.count({ where: { id: role.id } })).toBe(0);
    });

    test('affectation de rôles : liste, ajout, retrait, bornes', async () => {
        const { orgId } = f;
        const member = await f.systemRole('MEMBER');
        const admin = await f.systemRole('ADMIN');
        const list = await call(f.m1, 'GET', `/api/orgs/${orgId}/roles/${member}/members`);
        expect(list.status).toBe(200);
        expect(list.body.map((m: { user: { id: string } }) => m.user.id).sort()).toEqual([f.m1, f.m2].sort());
        expect(JSON.stringify(list.body)).not.toContain('encryptedPrivateKey');
        expect((await call(f.owner, 'GET', `/api/orgs/${orgId}/roles/inconnu/members`)).status).toBe(404);
        expect((await call(f.m1, 'POST', `/api/orgs/${orgId}/roles/${member}/members`, { memberId: f.memberIds[f.m2] })).status).toBe(403);
        expect((await call(f.owner, 'POST', `/api/orgs/${orgId}/roles/${member}/members`, {})).body).toEqual({ error: 'memberId requis' });
        // Un modérateur ne peut pas donner ADMIN (rôle accordant des permissions qu'il n'a pas).
        const denied = await call(f.mod, 'POST', `/api/orgs/${orgId}/roles/${admin}/members`, { memberId: f.memberIds[f.m2] });
        expect(denied.status).toBe(403);
        expect(denied.body.error).toBe('Vous ne pouvez pas assigner un rôle accordant des permissions que vous ne possédez pas');
        expect((await call(f.owner, 'POST', `/api/orgs/${orgId}/roles/${f.modRoleId}/members`, { memberId: f.memberIds[f.m2] })).status).toBe(201);
        expect((await call(f.owner, 'DELETE', `/api/orgs/${orgId}/roles/${f.modRoleId}/members/${f.memberIds[f.m2]}`)).status).toBe(204);
        expect((await call(f.owner, 'DELETE', `/api/orgs/${orgId}/roles/${f.modRoleId}/members/inconnu`)).status).toBe(404);
    });

    test('rôles d’un membre en bloc : tableau exigé, rôle OWNER réservé, hiérarchie', async () => {
        const { orgId } = f;
        const path = (m: string) => `/api/orgs/users/${orgId}/role/${f.memberIds[m]}`;
        expect((await call(f.owner, 'PATCH', path(f.m1), { roleIds: 'x' })).body).toEqual({ error: 'roleIds doit être un tableau' });
        expect((await call(f.m1, 'PATCH', path(f.m2), { roleIds: [] })).status).toBe(403);
        expect((await call(f.mod, 'PATCH', path(f.m1), { roleIds: [await f.systemRole('OWNER')] })).status).toBe(403);
        expect((await call(f.mod, 'PATCH', path(f.admin), { roleIds: [] })).body).toEqual({ error: "Vous ne pouvez pas modifier les rôles d'un membre de rang égal ou supérieur au vôtre" });
        expect((await call(f.owner, 'PATCH', path(f.m2), { roleIds: [await f.systemRole('GUEST')] })).body).toEqual({ success: true });
        expect((await call(f.owner, 'PATCH', path(f.m2), { roleIds: [await f.systemRole('MEMBER')] })).body).toEqual({ success: true });
        expect((await call(f.owner, 'PATCH', path(f.m2), { roleIds: ['inconnu'] })).status).toBe(404);
    });

    test('permissions d’espace : lecture, écriture, droits', async () => {
        const { orgId, prisma } = f;
        const space = await prisma.workSpace.create({ data: { name: 'Esp', orgId, ownerId: f.owner, membersId: [f.owner, f.m1] } });
        const memberRole = await f.systemRole('MEMBER');
        const put = await call(f.owner, 'PUT', `/api/orgs/${orgId}/spaces/${space.id}/permissions`, { overrides: [{ roleId: memberRole, permission: 'THREAD_CREATE', value: 'DENY' }] });
        expect(put.status).toBe(200);
        expect(put.body).toHaveLength(1);
        expect(put.body[0]).toMatchObject({ roleId: memberRole, permission: 'THREAD_CREATE', value: 'DENY' });
        expect((await call(f.m1, 'GET', `/api/orgs/${orgId}/spaces/${space.id}/permissions`)).body).toHaveLength(1);
        expect((await call(f.m2, 'GET', `/api/orgs/${orgId}/spaces/${space.id}/permissions`)).status).toBe(403);
        expect((await call(f.m1, 'PUT', `/api/orgs/${orgId}/spaces/${space.id}/permissions`, { overrides: [] })).status).toBe(403);
        const refused = await call(f.owner, 'PUT', `/api/orgs/${orgId}/spaces/${space.id}/permissions`, { overrides: [{ roleId: memberRole, permission: 'ORG_AI', value: 'ALLOW' }] });
        expect(refused).toEqual({ status: 400, body: { error: 'Ces permissions ne se règlent pas à ce niveau', permissions: ['ORG_AI'] } });
        expect((await call(f.owner, 'PUT', `/api/orgs/${orgId}/spaces/inconnu/permissions`, { overrides: [] })).status).toBe(404);
        const mine = await call(f.m1, 'GET', `/api/orgs/${orgId}/my-permissions`);
        expect(mine.status).toBe(200);
        expect(mine.body.permissions.ORG_AI).toBe(false);
        expect((await call(f.outsider, 'GET', `/api/orgs/${orgId}/my-permissions`)).status).toBe(403);
        await prisma.spacePermission.deleteMany({ where: { spaceId: space.id } });
        await prisma.workSpace.delete({ where: { id: space.id } });
    });

    test('expulsion : droit, soi-même, propriétaire, hiérarchie, succès', async () => {
        const { orgId, prisma } = f;
        const kick = (actor: string, target: string) => call(actor, 'POST', `/api/orgs/users/${orgId}/kick/${f.memberIds[target]}`);
        expect((await kick(f.m1, f.m2)).status).toBe(403);
        expect((await kick(f.mod, f.mod)).body).toEqual({ error: 'Vous ne pouvez pas vous expulser vous-même.' });
        expect((await kick(f.admin, f.owner)).body).toEqual({ error: "Impossible d'expulser le propriétaire de l'organisation." });
        expect((await kick(f.mod, f.admin)).body).toEqual({ error: 'Vous ne pouvez pas expulser un membre de rang égal ou supérieur au vôtre.' });
        expect((await call(f.owner, 'POST', `/api/orgs/users/${orgId}/kick/inconnu`)).status).toBe(404);
        const ok = await kick(f.mod, f.m2);
        expect(ok).toEqual({ status: 200, body: { message: "L'utilisateur a été expulsé avec succès." } });
        expect(await prisma.orgMember.count({ where: { organizationId: orgId, userId: f.m2 } })).toBe(0);
    });

    test('invitations : lien, e-mail, liste, révocation, droits', async () => {
        const { orgId, prisma } = f;
        expect((await call(f.m1, 'POST', '/api/orgs/users/inviteLink/create', { organizationId: orgId })).status).toBe(403);
        const link = await call(f.mod, 'POST', '/api/orgs/users/inviteLink/create', { organizationId: orgId, maxUses: 3, expiresInHours: 2 });
        expect(link.status).toBe(201);
        expect(link.body.maxUses).toBe(3);
        expect(link.body.code).toHaveLength(32);
        expect((await call(f.mod, 'POST', '/api/orgs/users/inviteLink/email', { organizationId: orgId, email: `${f.m1}@test.local` })).status).toBe(409);
        const mail = await call(f.mod, 'POST', '/api/orgs/users/inviteLink/email', { organizationId: orgId, email: 'Nouveau@Test.local' });
        expect(mail.status).toBe(201);
        expect(mail.body.email).toBe('nouveau@test.local');
        expect((await call(f.m1, 'GET', `/api/orgs/users/inviteLink/${orgId}`)).status).toBe(403);
        const list = await call(f.mod, 'GET', `/api/orgs/users/inviteLink/${orgId}`);
        expect(list.status).toBe(200);
        expect(list.body).toHaveLength(2);
        expect((await call(f.m1, 'DELETE', `/api/orgs/users/inviteLink/${link.body.code}`)).status).toBe(403);
        expect((await call(f.mod, 'DELETE', `/api/orgs/users/inviteLink/inconnu`)).status).toBe(404);
        expect((await call(f.mod, 'DELETE', `/api/orgs/users/inviteLink/${link.body.code}`)).status).toBe(204);
        expect(await prisma.orgInvite.count({ where: { organizationId: orgId } })).toBe(1);
    });

    test('organisation : PATCH nom et logo, droits', async () => {
        const { orgId } = f;
        expect((await call(f.m1, 'PATCH', `/api/orgs/${orgId}`, { name: 'Pirate' })).status).toBe(403);
        expect((await call(f.outsider, 'PATCH', `/api/orgs/${orgId}`, { name: 'Pirate' })).status).toBe(403);
        const ok = await call(f.owner, 'PATCH', `/api/orgs/${orgId}`, { name: 'Renommée', logo: 'https://exemple.test/logo.png' });
        expect(ok.status).toBe(200);
        expect(ok.body.name).toBe('Renommée');
        expect(ok.body.logo).toBe('https://exemple.test/logo.png');
    });
});
