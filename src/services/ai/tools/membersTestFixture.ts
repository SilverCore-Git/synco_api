import { mock } from 'bun:test';
import type { prisma as PrismaClient } from '@/lib/prisma.js';

/** Socle commun des tests DB du domaine `members` : org, six membres aux rangs étagés, rôle intermédiaire. */

export const wsMock = () => mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

export interface MembersFixture {
    prisma: typeof PrismaClient;
    orgId: string;
    /** userId de chacun. */
    owner: string; admin: string; mod: string; m1: string; m2: string; outsider: string;
    /** OrgMember.id de chacun. */
    memberIds: Record<string, string>;
    modRoleId: string;
    systemRole: (name: string) => Promise<string>;
    cleanup: () => Promise<void>;
}

export async function seedMembersOrg(tag: string): Promise<MembersFixture> {
    const { prisma: db } = await import('@/lib/prisma.js');
    const { createSystemRoles, assignSystemRole } = await import('@/services/roleService.js');
    const { PERMISSION_KEYS } = await import('@/config/permissions.config.js');
    const run = `${tag}-${Date.now()}`;
    const orgId = `${run}-org`;
    const u = (n: string) => `${run}-${n}`;
    const [owner, admin, mod, m1, m2, outsider] = ['owner', 'admin', 'mod', 'm1', 'm2', 'out'].map(u) as [string, string, string, string, string, string];
    await db.user.createMany({ data: [owner, admin, mod, m1, m2, outsider].map((id) => ({ id, email: `${id}@test.local`, name: `Nom ${id}` })) });
    await db.organization.create({ data: { id: orgId, ownerId: owner, name: `Org ${run}` } });
    await createSystemRoles(orgId);
    const memberIds: Record<string, string> = {};
    for (const [userId, role, legacy] of [[owner, 'OWNER', 'OWNER'], [admin, 'ADMIN', 'MEMBER'], [mod, null, 'MEMBER'], [m1, 'MEMBER', 'MEMBER'], [m2, 'MEMBER', 'MEMBER']] as const) {
        const m = await db.orgMember.create({ data: { organizationId: orgId, userId, role: legacy } });
        memberIds[userId] = m.id;
        if (role) await assignSystemRole(orgId, m.id, role);
    }
    // Rôle intermédiaire (position 50) : gère les membres et les rôles, mais n'a pas ORG_AI ; au-dessus de MEMBER (10), sous ADMIN (90).
    const modRole = await db.role.create({
        data: {
            name: 'moderateur', orgId, isSystem: false, position: 50,
            permissions: { create: PERMISSION_KEYS.map((permission) => ({ permission, value: ['ORG_MEMBERS', 'ORG_ROLES', 'VIEW', 'READ'].includes(permission) ? 'ALLOW' : 'INHERIT' })) },
        },
    });
    await db.memberRole.create({ data: { memberId: memberIds[mod]!, roleId: modRole.id } });
    return {
        prisma: db, orgId, owner, admin, mod, m1, m2, outsider, memberIds, modRoleId: modRole.id,
        systemRole: async (name) => (await db.role.findFirstOrThrow({ where: { orgId, name } })).id,
        cleanup: async () => {
            await db.orgInvite.deleteMany({ where: { organizationId: orgId } });
            await db.orgMember.deleteMany({ where: { organizationId: orgId } });
            await db.role.deleteMany({ where: { orgId } });
            await db.organization.delete({ where: { id: orgId } }).catch(() => {});
            await db.user.deleteMany({ where: { id: { startsWith: run } } });
            await db.$disconnect();
        },
    };
}

/** Serveur HTTP des routes concernées, identité portée par l'en-tête `x-test-user`. */
export async function startRoutes() {
    const { default: express } = await import('express');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const sub = req.header('x-test-user');
        if (sub) Object.assign(req, { user: { sub } });
        next();
    });
    app.use('/api/orgs/users', (await import('@/routes/orgs.users.js')).default);
    app.use('/api/orgs', (await import('@/routes/orgs.js')).default);
    app.use('/api/orgs', (await import('@/routes/roles.js')).default);
    const server = await new Promise<import('http').Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return {
        call: async (user: string, method: string, path: string, body?: unknown) => {
            const res = await fetch(`${baseUrl}${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
            const text = await res.text();
            return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, any> | null };
        },
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}
