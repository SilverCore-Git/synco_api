import { prisma } from '@/lib/prisma.js';

/**
 * Rangement des pièces jointes d'un salon : "#<salon>/<AAAA-MM-JJ>".
 *
 * Un seul dossier par salon, mémorisé dans Thread.attachmentsFolderId (même
 * approche que Task.attachmentsFolderId). On ne peut pas le retrouver par
 * son nom : Folder.name est chiffré au repos (@encrypted, non déterministe),
 * donc pas de WHERE possible dessus — et un nom changerait au premier
 * renommage du salon. L'ancien code comparait les noms en mémoire, mais
 * cherchait "<salon>" en créant "#<salon>" : il ne retrouvait jamais son
 * propre dossier et en créait un nouveau à chaque message.
 *
 * Un sous-dossier par jour (date du message, heure de Paris), retrouvé parmi
 * les enfants du dossier du salon — peu nombreux, comparaison en mémoire.
 */

const PARIS_DAY = new Intl.DateTimeFormat('fr-CA', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

// "AAAA-MM-JJ" : se trie chronologiquement dans le gestionnaire de fichiers.
export const attachmentDayFolderName = (date: Date): string => PARIS_DAY.format(date);

// Sérialise les get-or-create d'un même salon dans ce process : deux messages
// avec pièces jointes envoyés coup sur coup ne doivent pas créer chacun leur
// dossier (c'est exactement le doublon qu'on corrige ici).
const locks = new Map<string, Promise<unknown>>();
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    locks.set(key, run);
    try {
        return await run;
    } finally {
        if (locks.get(key) === run) locks.delete(key);
    }
}

interface ThreadRef {
    id: string;
    name: string;
    workspaceId: string | null;
}

interface FolderScope {
    orgId: string;
    workspaceId: string | null;
    ownerId: string;
}

async function getOrCreateDayFolder(parentId: string, dayName: string, scope: FolderScope): Promise<string> {
    const children = await prisma.folder.findMany({
        where: { parentId },
        select: { id: true, name: true },
        orderBy: { createdAt: 'asc' },
    });
    const existing = children.find((f) => f.name === dayName);
    if (existing) return existing.id;

    const created = await prisma.folder.create({
        data: { name: dayName, parentId, ...scope },
    });
    return created.id;
}

/**
 * Première utilisation d'un salon depuis ce correctif : adopte le plus ancien
 * dossier "#<salon>" (ou "<salon>") à la racine de l'espace, range ses
 * pièces jointes et celles des doublons créés par l'ancien code dans des
 * sous-dossiers par jour (date d'upload), puis supprime les doublons devenus
 * vides. Un doublon contenant autre chose (sous-dossier ajouté à la main)
 * est laissé tel quel.
 */
async function adoptLegacyFolders(thread: ThreadRef, scope: FolderScope): Promise<string | null> {
    const roots = await prisma.folder.findMany({
        where: { orgId: scope.orgId, workspaceId: scope.workspaceId, parentId: null },
        select: { id: true, name: true },
        orderBy: { createdAt: 'asc' },
    });
    const legacy = roots.filter((f) => f.name === `#${thread.name}` || f.name === thread.name);
    const [adopted, ...duplicates] = legacy;
    if (!adopted) return null;

    const sourceIds = [adopted.id, ...duplicates.map((f) => f.id)];
    const files = await prisma.storedFile.findMany({
        // Seules les pièces jointes de messages sont rangées : un fichier
        // déposé à la main dans le dossier du salon reste où il est.
        where: { folderId: { in: sourceIds }, messageId: { not: null } },
        select: { id: true, createdAt: true },
    });

    const byDay = new Map<string, string[]>();
    for (const file of files) {
        const day = attachmentDayFolderName(file.createdAt);
        byDay.set(day, [...(byDay.get(day) ?? []), file.id]);
    }
    for (const [day, fileIds] of byDay) {
        const dayFolderId = await getOrCreateDayFolder(adopted.id, day, scope);
        await prisma.storedFile.updateMany({
            where: { id: { in: fileIds } },
            data: { folderId: dayFolderId },
        });
    }

    for (const duplicate of duplicates) {
        const counts = await prisma.folder.findUnique({
            where: { id: duplicate.id },
            select: { _count: { select: { files: true, subFolders: true } } },
        });
        if (counts && counts._count.files === 0 && counts._count.subFolders === 0) {
            await prisma.folder.delete({ where: { id: duplicate.id } });
        }
    }

    return adopted.id;
}

async function getOrCreateThreadFolder(thread: ThreadRef, scope: FolderScope): Promise<string> {
    // Relu sous verrou : l'objet reçu par l'appelant peut dater d'avant la
    // création du dossier par un message précédent.
    const current = await prisma.thread.findUnique({
        where: { id: thread.id },
        select: { attachmentsFolderId: true },
    });
    if (current?.attachmentsFolderId) {
        // Le dossier a pu être supprimé depuis le gestionnaire de fichiers.
        const folder = await prisma.folder.findUnique({
            where: { id: current.attachmentsFolderId },
            select: { id: true },
        });
        if (folder) return folder.id;
    }

    const folderId = await adoptLegacyFolders(thread, scope)
        ?? (await prisma.folder.create({ data: { name: `#${thread.name}`, ...scope } })).id;

    await prisma.thread.update({
        where: { id: thread.id },
        data: { attachmentsFolderId: folderId },
    });
    return folderId;
}

/**
 * Dossier "#<salon>/<AAAA-MM-JJ>" où ranger les pièces jointes d'un message
 * envoyé à `sentAt`. Crée (ou répare) l'arborescence au besoin.
 */
export async function ensureThreadAttachmentsFolder(
    thread: ThreadRef,
    orgId: string,
    ownerId: string,
    sentAt: Date
): Promise<string> {
    const scope: FolderScope = { orgId, workspaceId: thread.workspaceId, ownerId };
    return withLock(`thread-attachments:${thread.id}`, async () => {
        const threadFolderId = await getOrCreateThreadFolder(thread, scope);
        return getOrCreateDayFolder(threadFolderId, attachmentDayFolderName(sentAt), scope);
    });
}
