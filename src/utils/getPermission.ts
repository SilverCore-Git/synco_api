import { resolvePermissions, type PermissionTarget } from './resolvePermission.js';
import { prisma } from "@/lib/prisma.js";
import { LRUCache } from 'lru-cache';

// Permission cache with short TTL to avoid redundant DB queries during rapid WS events
// TTL 30s is safe: permission changes are rare and propagate on next cache miss
const permissionCache = new LRUCache<string, any>({
    max: 500,
    ttl: 1000 * 30, // 30 seconds
});

function buildCacheKey(userId: string, target: { spaceId?: string, threadId?: string, orgId?: string, folderId?: string, fileId?: string }): string {
    return `${userId}:${target.orgId || ''}:${target.spaceId || ''}:${target.threadId || ''}:${target.folderId || ''}:${target.fileId || ''}`;
}

async function getPermission(userId: string, target: { spaceId?: string, threadId?: string, orgId?: string, folderId?: string, fileId?: string }) 
{
    // Check cache first
    const cacheKey = buildCacheKey(userId, target);
    const cached = permissionCache.get(cacheKey);
    if (cached !== undefined) return cached;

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

    if (!orgId) {
        permissionCache.set(cacheKey, null);
        return null;
    }

    const permissionTarget: PermissionTarget = {
        orgId,
        spaceId: target.spaceId,
        folderId: target.folderId,
        fileId: target.fileId
    };

    const resolved = await resolvePermissions(userId, permissionTarget);
    if (!resolved) {
        permissionCache.set(cacheKey, null);
        return null;
    }

    const member = await prisma.orgMember.findFirst({
        where: { userId, organizationId: orgId },
        include: { organization: true }
    });

    if (!member) {
        permissionCache.set(cacheKey, null);
        return null;
    }
    const isOrgOwner = member.userId === member.organization.ownerId;

    const result = {
        role: member.role,
        isOwner: isOrgOwner,
        canDelete: resolved['DELETE'],
        canWrite: resolved['WRITE'],
        canUpdate: resolved['MANAGE'],
        isTargetOwner: false,
        permissions: resolved // Pass all resolved permissions
    };

    permissionCache.set(cacheKey, result);
    return result;
}

export default getPermission;