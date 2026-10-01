import getPermission from '@/utils/getPermission.js';
import { isSpaceMember } from '@/utils/access.js';

type FileScope = { id?: string; ownerId?: string | null; workspaceId?: string | null; orgId?: string | null };

/**
 * Un fichier rangé dans un espace n'est accessible qu'aux membres de cet
 * espace. `READ` étant accordé au niveau organisation par défaut au rôle
 * MEMBER, le seul test `perm.permissions['READ']` servait le blob quel que
 * soit l'espace auquel le fichier appartenait (audit P7).
 *
 * Les fichiers sans `workspaceId` (pièces jointes de DM, de salon d'org, de
 * tâche) ne relèvent pas de cette frontière et gardent le contrôle org-level.
 */
export async function canAccessStoredFile(
    userId: string,
    file: FileScope,
    permission: 'READ' | 'CONTENT_DELETE'
): Promise<boolean> {
    if (file.ownerId === userId) return true;

    const perm = await getPermission(userId, {
        spaceId: file.workspaceId || undefined,
        orgId: file.orgId || undefined,
    });
    if (!perm || !perm.permissions[permission]) return false;

    if (file.workspaceId) {
        return await isSpaceMember(userId, file.workspaceId, perm);
    }
    return true;
}

/**
 * Remplacer le contenu d'un fichier : son propriétaire, ou un utilisateur
 * qui a à la fois WRITE et UPLOAD (écrire du contenu suppose les deux,
 * audit P8), et qui est membre de l'espace du fichier.
 */
export async function canWriteStoredFile(userId: string, file: FileScope): Promise<boolean> {
    if (file.ownerId === userId) return true;

    const perm = await getPermission(userId, {
        fileId: file.id,
        spaceId: file.workspaceId || undefined,
        orgId: file.orgId || undefined,
    });
    if (!perm || !perm.permissions['WRITE'] || !perm.permissions['UPLOAD']) return false;

    if (file.workspaceId) {
        return await isSpaceMember(userId, file.workspaceId, perm);
    }
    return true;
}
