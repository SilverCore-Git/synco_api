import { prisma } from "@/lib/prisma.js";

async function getPermission(userId: string, target: { spaceId?: string, threadId?: string, orgId?: string }) 
{
    
    const member = await prisma.orgMember.findFirst({
        where: {
            userId: userId,
            organization: {
                id: target.orgId || undefined,
                workspaces: target.spaceId ? { some: { id: target.spaceId } } : undefined,
            }
        },
        include: { 
            organization: true 
        }
    });

    if (!member) return null;

    let hasAccess = true;

    if (target.threadId) 
    {

        const thread = await prisma.thread.findUnique({
            where: { id: target.threadId },
            select: { membersId: true, ownerId: true }
        });
        
        hasAccess = thread?.membersId.includes(userId) || thread?.ownerId === userId || member.organization.ownerId === userId;

    } 
    else if (target.spaceId) 
    {

        const space = await prisma.workSpace.findUnique({
            where: { id: target.spaceId },
            select: { membersId: true, ownerId: true }
        });

        hasAccess = space?.membersId.includes(userId) || space?.ownerId === userId || member.organization.ownerId === userId;

    }

    if (!hasAccess) return null;

    const isOrgOwner = member.userId === member.organization.ownerId;
    
    return {
        role: member.role,
        isOwner: isOrgOwner,
        canDelete: isOrgOwner || ['OWNER', 'ADMIN'].includes(member?.role || 'MEMBER'),
        canWrite: isOrgOwner || ['OWNER', 'ADMIN', 'MODERATOR'].includes(member?.role || 'MEMBER'), // voir si faut pas mettre 'MEMBER' car jsp ou c utiliser
        isTargetOwner: false
    };
    
}

export default getPermission;