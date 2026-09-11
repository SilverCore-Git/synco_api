import { resolvePermissions, type PermissionTarget, type ResolvedPermissions } from './resolvePermission.js';
import { prisma } from "@/lib/prisma.js";
import { LRUCache } from 'lru-cache';

// A `permissions[X]` value is a boolean, never the string 'ALLOW' — see audit H1.
// The cache used to be typed `any`, which is what let 28 call sites compare a
// boolean to the string 'ALLOW' (always true) without the compiler noticing.
export interface PermissionResult {
    role: string | null;
    isOwner: boolean;
    canWrite: boolean;
    isTargetOwner: boolean;
    permissions: ResolvedPermissions;
}

// LRUCache's value type must extend {} (it can't store null/undefined itself —
// those mean "absent" to the cache), so a denied/unresolvable lookup is
// cached as this sentinel rather than null.
const DENIED = Symbol('denied');
type CachedPermission = PermissionResult | typeof DENIED;

// Permission cache with short TTL to avoid redundant DB queries during rapid WS events
// TTL 30s is safe: permission changes are rare and propagate on next cache miss
const permissionCache = new LRUCache<string, CachedPermission>({
    max: 500,
    ttl: 1000 * 30, // 30 seconds
});

function buildCacheKey(userId: string, target: { spaceId?: string, threadId?: string, orgId?: string, folderId?: string, fileId?: string }): string {
    return `${userId}:${target.orgId || ''}:${target.spaceId || ''}:${target.threadId || ''}:${target.folderId || ''}:${target.fileId || ''}`;
}

async function getPermission(
    userId: string,
    target: { spaceId?: string, threadId?: string, orgId?: string, folderId?: string, fileId?: string }
): Promise<PermissionResult | null>
{
    // Check cache first
    const cacheKey = buildCacheKey(userId, target);
    const cached = permissionCache.get(cacheKey);
    if (cached !== undefined) return cached === DENIED ? null : cached;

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
            const thread = await prisma.thread.findUnique({
                where: { id: target.threadId },
                select: { organizationId: true, workspace: { select: { orgId: true } } },
            });
            orgId = thread?.organizationId ?? thread?.workspace?.orgId ?? undefined;
        }
    }

    if (!orgId) {
        permissionCache.set(cacheKey, DENIED);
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
        permissionCache.set(cacheKey, DENIED);
        return null;
    }

    const member = await prisma.orgMember.findFirst({
        where: { userId, organizationId: orgId },
        include: { organization: true }
    });

    if (!member) {
        permissionCache.set(cacheKey, DENIED);
        return null;
    }
    const isOrgOwner = member.userId === member.organization.ownerId;

    const result = {
        role: member.role,
        isOwner: isOrgOwner,
        canWrite: resolved['WRITE'],
        isTargetOwner: false,
        permissions: resolved // Pass all resolved permissions
    };

    permissionCache.set(cacheKey, result);
    return result;
}

export default getPermission;