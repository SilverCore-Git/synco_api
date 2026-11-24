import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { seedMembersOrg, startRoutes, wsMock, type MembersFixture } from './membersTestFixture.js';
import { registryProblems, toolRegistry, getToolSpec } from '../toolRegistry.js';
import { buildToolManifest } from '../toolManifest.js';
import { isSensitiveRisk } from '../toolSpec.js';

/**
 * Outils du domaine `members` (L15d), contre une vraie base. Ignoré sans DATABASE_URL.
 * Chaque outil mutant : sans la permission, il échoue comme la route ; `tool_forbidden_grant` ; bornes.
 */

wsMock();
const sent: string[] = [];
mock.module('@/services/emailService.js', () => ({ sendEmail: async ({ to }: { to: string }) => { sent.push(to); return true; } }));

const MEMBERS_TOOLS = toolRegistry.filter((t) => t.domain === 'members');
const MUTATING = ['update_org', 'remove_member', 'create_org_invite_link', 'send_org_invite_email', 'revoke_org_invite', 'create_role', 'update_role',
    'reorder_roles', 'delete_role', 'add_role_member', 'remove_role_member', 'set_member_role', 'set_permissions'];

describe('registre du domaine members', () => {
    test('chargement sans erreur, manifeste généré, aucun outil exclu', () => {
        expect(registryProblems(toolRegistry)).toEqual([]);
        const manifest = buildToolManifest(toolRegistry).filter((e) => e.domain === 'members');
        expect(manifest.length).toBe(MEMBERS_TOOLS.length);
        const names = MEMBERS_TOOLS.map((t) => t.name);
        for (const excluded of ['update_org_config', 'create_org', 'delete_org', 'delete_account', 'set_platform_role', 'accept_org_invite']) expect(names).not.toContain(excluded);
    });

    test('risques et politiques du catalogue §3.9 ; sensibles jamais auto', () => {
        const expected: Record<string, [string, string]> = {
            list_members: ['R0', 'auto'], get_member: ['R0', 'auto'], get_org: ['R0', 'auto'], list_my_orgs: ['R0', 'auto'], list_org_invites: ['R0', 'auto'],
            list_roles: ['R0', 'auto'], list_role_members: ['R0', 'auto'], get_my_permissions: ['R0', 'auto'], get_permissions: ['R0', 'auto'],
            update_org: ['R2', 'ask'], remove_member: ['R3', 'ask'], create_org_invite_link: ['R4', 'ask'], send_org_invite_email: ['R4', 'ask'],
            revoke_org_invite: ['R3', 'ask'], create_role: ['RP', 'ask'], update_role: ['RP', 'ask'], reorder_roles: ['RP', 'ask'], delete_role: ['R3', 'ask'],
            add_role_member: ['RP', 'ask'], remove_role_member: ['RP', 'ask'], set_member_role: ['RP', 'ask'], set_permissions: ['RP', 'ask'],
        };
        expect(MEMBERS_TOOLS.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort());
        for (const t of MEMBERS_TOOLS) {
            expect([t.risk as string, t.defaultPolicy as string]).toEqual(expected[t.name]!);
            expect(t.mutating).toBe(t.risk !== 'R0');
            if (isSensitiveRisk(t.risk)) expect(t.sensitiveAutoAllowed).toBeUndefined();
            expect(t.thirdPartyText && !t.untrusted).toBe(false);
        }
    });
});

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('outils members', () => {
    let f: MembersFixture;
    let api: Awaited<ReturnType<typeof startRoutes>>;
    const bulk: string[] = [];

    const exec = async (name: string, userId: string, args: Record<string, unknown> = {}) => {
        const spec = getToolSpec(name)!;
        return spec.execute!({ orgId: f.orgId, userId, args: spec.parameters.parse(args) });
    };
    const failure = (r: { ok: boolean }) => r as { ok: false; status: number; error: string };

    beforeAll(async () => {
        f = await seedMembersOrg('mt');
        api = await startRoutes();
        const ids = Array.from({ length: 130 }, (_, i) => `${f.orgId}-b${String(i).padStart(3, '0')}`);
        await f.prisma.user.createMany({ data: ids.map((id, i) => ({ id, email: `${id}@test.local`, name: i < 3 ? `Zoé ${i}` : `Bulk ${i}`, pseudo: `${id}-p` })) });
        await f.prisma.orgMember.createMany({ data: ids.map((userId) => ({ organizationId: f.orgId, userId, role: 'MEMBER' })) });
        bulk.push(...ids);
    }, 120_000);

    afterAll(async () => {
        await api.close();
        await f.prisma.user.deleteMany({ where: { id: { in: bulk } } });
        await f.cleanup();
    }, 120_000);

    test('sans la permission, chaque outil mutant échoue comme la route (même statut, même message)', async () => {
        const { orgId } = f;
        const space = await f.prisma.workSpace.create({ data: { name: 'Esp', orgId, ownerId: f.owner, membersId: [f.owner, f.m1] } });
        const invite = await f.prisma.orgInvite.create({ data: { code: `${orgId}-code`, organizationId: orgId, creatorId: f.owner, expiresAt: new Date(Date.now() + 3_600_000) } });
        const memberRole = await f.systemRole('MEMBER');
        const cases: Array<[string, Record<string, unknown>, () => ReturnType<typeof api.call>]> = [
            ['update_org', { name: 'X' }, () => api.call(f.m1, 'PATCH', `/api/orgs/${orgId}`, { name: 'X' })],
            ['remove_member', { userId: f.m2 }, () => api.call(f.m1, 'POST', `/api/orgs/users/${orgId}/kick/${f.memberIds[f.m2]}`)],
            ['create_org_invite_link', {}, () => api.call(f.m1, 'POST', '/api/orgs/users/inviteLink/create', { organizationId: orgId })],
            ['send_org_invite_email', { emails: ['a@test.local'] }, () => api.call(f.m1, 'POST', '/api/orgs/users/inviteLink/email', { organizationId: orgId, email: 'a@test.local' })],
            ['revoke_org_invite', { inviteId: invite.id }, () => api.call(f.m1, 'DELETE', `/api/orgs/users/inviteLink/${invite.code}`)],
            ['create_role', { name: 'Nope' }, () => api.call(f.m1, 'POST', `/api/orgs/${orgId}/roles`, { name: 'Nope' })],
            ['update_role', { roleId: f.modRoleId, name: 'Nope' }, () => api.call(f.m1, 'PATCH', `/api/orgs/${orgId}/roles/${f.modRoleId}`, { name: 'Nope' })],
            ['reorder_roles', { order: [f.modRoleId] }, () => api.call(f.m1, 'PUT', `/api/orgs/${orgId}/roles/reorder`, { roleIds: [f.modRoleId] })],
            ['delete_role', { roleId: f.modRoleId }, () => api.call(f.m1, 'DELETE', `/api/orgs/${orgId}/roles/${f.modRoleId}`)],
            ['add_role_member', { roleId: memberRole, userIds: [f.m2] }, () => api.call(f.m1, 'POST', `/api/orgs/${orgId}/roles/${memberRole}/members`, { memberId: f.memberIds[f.m2] })],
            ['remove_role_member', { roleId: memberRole, userIds: [f.m2] }, () => api.call(f.m1, 'DELETE', `/api/orgs/${orgId}/roles/${memberRole}/members/${f.memberIds[f.m2]}`)],
            ['set_member_role', { userId: f.m2, roleId: memberRole }, () => api.call(f.m1, 'PATCH', `/api/orgs/users/${orgId}/role/${f.memberIds[f.m2]}`, { roleIds: [memberRole] })],
            ['set_permissions', { spaceId: space.id, overrides: [] }, () => api.call(f.m1, 'PUT', `/api/orgs/${orgId}/spaces/${space.id}/permissions`, { overrides: [] })],
        ];
        expect(cases.map(([n]) => n).sort()).toEqual([...MUTATING].sort());
        for (const [name, args, viaRoute] of cases) {
            const route = await viaRoute();
            const tool = failure(await exec(name, f.m1, args));
            expect(route.status).toBe(403);
            expect([name, tool.ok, tool.status]).toEqual([name, false, 403]);
            expect([name, tool.error.startsWith(String(route.body!.error))]).toEqual([name, true]);
        }
        // Et rien n'a été fait.
        expect(await f.prisma.role.findUniqueOrThrow({ where: { id: f.modRoleId } })).toMatchObject({ name: 'moderateur', position: 50 });
        expect(await f.prisma.orgMember.count({ where: { organizationId: orgId, userId: f.m2 } })).toBe(1);
        await f.prisma.workSpace.delete({ where: { id: space.id } });
        await f.prisma.orgInvite.delete({ where: { id: invite.id } });
    });

    test('tool_forbidden_grant : l’agent n’accorde jamais ORG_AI ni ORG_ROLES, même au nom du propriétaire', async () => {
        const { orgId, prisma } = f;
        const memberOf = async (u: string) => (await prisma.memberRole.findMany({ where: { memberId: f.memberIds[u] }, include: { role: true } })).map((m) => m.role.name).sort();

        // create_role
        for (const key of ['ORG_AI', 'ORG_ROLES']) {
            const r = failure(await exec('create_role', f.owner, { name: `Elev${key}`, permissions: { [key]: 'ALLOW' } }));
            expect([r.ok, r.status, r.error]).toEqual([false, 403, expect.stringContaining('tool_forbidden_grant')]);
            expect(r.error).toContain(key);
            expect(await prisma.role.count({ where: { orgId, name: `Elev${key}` } })).toBe(0);
        }
        // La même requête par la route (propriétaire) passe : le garde-fou est propre à l'agent.
        expect((await api.call(f.owner, 'POST', `/api/orgs/${orgId}/roles`, { name: 'ViaRoute', permissions: { ORG_AI: 'ALLOW' } })).status).toBe(201);
        // Retirer reste possible, accorder autre chose aussi.
        const created = await exec('create_role', f.owner, { name: 'Sobre', permissions: { ORG_AI: 'DENY', VIEW: 'ALLOW' } });
        expect(created.ok).toBe(true);
        const sobre = (created as { data: { id: string } }).data.id;

        // update_role
        const upd = failure(await exec('update_role', f.owner, { roleId: sobre, permissions: { ORG_ROLES: 'ALLOW' } }));
        expect([upd.status, upd.error]).toEqual([403, expect.stringContaining('tool_forbidden_grant')]);
        expect((await prisma.rolePermission.findUnique({ where: { roleId_permission: { roleId: sobre, permission: 'ORG_ROLES' } } }))?.value).not.toBe('ALLOW');
        expect((await exec('update_role', f.owner, { roleId: sobre, permissions: { ORG_AI: 'DENY', READ: 'ALLOW' } })).ok).toBe(true);

        // add_role_member : ADMIN et OWNER portent ORG_AI / ORG_ROLES, le rôle modérateur ORG_ROLES
        for (const role of [await f.systemRole('ADMIN'), await f.systemRole('OWNER'), f.modRoleId]) {
            const r = failure(await exec('add_role_member', f.owner, { roleId: role, userIds: [f.m1] }));
            expect([r.status, r.error]).toEqual([403, expect.stringContaining('tool_forbidden_grant')]);
        }
        expect(await memberOf(f.m1)).toEqual(['MEMBER']);
        expect((await exec('add_role_member', f.owner, { roleId: sobre, userIds: [f.m1] })).ok).toBe(true);
        expect(await memberOf(f.m1)).toEqual(['MEMBER', 'Sobre']);

        // set_member_role : même garde, et conserver un rôle déjà porté reste permis
        for (const role of [await f.systemRole('ADMIN'), f.modRoleId]) {
            expect(failure(await exec('set_member_role', f.owner, { userId: f.m1, roleId: role })).error).toContain('tool_forbidden_grant');
        }
        expect(await memberOf(f.m1)).toEqual(['MEMBER', 'Sobre']);
        expect((await exec('set_member_role', f.owner, { userId: f.admin, roleId: await f.systemRole('ADMIN') })).ok).toBe(true);
        expect((await exec('set_member_role', f.owner, { userId: f.m1, roleId: await f.systemRole('GUEST') })).ok).toBe(true);
        expect(await memberOf(f.m1)).toEqual(['GUEST']);

        // set_permissions : refus avant même la validation de niveau
        const space = await prisma.workSpace.create({ data: { name: 'EspG', orgId, ownerId: f.owner, membersId: [f.owner] } });
        const sp = failure(await exec('set_permissions', f.owner, { spaceId: space.id, overrides: [{ roleId: sobre, permission: 'ORG_AI', value: 'ALLOW' }] }));
        expect([sp.status, sp.error]).toEqual([403, expect.stringContaining('tool_forbidden_grant')]);
        await prisma.workSpace.delete({ where: { id: space.id } });
    });

    test('au-delà des droits du délégant : un modérateur ne peut pas élever (rang et permissions), via l’outil comme via la route', async () => {
        const { orgId } = f;
        // SPACE_DELETE : permission que le modérateur ne possède pas.
        const r = failure(await exec('create_role', f.mod, { name: 'TropFort', permissions: { SPACE_DELETE: 'ALLOW' } }));
        expect([r.status, r.error]).toEqual([403, expect.stringContaining('ne pouvez pas accorder une permission que vous ne possédez pas')]);
        // Modifier un rôle de rang supérieur, destituer un administrateur, ajouter ADMIN.
        expect(failure(await exec('update_role', f.mod, { roleId: await f.systemRole('ADMIN'), name: 'Chef' })).status).toBe(403);
        expect(failure(await exec('set_member_role', f.mod, { userId: f.admin, roleId: await f.systemRole('GUEST') })).status).toBe(403);
        expect(failure(await exec('remove_member', f.mod, { userId: f.admin })).status).toBe(403);
        expect(failure(await exec('remove_member', f.mod, { userId: f.owner })).status).toBe(403);
        expect(failure(await exec('remove_member', f.mod, { userId: f.mod })).status).toBe(400);
        expect(await f.prisma.orgMember.count({ where: { organizationId: orgId, userId: { in: [f.admin, f.owner, f.mod] } } })).toBe(3);
    });

    test('invitations : lien sans code dans les listes, e-mail par lot, révocation bornée à l’org', async () => {
        const { orgId, prisma } = f;
        const link = await exec('create_org_invite_link', f.mod, { expiresInHours: 5, maxUses: 4 });
        expect(link.ok).toBe(true);
        const l = (link as { data: { inviteId: string; inviteUrl: string } }).data;
        expect(l.inviteUrl).toMatch(/\/invite\/[0-9a-f]{32}$/);
        const mail = await exec('send_org_invite_email', f.mod, { emails: ['Un@test.local', 'un@test.local', 'deux@test.local', `${f.m1}@test.local`] });
        expect((mail as { data: { results: unknown[] } }).data.results).toEqual([
            { email: 'un@test.local', status: 'sent' }, { email: 'deux@test.local', status: 'sent' },
            { email: `${f.m1}@test.local`, status: 'failed', reason: 'Cette personne est déjà membre de l\'organisation.' },
        ]);
        expect(sent).toEqual(['un@test.local', 'deux@test.local']);
        const listed = await exec('list_org_invites', f.mod, {});
        const invites = (listed as { data: { invites: Array<Record<string, unknown>> } }).data.invites;
        expect(invites).toHaveLength(3);
        expect(JSON.stringify(invites)).not.toContain('code');
        expect(JSON.stringify(invites)).not.toContain(l.inviteUrl.split('/').pop()!);
        // Une invitation d'une autre org n'est pas révocable depuis celle-ci.
        const other = `${orgId}-other`;
        await prisma.organization.create({ data: { id: other, ownerId: f.owner, name: 'Autre' } });
        const foreign = await prisma.orgInvite.create({ data: { code: `${other}-c`, organizationId: other, creatorId: f.owner } });
        expect(failure(await exec('revoke_org_invite', f.owner, { inviteId: foreign.id })).status).toBe(404);
        expect(await prisma.orgInvite.count({ where: { id: foreign.id } })).toBe(1);
        await prisma.orgInvite.delete({ where: { id: foreign.id } });
        await prisma.organization.delete({ where: { id: other } });
        expect((await exec('revoke_org_invite', f.mod, { inviteId: l.inviteId })).ok).toBe(true);
        expect(await prisma.orgInvite.count({ where: { id: l.inviteId } })).toBe(0);
        // Les adresses invalides sont refusées par le schéma.
        expect(() => getToolSpec('send_org_invite_email')!.parameters.parse({ emails: ['pas-un-mail'] })).toThrow();
        expect(() => getToolSpec('send_org_invite_email')!.parameters.parse({ emails: Array.from({ length: 21 }, (_, i) => `a${i}@t.local`) })).toThrow();
    });

    test('exclusion, rôles et permissions : parcours nominal', async () => {
        const { orgId, prisma } = f;
        const victim = bulk[10]!;
        expect((await exec('remove_member', f.mod, { userId: victim })).ok).toBe(true);
        expect(await prisma.orgMember.count({ where: { organizationId: orgId, userId: victim } })).toBe(0);
        expect(failure(await exec('remove_member', f.mod, { userId: victim })).status).toBe(404);

        const role = (await exec('create_role', f.mod, { name: 'Compta', color: '#445566', permissions: { VIEW: 'ALLOW' } })) as { data: { id: string } };
        expect((await exec('add_role_member', f.mod, { roleId: role.data.id, userIds: [bulk[0]!, bulk[1]!] })) ).toMatchObject({ ok: true, data: { assigned: [bulk[0], bulk[1]] } });
        const members = (await exec('list_role_members', f.m1, { roleId: role.data.id, limit: 1 })) as { data: { members: unknown[]; next: string | null } };
        expect(members.data.members).toHaveLength(1);
        expect(members.data.next).not.toBeNull();
        const inconnu = failure(await exec('add_role_member', f.mod, { roleId: role.data.id, userIds: [bulk[2]!, 'inconnu'] }));
        expect([inconnu.status]).toEqual([404]);
        expect(await prisma.memberRole.count({ where: { roleId: role.data.id } })).toBe(2);
        expect((await exec('remove_role_member', f.mod, { roleId: role.data.id, userIds: [bulk[0]!] })).ok).toBe(true);
        const roles = (await exec('list_roles', f.m1)) as { data: Array<{ id: string; name: string; memberCount: number }> };
        expect(roles.data.find((r) => r.id === role.data.id)?.memberCount).toBe(1);
        expect((await exec('reorder_roles', f.owner, { order: [role.data.id] })).ok).toBe(true);
        expect((await exec('delete_role', f.owner, { roleId: role.data.id })).ok).toBe(true);
        expect(failure(await exec('delete_role', f.owner, { roleId: await f.systemRole('GUEST') })).error).toBe('Un rôle système ne peut pas être supprimé');

        const space = await prisma.workSpace.create({ data: { name: 'EspP', orgId, ownerId: f.owner, membersId: [f.owner, f.m1] } });
        const memberRole = await f.systemRole('MEMBER');
        const set = await exec('set_permissions', f.owner, { spaceId: space.id, overrides: [{ roleId: memberRole, permission: 'THREAD_CREATE', value: 'DENY' }] });
        expect(set).toMatchObject({ ok: true, data: { overrideCount: 1 } });
        const got = (await exec('get_permissions', f.m1, { spaceId: space.id })) as { data: { overrides: Array<{ permission: string }>; truncated: boolean } };
        expect(got.data.overrides.map((o) => o.permission)).toEqual(['THREAD_CREATE']);
        expect(failure(await exec('get_permissions', f.m2, { spaceId: space.id })).status).toBe(403);
        const mine = (await exec('get_my_permissions', f.m1, {})) as { data: { permissions: Record<string, boolean> } };
        expect(mine.data.permissions.ORG_AI).toBe(false);
        await prisma.spacePermission.deleteMany({ where: { spaceId: space.id } });
        await prisma.workSpace.delete({ where: { id: space.id } });
    });

    test('lectures : listes bornées et paginées, profil sans e-mail, org sans configuration IA', async () => {
        const { orgId, prisma } = f;
        const page = async (args: Record<string, unknown>) => ((await exec('list_members', f.m1, args)) as { data: Array<{ id: string; name: string; cursor: string }> }).data;
        // Tableau comme avant L15d (rendu historique de l'app) ; la suite se demande avec `after`.
        const first = await page({});
        expect(first).toHaveLength(50);
        const seen = new Set(first.map((m) => m.id));
        let last = first[first.length - 1]!.cursor;
        let pages = 1;
        for (;;) {
            const p = await page({ after: last, limit: 100 });
            for (const m of p) { expect(seen.has(m.id)).toBe(false); seen.add(m.id); }
            pages++;
            if (p.length < 100) break;
            last = p[p.length - 1]!.cursor;
        }
        expect(pages).toBe(2);
        expect(seen.size).toBe(await prisma.orgMember.count({ where: { organizationId: orgId } }));
        expect(() => getToolSpec('list_members')!.parameters.parse({ limit: 101 })).toThrow();
        expect((await page({ query: 'zoé' })).map((m) => m.name).sort()).toEqual(['Zoé 0', 'Zoé 1', 'Zoé 2']);
        expect((await page({ roleId: f.modRoleId })).map((m) => m.id)).toEqual([f.mod]);
        expect(failure(await exec('list_members', f.outsider, {})).status).toBe(403);

        const profile = (await exec('get_member', f.m1, { userId: f.admin })) as { data: Record<string, unknown> };
        expect(JSON.stringify(profile.data)).not.toContain('@test.local');
        expect(profile.data).toMatchObject({ id: f.admin, roles: [{ name: 'ADMIN' }] });
        expect(failure(await exec('get_member', f.m1, { userId: f.outsider })).status).toBe(404);

        await prisma.organization.update({ where: { id: orgId }, data: { activeModules: { todo: true, aiConfig: { provider: 'openai', apiKey: 'sk-secret' } } } });
        const org = (await exec('get_org', f.m1)) as { data: Record<string, unknown> };
        expect(org.data).toMatchObject({ id: orgId, isOwner: false, modules: { todo: true } });
        expect(JSON.stringify(org.data)).not.toContain('sk-secret');
        expect(JSON.stringify(org.data)).not.toContain('aiConfig');
        const mine = (await exec('list_my_orgs', f.m1)) as { data: Array<{ id: string; name: string }> };
        expect(mine.data).toEqual([{ id: orgId, name: expect.any(String) }]);
    });

    test('update_org : nom et logo seulement, jamais la configuration', async () => {
        const { orgId, prisma } = f;
        const spec = getToolSpec('update_org')!;
        expect(Object.keys((spec.parameters as unknown as { shape: Record<string, unknown> }).shape ?? {}).sort()).toEqual(['logo', 'name']);
        expect(() => spec.parameters.parse({ logo: 'http://clair.test/x.png' })).toThrow();
        expect(() => spec.parameters.parse({})).toThrow();
        const before = (await prisma.organization.findUniqueOrThrow({ where: { id: orgId } })).activeModules;
        const res = await exec('update_org', f.owner, { name: 'Nouveau nom', logo: 'https://exemple.test/l.png', activeModules: { ai: false } });
        expect(res).toEqual({ ok: true, data: { id: orgId, name: 'Nouveau nom', logo: 'https://exemple.test/l.png' } });
        expect((await prisma.organization.findUniqueOrThrow({ where: { id: orgId } })).activeModules).toEqual(before);
    });
});
