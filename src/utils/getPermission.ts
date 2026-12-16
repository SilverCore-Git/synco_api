import { resolvePermissionsFull, type PermissionTarget, type ResolvedPermissions } from './resolvePermission.js';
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

function buildCacheKey(userId: string, target: { spaceId?: string, threadId?: string, orgId?: string, folderId?: string, fileId?: string, taskId?: string }): string {
    return `${userId}:${target.orgId || ''}:${target.spaceId || ''}:${target.threadId || ''}:${target.folderId || ''}:${target.fileId || ''}:${target.taskId || ''}`;
}

async function getPermission(
    userId: string,
    target: { spaceId?: string, threadId?: string, orgId?: string, folderId?: string, fileId?: string, taskId?: string }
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
            // Un fichier de support (SUPPORT_FEATURE.md §2.3) n'a pas d'orgId :
            // getPermission({ fileId }) ne doit pas planter dessus, mais ne
            // peut évidemment résoudre aucune permission d'organisation.
            orgId = f?.orgId ?? undefined;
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
        } else if (target.taskId) {
            const t = await prisma.task.findUnique({ where: { id: target.taskId }, select: { organizationId: true, spaceId: true } });
            orgId = t?.organizationId;
            if (!target.spaceId && t?.spaceId) target.spaceId = t.spaceId;
        }
    }

    if (!orgId) {
        permissionCache.set(cacheKey, DENIED);
        return null;
    }

    // Un salon d'espace est soumis aux surcharges de son espace : sans ce
    // report, getPermission({ threadId }) les ignorait et un DENY posé sur
    // l'espace restait sans effet sur ses salons (audit QA13).
    let spaceId = target.spaceId;
    if (!spaceId && target.threadId && !target.fileId && !target.folderId) {
        const t = await prisma.thread.findUnique({ where: { id: target.threadId }, select: { workspaceId: true } });
        spaceId = t?.workspaceId ?? undefined;
    }

    const permissionTarget: PermissionTarget = {
        orgId,
        spaceId,
        folderId: target.folderId,
        fileId: target.fileId
    };

    // resolvePermissionsFull already does the orgMember lookup (with role +
    // organization.ownerId) internally — reusing its result here avoids a
    // second, identical orgMember.findFirst on every single permission check.
    const resolved = await resolvePermissionsFull(userId, permissionTarget);
    if (!resolved) {
        permissionCache.set(cacheKey, DENIED);
        return null;
    }

    const result = {
        role: resolved.role,
        isOwner: resolved.isOrgOwner,
        canWrite: resolved.permissions['WRITE'],
        isTargetOwner: false,
        permissions: resolved.permissions // Pass all resolved permissions
    };

    permissionCache.set(cacheKey, result);
    return result;
}

/**
 * Purge les permissions en cache d'un utilisateur. À appeler après toute
 * révocation (expulsion, retrait de rôle) : sans ça, l'ex-membre gardait ses
 * droits jusqu'à 30 s après la décision (audits QA2 / QA6).
 */
export function invalidateUserPermissions(userId: string): void {
    const prefix = `${userId}:`;
    for (const key of permissionCache.keys()) {
        if (key.startsWith(prefix)) permissionCache.delete(key);
    }
}

/**
 * Vide tout le cache de droits (500 entrées au plus, 30 s de durée de vie : coût nul). Pour un changement de droits qui
 * touche des personnes qu'on ne peut pas énumérer sans parcourir les membres de l'org (droits d'un dossier posés pour tous
 * les rôles, revue M5). Renvoie le nombre d'entrées retirées.
 */
export function invalidateAllPermissions(): number {
    const size = permissionCache.size;
    permissionCache.clear();
    return size;
}

export default getPermission;