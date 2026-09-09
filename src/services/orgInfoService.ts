import { prisma } from '@/lib/prisma.js';
import { ok, type ServiceResult } from './ai/serviceResult.js';

export async function listSpaces(orgId: string): Promise<ServiceResult<any>> {
    const spaces = await prisma.workSpace.findMany({
        where: { orgId },
        select: { id: true, name: true, logo: true },
        orderBy: { createdAt: 'asc' },
    });
    return ok(spaces);
}

export async function listThreads(orgId: string, spaceId?: string): Promise<ServiceResult<any>> {
    const threads = await prisma.thread.findMany({
        where: spaceId
            ? { workspaceId: spaceId }
            : { organizationId: orgId, isPrivate: false },
        select: { id: true, name: true, type: true, workspaceId: true, isPrivate: true },
        orderBy: { index: 'asc' },
    });
    return ok(threads);
}

export async function listMembers(orgId: string): Promise<ServiceResult<any>> {
    const members = await prisma.orgMember.findMany({
        where: { organizationId: orgId },
        include: { user: { select: { id: true, name: true, avatarUrl: true } } },
    });
    return ok(members.map((m) => ({ id: m.user.id, name: m.user.name, avatarUrl: m.user.avatarUrl })));
}
