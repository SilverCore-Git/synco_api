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
    const { prisma } = await import('@/lib/prisma.js');
    const { createSystemRoles, assignSystemRole } = await import('@/services/roleService.js');
    const { PERMISSION_KEYS } = await import('@/config/permissions.config.js');
    const run = `${tag}-${Date.now()}`;
    const orgId = `${run}-org`;
    const u = (n: string) => `${run}-${n}`;
    const [owner, admin, mod, m1, m2, outsider] = ['owner', 'admin', 'mod', 'm1', 'm2', 'out'].map(u) as [string, string, string, string, string, string];
    await prisma.user.createMany({ data: [owner, admin, mod, m1, m2, outsider].map((id) => ({ id, email: `${id}@test.local`, name: `Nom ${id}` })) });
    await prisma.organization.create({ data: { id: orgId, ownerId: owner, name: `Org ${run}` } });
    await createSystemRoles(orgId);
    const memberIds: Record<string, string> = {};
    for (const [userId, role, legacy] of [[owner, 'OWNER', 'OWNER'], [admin, 'ADMIN', 'MEMBER'], [mod, null, 'MEMBER'], [m1, 'MEMBER', 'MEMBER'], [m2, 'MEMBER', 'MEMBER']] as const) {
        const m = await prisma.orgMember.create({ data: { organizationId: orgId, userId, role: legacy } });
        memberIds[userId] = m.id;
        if (role) await assignSystemRole(orgId, m.id, role);
    }
    // Rôle intermédiaire (position 50) : gère les membres et les rôles, mais n'a pas ORG_AI ; au-dessus de MEMBER (10), sous ADMIN (90).
    const modRole = await prisma.role.create({
        data: {
            name: 'moderateur', orgId, isSystem: false, position: 50,
            permissions: { create: PERMISSION_KEYS.map((permission) => ({ permission, value: ['ORG_MEMBERS', 'ORG_ROLES', 'VIEW', 'READ'].includes(permission) ? 'ALLOW' : 'INHERIT' })) },
        },
    });
    await prisma.memberRole.create({ data: { memberId: memberIds[mod]!, roleId: modRole.id } });
    return {
        prisma, orgId, owner, admin, mod, m1, m2, outsider, memberIds, modRoleId: modRole.id,
        systemRole: async (name) => (await prisma.role.findFirstOrThrow({ where: { orgId, name } })).id,
        cleanup: async () => {
            await prisma.orgInvite.deleteMany({ where: { organizationId: orgId } });
            await prisma.orgMember.deleteMany({ where: { organizationId: orgId } });
            await prisma.role.deleteMany({ where: { orgId } });
            await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
            await prisma.user.deleteMany({ where: { id: { startsWith: run } } });
            await prisma.$disconnect();
        },
    };
}
