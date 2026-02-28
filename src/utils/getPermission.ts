import { prisma } from "@/lib/prisma";

async function getPermission(userId: string, target: { spaceId?: string, threadId?: string, orgId?: string }) 
{
    
    const member = await prisma.orgMember.findFirst({
        where: {
            userId: userId,
            organization: {
                AND: [
                    // Si on cible une Organisation précis
                    target.orgId ? { id: target.orgId } : {},

                    // Si on cible un Space précis
                    target.spaceId ? {
                        workspaces: { some: { id: target.spaceId } }
                    } : {},
                    
                    // Si on cible un Thread précis
                    target.threadId ? {
                        OR: [
                            // Cas 1 : Le thread est dans la "Home" de l'organisation
                            { homeThreads: { some: { id: target.threadId } } },
                            // Cas 2 : Le thread est à l'intérieur d'un workspace de l'organisation
                            { workspaces: { some: { threads: { some: { id: target.threadId } } } } }
                        ]
                    } : {}
                ]
            }
        },
        include: { 
            organization: true 
        }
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