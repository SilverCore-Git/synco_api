import { prisma } from "@/lib/prisma";

async function getPermission(userId: string, target: { spaceId?: string, threadId?: string }) {
    
    const member = await prisma.orgMember.findFirst({
        where: {
        userId: userId,
        organization: {
            workspaces: target.spaceId ? { some: { id: target.spaceId } } : undefined,
            threads: target.threadId ? { some: { id: target.threadId } } : undefined,
        }
        },
        include: { organization: true }
    });

    if (!member) return null;

    return {
        role: member.role,
        isOwner: member.userId === member.organization.ownerId,
        canDelete: ['OWNER', 'ADMIN'].includes(member.role),
        canWrite: ['OWNER', 'ADMIN', 'MODERATOR', 'MEMBER'].includes(member.role)
    };

}

export default getPermission;