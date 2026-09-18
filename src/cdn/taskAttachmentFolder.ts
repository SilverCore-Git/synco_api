import { prisma } from '@/lib/prisma.js';

/**
 * Résout (et crée si besoin) le sous-dossier "<espace>/Tâches/<titre de la tâche>"
 * dans lequel ranger les pièces jointes d'une tâche, pour qu'elles apparaissent
 * dans le gestionnaire de fichiers de l'espace au lieu d'y être invisibles.
 *
 * Ne s'applique qu'aux tâches d'espace : une tâche personnelle (spaceId null)
 * n'a pas de gestionnaire de fichiers où ranger quoi que ce soit.
 *
 * Get-or-create simple (pas de transaction) : en cas de course entre deux
 * premiers uploads simultanés, le pire cas est un dossier orphelin en trop,
 * dans l'esprit "simplicité extrême" déjà assumé pour ce module.
 */
export async function ensureTaskAttachmentsFolder(
    task: { id: string; title: string; spaceId: string | null; organizationId: string; attachmentsFolderId: string | null },
    ownerId: string
): Promise<string | undefined> {

    if (!task.spaceId) return undefined;

    if (task.attachmentsFolderId) return task.attachmentsFolderId;

    const workspace = await prisma.workSpace.findUnique({
        where: { id: task.spaceId },
        select: { tasksRootFolderId: true }
    });
    if (!workspace) return undefined;

    let rootFolderId = workspace.tasksRootFolderId;
    if (!rootFolderId) {
        const rootFolder = await prisma.folder.create({
            data: {
                name: 'Tâches',
                workspaceId: task.spaceId,
                ownerId,
                orgId: task.organizationId
            }
        });
        rootFolderId = rootFolder.id;
        await prisma.workSpace.update({
            where: { id: task.spaceId },
            data: { tasksRootFolderId: rootFolderId }
        });
    }

    const taskFolder = await prisma.folder.create({
        data: {
            name: task.title.slice(0, 255) || 'Sans titre',
            workspaceId: task.spaceId,
            parentId: rootFolderId,
            ownerId,
            orgId: task.organizationId
        }
    });

    await prisma.task.update({
        where: { id: task.id },
        data: { attachmentsFolderId: taskFolder.id }
    });

    return taskFolder.id;
}
