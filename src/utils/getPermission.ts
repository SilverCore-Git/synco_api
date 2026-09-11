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

/**
 * Résout l'orgId réel d'une ressource depuis la base de données.
 * Retourne `undefined` si aucun identifiant de ressource n'est fourni (cible = org elle-même),
 * ou `null` si un identifiant de ressource est fourni mais que la ressource n'existe pas.
 */
async function resolveResourceOrgId(target: { spaceId?: string, threadId?: string, folderId?: string, fileId?: string }): Promise<string | null | undefined> {
    if (target.fileId) {
        const f = await prisma.storedFile.findUnique({ where: { id: target.fileId }, select: { orgId: true } });
        return f?.orgId ?? null;
    }
    if (target.folderId) {
        const f = await prisma.folder.findUnique({ where: { id: target.folderId }, select: { orgId: true } });
        return f?.orgId ?? null;
    }
    if (target.spaceId) {
        const s = await prisma.workSpace.findUnique({ where: { id: target.spaceId }, select: { orgId: true } });
        return s?.orgId ?? null;
    }
    if (target.threadId) {
        const t = await prisma.thread.findUnique({
            where: { id: target.threadId },
            select: { organizationId: true, workspace: { select: { orgId: true } } }
        });
        if (!t) return null;
        return t.organizationId ?? t.workspace?.orgId ?? null;
    }
    return undefined;
}

async function getPermission(userId: string, target: { spaceId?: string, threadId?: string, orgId?: string, folderId?: string, fileId?: string })
{
    // Check cache first
    const cacheKey = buildCacheKey(userId, target);
    const cached = permissionCache.get(cacheKey);
    if (cached !== undefined) return cached;

    // L'orgId réel d'une ressource est TOUJOURS dérivé côté serveur depuis son ID
    // quand un tel ID est fourni — jamais fait confiance à un orgId transmis par le
    // client sans le vérifier (cf. audit CRIT-A). Si le client fournit malgré tout un
    // orgId et qu'il ne correspond pas à l'orgId réel de la ressource, on refuse.
    const resolvedResourceOrgId = await resolveResourceOrgId(target);

    let orgId: string | undefined;
    if (resolvedResourceOrgId !== undefined) {
        // Un identifiant de ressource était fourni.
        if (resolvedResourceOrgId === null) {
            // Ressource introuvable : refus, jamais de fallback.
            permissionCache.set(cacheKey, null);
            return null;
        }
        if (target.orgId && target.orgId !== resolvedResourceOrgId) {
            // orgId fourni par le client ne correspond pas à l'orgId réel de la ressource.
            permissionCache.set(cacheKey, null);
            return null;
        }
        orgId = resolvedResourceOrgId;
    } else {
        // Aucun identifiant de ressource : la cible est l'organisation elle-même.
        orgId = target.orgId;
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
        canWrite: resolved['WRITE'],
        isTargetOwner: false,
        permissions: resolved // Pass all resolved permissions
    };

    permissionCache.set(cacheKey, result);
    return result;
}

export default getPermission;