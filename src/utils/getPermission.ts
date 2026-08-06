import { resolvePermissions, type PermissionTarget } from './resolvePermission.js';
import { prisma } from "@/lib/prisma.js";

async function getPermission(userId: string, target: { spaceId?: string, threadId?: string, orgId?: string, folderId?: string, fileId?: string }) 
{
    // Auto-resolve orgId if missing
    let orgId = target.orgId;
    if (!orgId) {
        if (target.fileId) {
            const f = await prisma.storedFile.findUnique({ where: { id: target.fileId }, select: { orgId: true } });
            orgId = f?.orgId;
        } else if (target.folderId) {
            const f = await prisma.folder.findUnique({ where: { id: target.folderId }, select: { orgId: true } });
            orgId = f?.orgId;
        } else if (target.spaceId) {
            const s = await prisma.workSpace.findUnique({ where: { id: target.spaceId }, select: { orgId: true } });
            orgId = s?.orgId;
        } else if (target.threadId) {
            await prisma.thread.findUnique({ where: { id: target.threadId }, include: { category: { select: { ownerId: true } } }});
            // Try to find orgId via thread -> category -> space? Or just fallback to member
        }
    }

    if (!orgId) {
        // Fallback: try to find org where user is member and has this thread
        if (target.threadId) {
            const thread = await prisma.thread.findUnique({ where: { id: target.threadId } });
            if (thread) {
                // Not ideal but we can't easily traverse up from thread without category spaceId if it's not there
            }
        }
    }

    if (!orgId) {
        const member = await prisma.orgMember.findFirst({
            where: { userId }
        });
        orgId = member?.organizationId;
    }

    if (!orgId) return null;

    const permissionTarget: PermissionTarget = {
        orgId,
        spaceId: target.spaceId,
        folderId: target.folderId,
        fileId: target.fileId
    };

    const resolved = await resolvePermissions(userId, permissionTarget);
    if (!resolved) return null;

    const member = await prisma.orgMember.findFirst({
        where: { userId, organizationId: orgId },
        include: { organization: true }
    });

    if (!member) return null;
    const isOrgOwner = member.userId === member.organization.ownerId;

    return {
        role: member.role,
        isOwner: isOrgOwner,
        canDelete: resolved['DELETE'],
        canWrite: resolved['WRITE'],
        canUpdate: resolved['MANAGE'],
        isTargetOwner: false,
        permissions: resolved // Pass all resolved permissions
    };
}

export default getPermission;