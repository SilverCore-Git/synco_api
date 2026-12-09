import { createHash, timingSafeEqual } from 'crypto';
import { Prisma, type ShareLink } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { getAdminClient } from '@/lib/keycloak.js';
import { io } from '@/websocket/ws.js';
import { fileManager } from '@/cdn/FileManager.js';
import { cdnConfig } from '@/cdn/cdnConfig.js';
import { signDownloadTicket, DOWNLOAD_TICKET_TTL_SECS } from '@/cdn/cdnTickets.js';
import { linkTicketSub, revokeLinkTickets } from '@/cdn/cdnClient.js';
import { createAndSendNotification } from '@/services/notificationService.js';
import { ok, fail, type ServiceResult } from '@/services/ai/serviceResult.js';
import {
    RankCache, canManageLink, canShareFile, canShareFolder, folderSubtree, isLinkActive, isLinkLive, isLinkServable,
    servableFileIds, shareableFileSelect, shareableFolderSelect,
} from './access.js';
import { LINK_LIMITS, type CreateLinkInput, type ItemInput, type RecipientInput, type UpdateLinkInput } from './schemas.js';

/**
 * Liens de téléchargement (vibe/features/DOWNLOAD_LINKS_FEATURE.md).
 *
 * Le serveur ne voit jamais le secret d'un lien : il stocke des chiffrés
 * (DEK sous KEK_lien, secret sous la clé d'espace ou la clé publique d'un
 * destinataire) et l'empreinte SHA-256 de la preuve d'accès AUTH_lien.
 * Toute réponse d'accès refusé côté public est le même 404.
 */

const NOT_FOUND = 'Lien invalide ou expiré.';

/** Échecs de preuve d'accès sur 24 h au-delà desquels le lien est suspendu. */
export const SUSPEND_AFTER_FAILURES = 100;

const sha256Hex = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** Empreinte d'une clé publique telle que stockée (JWK sérialisé). */
export const publicKeyFingerprint = (publicKey: string) => sha256Hex(publicKey);

function authMatches(link: Pick<ShareLink, 'authHash'>, auth: string): boolean {
    if (!link.authHash) return false;
    const expected = Buffer.from(link.authHash, 'hex');
    const actual = createHash('sha256').update(Buffer.from(auth, 'base64url')).digest();
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function logEvent(linkId: string, type: string, extra: { itemId?: string; userId?: string } = {}): Promise<void> {
    await prisma.shareLinkEvent.create({ data: { linkId, type, ...extra } }).catch((error) => {
        console.error('[shareLinks] journal :', error);
    });
}

// ---------------------------------------------------------------------------
// Création et gestion (membres de l'organisation)
// ---------------------------------------------------------------------------

export interface RecipientCandidate {
    userId: string;
    name: string;
    avatarUrl: string | null;
    publicKey: string;
    fingerprint: string;
}

/**
 * Utilisateur Synco désigné par son e-mail. L'e-mail est chiffré en base de
 * façon non déterministe : la recherche passe par Keycloak (username ==
 * email), côté serveur, exacte uniquement.
 */
export async function lookupRecipient(actorId: string, orgId: string, email: string): Promise<ServiceResult<RecipientCandidate>> {
    if ((await new RankCache().rank(orgId, actorId)) < 0) return fail(403, 'Accès refusé.');

    const client = await getAdminClient();
    const matches = await client.users.find({ email, exact: true, max: 2 });
    const account = matches.find(u => u.email?.toLowerCase() === email && u.enabled !== false);
    const notFound = fail(404, 'Aucun compte Synco prêt à recevoir un partage avec cette adresse.');
    if (!account?.id) return notFound;
    if (account.id === actorId) return fail(400, 'Vous ne pouvez pas partager avec vous-même.');

    const user = await prisma.user.findUnique({
        where: { id: account.id },
        select: { id: true, name: true, avatarUrl: true, publicKey: true, bannedAt: true },
    });
    // Sans clé publique (code PIN jamais configuré), impossible de lui chiffrer le secret.
    if (!user || user.bannedAt || !user.publicKey) return notFound;

    return ok({ userId: user.id, name: user.name, avatarUrl: user.avatarUrl ?? null, publicKey: user.publicKey, fingerprint: publicKeyFingerprint(user.publicKey) });
}

/** L'acteur peut-il créer un lien sur cet élément ? (affichage de l'action dans l'app) */
export async function canShareTarget(actorId: string, orgId: string, target: { fileId?: string; folderId?: string }): Promise<ServiceResult<{ canShare: boolean }>> {
    const ranks = new RankCache();
    if (target.fileId) {
        const file = await prisma.storedFile.findUnique({ where: { id: target.fileId }, select: shareableFileSelect });
        return ok({ canShare: !!file && file.orgId === orgId && await canShareFile(actorId, file, ranks) });
    }
    const folder = await prisma.folder.findUnique({ where: { id: target.folderId! }, select: shareableFolderSelect });
    return ok({ canShare: !!folder && folder.orgId === orgId && await canShareFolder(actorId, folder, ranks) });
}

export interface LinkCandidate {
    id: string;
    originalName: string;
    mimeType: string;
    size: number;
    iv: string;
    encryptedFileKey: string;
    keyVersion: number;
    /** Chemin relatif dans le dossier partagé ("" pour sa racine ou un lien de fichier). */
    path: string;
}

/**
 * Ce qu'un lien sur `target` peut couvrir pour l'acteur : les fichiers qu'il
 * a le droit de partager, avec leur DEK emballée par la clé d'espace, pour que
 * son navigateur la ré-emballe sous la clé du lien. `excluded` compte les
 * fichiers du dossier qu'il ne peut pas partager (propriétaire au-dessus de lui).
 */
export async function listCandidates(
    actorId: string,
    orgId: string,
    target: { fileId?: string; folderId?: string },
): Promise<ServiceResult<{ workspaceId: string; files: LinkCandidate[]; excluded: number; truncated: boolean }>> {
    const ranks = new RankCache();
    const fileSelect = { ...shareableFileSelect, originalName: true, mimeType: true, size: true, iv: true, encryptedFileKey: true, keyVersion: true } as const;
    const toCandidate = (f: Prisma.StoredFileGetPayload<{ select: typeof fileSelect }>, path: string): LinkCandidate => ({
        id: f.id, originalName: f.originalName, mimeType: f.mimeType, size: Number(f.size), iv: f.iv,
        encryptedFileKey: f.encryptedFileKey, keyVersion: f.keyVersion, path,
    });

    if (target.fileId) {
        const file = await prisma.storedFile.findUnique({ where: { id: target.fileId }, select: fileSelect });
        if (!file || file.orgId !== orgId || !(await canShareFile(actorId, file, ranks))) {
            return fail(403, 'Seul le propriétaire du fichier, ou un rôle au-dessus du sien, peut le partager.');
        }
        return ok({ workspaceId: file.workspaceId!, files: [toCandidate(file, '')], excluded: 0, truncated: false });
    }

    const folder = target.folderId
        ? await prisma.folder.findUnique({ where: { id: target.folderId }, select: shareableFolderSelect })
        : null;
    if (!folder || folder.orgId !== orgId || !(await canShareFolder(actorId, folder, ranks))) {
        return fail(403, 'Seul le propriétaire du dossier, ou un rôle au-dessus du sien, peut le partager.');
    }
    const workspaceId = folder.workspaceId!;
    const subtree = await folderSubtree(folder.id, workspaceId);
    const folders = await prisma.folder.findMany({ where: { id: { in: [...subtree] } }, select: { id: true, name: true, parentId: true } });
    const byId = new Map(folders.map(f => [f.id, f]));
    const pathOf = (folderId: string): string => {
        const parts: string[] = [];
        for (let id: string | null = folderId; id && id !== folder.id; id = byId.get(id)?.parentId ?? null) {
            parts.unshift(byId.get(id)?.name ?? '');
        }
        return parts.join('/');
    };

    const files = await prisma.storedFile.findMany({
        where: { folderId: { in: [...subtree] }, workspaceId },
        select: fileSelect,
        orderBy: { createdAt: 'asc' },
        take: LINK_LIMITS.maxItems + 1000,
    });
    const shareable: LinkCandidate[] = [];
    let excluded = 0;
    for (const file of files) {
        if (await canShareFile(actorId, file, ranks)) shareable.push(toCandidate(file, pathOf(file.folderId!)));
        else excluded++;
    }
    const truncated = shareable.length > LINK_LIMITS.maxItems;
    return ok({ workspaceId, files: shareable.slice(0, LINK_LIMITS.maxItems), excluded, truncated });
}

/** Les destinataires existent, ne sont pas bannis, et la clé utilisée est leur clé actuelle. */
async function checkRecipients(actorId: string, recipients: RecipientInput[]): Promise<string | null> {
    if (recipients.length === 0) return null;
    if (recipients.some(r => r.userId === actorId)) return 'Vous ne pouvez pas partager avec vous-même.';
    const users = await prisma.user.findMany({
        where: { id: { in: recipients.map(r => r.userId) } },
        select: { id: true, publicKey: true, bannedAt: true },
    });
    const byId = new Map(users.map(u => [u.id, u]));
    for (const recipient of recipients) {
        const user = byId.get(recipient.userId);
        if (!user || user.bannedAt || !user.publicKey) return 'Destinataire introuvable.';
        if (publicKeyFingerprint(user.publicKey) !== recipient.keyFingerprint) {
            return 'La clé d\'un destinataire a changé : recommencez le partage.';
        }
    }
    return null;
}

/**
 * Les fichiers envoyés par le client sont-ils bien dans la cible du lien et
 * partageables par l'acteur ? Le client ne décide jamais de ce que le lien
 * couvre au-delà de ses droits.
 */
async function checkItems(
    actorId: string,
    target: { fileId?: string | null; folderId?: string | null; workspaceId: string },
    items: ItemInput[],
    ranks: RankCache,
): Promise<boolean> {
    if (items.length === 0) return true;
    const files = await prisma.storedFile.findMany({ where: { id: { in: items.map(i => i.fileId) } }, select: shareableFileSelect });
    if (files.length !== items.length) return false;
    const subtree = target.folderId ? await folderSubtree(target.folderId, target.workspaceId) : null;
    for (const file of files) {
        if (file.workspaceId !== target.workspaceId) return false;
        if (target.fileId ? file.id !== target.fileId : !(file.folderId && subtree!.has(file.folderId))) return false;
        if (!(await canShareFile(actorId, file, ranks))) return false;
    }
    return true;
}

async function notifyRecipients(linkId: string, actorId: string, recipientIds: string[]): Promise<void> {
    if (recipientIds.length === 0) return;
    const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { name: true } });
    for (const userId of recipientIds) {
        try {
            const notification = await createAndSendNotification({
                userId,
                senderId: actorId,
                type: 'CUSTOM',
                title: 'Fichier partagé avec vous',
                body: `${actor?.name ?? 'Quelqu\'un'} a partagé un élément avec vous.`,
                data: { type: 'SHARE_LINK', linkId, route: `/shared/${linkId}` },
            });
            io.to(`user:${userId}`).emit('notification:push', notification);
        } catch (error) {
            console.error('[shareLinks] notification :', error);
        }
    }
}

function checkExpiry(expiresAt: Date, now = Date.now()): string | null {
    const lifetime = expiresAt.getTime() - now;
    if (lifetime < LINK_LIMITS.minLifetimeMs) return 'Date d\'expiration trop proche.';
    if (lifetime > LINK_LIMITS.maxLifetimeMs) return 'Un lien expire au plus tard dans 90 jours.';
    return null;
}

export async function createLink(actorId: string, orgId: string, input: CreateLinkInput): Promise<ServiceResult<{ id: string }>> {
    const expiryError = checkExpiry(input.expiresAt);
    if (expiryError) return fail(400, expiryError);

    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { features: true } });
    if (!org?.features.includes('files')) return fail(403, 'Le module Fichiers est désactivé pour cette organisation.');

    const ranks = new RankCache();
    let workspaceId: string;
    if (input.fileId) {
        const file = await prisma.storedFile.findUnique({ where: { id: input.fileId }, select: shareableFileSelect });
        if (!file || file.orgId !== orgId || !(await canShareFile(actorId, file, ranks))) {
            return fail(403, 'Seul le propriétaire du fichier, ou un rôle au-dessus du sien, peut le partager.');
        }
        workspaceId = file.workspaceId!;
    } else {
        const folder = await prisma.folder.findUnique({ where: { id: input.folderId! }, select: shareableFolderSelect });
        if (!folder || folder.orgId !== orgId || !(await canShareFolder(actorId, folder, ranks))) {
            return fail(403, 'Seul le propriétaire du dossier, ou un rôle au-dessus du sien, peut le partager.');
        }
        workspaceId = folder.workspaceId!;
    }

    if (!(await checkItems(actorId, { fileId: input.fileId, folderId: input.folderId, workspaceId }, input.items, ranks))) {
        return fail(403, 'Un des fichiers ne peut pas être partagé par vous.');
    }
    const recipientError = await checkRecipients(actorId, input.recipients ?? []);
    if (recipientError) return fail(400, recipientError);

    const active = await prisma.shareLink.count({
        where: { createdById: actorId, revokedAt: null, expiresAt: { gt: new Date() } },
    });
    if (active >= LINK_LIMITS.maxActiveLinksPerUser) return fail(429, 'Trop de liens actifs : révoquez-en avant d\'en créer.');

    try {
        await prisma.shareLink.create({
            data: {
                id: input.id,
                mode: input.mode,
                orgId,
                createdById: actorId,
                fileId: input.fileId ?? null,
                folderId: input.folderId ?? null,
                workspaceId,
                keyVersion: input.keyVersion,
                wrappedSecret: input.wrappedSecret,
                authHash: input.authHash ?? null,
                kdfSalt: input.kdf?.salt ?? null,
                kdfIterations: input.kdf?.iterations ?? null,
                expiresAt: input.expiresAt,
                maxDownloads: input.maxDownloads ?? null,
                items: { create: input.items },
                recipients: { create: input.recipients ?? [] },
            },
        });
    } catch (error) {
        // Identifiant tiré par le client déjà pris : il en tire un autre.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return fail(409, 'Identifiant déjà utilisé.');
        throw error;
    }

    await notifyRecipients(input.id, actorId, (input.recipients ?? []).map(r => r.userId));
    return ok({ id: input.id });
}

const linkSummarySelect = {
    id: true, mode: true, orgId: true, createdById: true, fileId: true, folderId: true, workspaceId: true,
    keyVersion: true, wrappedSecret: true, kdfSalt: true, kdfIterations: true,
    expiresAt: true, maxDownloads: true, downloadCount: true, revokedAt: true, suspendedAt: true,
    lastAccessAt: true, createdAt: true,
    createdBy: { select: { id: true, name: true, avatarUrl: true } },
    recipients: { select: { userId: true, user: { select: { name: true, avatarUrl: true } } } },
    items: { select: { stale: true } },
    file: { select: { originalName: true } },
    folder: { select: { name: true } },
} as const satisfies Prisma.ShareLinkSelect;

type LinkSummaryRow = Prisma.ShareLinkGetPayload<{ select: typeof linkSummarySelect }>;

function toSummary(link: LinkSummaryRow, revealSecret: boolean) {
    const { items, recipients, wrappedSecret, kdfSalt, kdfIterations, file, folder, ...rest } = link;
    return {
        ...rest,
        // Nom de l'élément : comme le secret, seulement pour les membres de son espace.
        targetName: revealSecret ? (file?.originalName ?? folder?.name ?? null) : null,
        // Le secret reste chiffré par la clé d'espace : on ne le donne
        // qu'aux membres de l'espace, les seuls à pouvoir l'ouvrir.
        wrappedSecret: revealSecret ? wrappedSecret : null,
        kdf: kdfSalt && kdfIterations ? { salt: kdfSalt, iterations: kdfIterations } : null,
        itemCount: items.length,
        staleCount: items.filter(i => i.stale).length,
        recipients: recipients.map(r => ({ userId: r.userId, name: r.user.name, avatarUrl: r.user.avatarUrl })),
        live: isLinkLive(link),
    };
}

async function isWorkspaceMember(userId: string, workspaceId: string): Promise<boolean> {
    const space = await prisma.workSpace.findUnique({ where: { id: workspaceId }, select: { ownerId: true, membersId: true } });
    return !!space && (space.ownerId === userId || space.membersId.includes(userId));
}

export async function listLinks(
    actorId: string,
    orgId: string,
    query: { fileId?: string; folderId?: string; scope: 'mine' | 'all' },
): Promise<ServiceResult<ReturnType<typeof toSummary>[]>> {
    const ranks = new RankCache();
    if ((await ranks.rank(orgId, actorId)) < 0) return fail(403, 'Accès refusé.');

    const rows = await prisma.shareLink.findMany({
        where: {
            orgId,
            ...(query.scope === 'mine' ? { createdById: actorId } : {}),
            ...(query.fileId ? { fileId: query.fileId } : {}),
            ...(query.folderId ? { folderId: query.folderId } : {}),
        },
        select: linkSummarySelect,
        orderBy: { createdAt: 'desc' },
        take: 500,
    });

    const result = [];
    const membership = new Map<string, Promise<boolean>>();
    for (const row of rows) {
        if (!(await canManageLink(actorId, row, ranks))) continue;
        let member = membership.get(row.workspaceId);
        if (!member) membership.set(row.workspaceId, member = isWorkspaceMember(actorId, row.workspaceId));
        result.push(toSummary(row, await member));
    }
    return ok(result);
}

async function loadManagedLink(actorId: string, orgId: string, linkId: string, ranks: RankCache) {
    const link = await prisma.shareLink.findUnique({ where: { id: linkId }, select: linkSummarySelect });
    if (!link || link.orgId !== orgId || !(await canManageLink(actorId, link, ranks))) return null;
    return link;
}

export async function getLink(actorId: string, orgId: string, linkId: string) {
    const link = await loadManagedLink(actorId, orgId, linkId, new RankCache());
    if (!link) return fail(404, 'Lien introuvable.');
    const [items, events] = await Promise.all([
        prisma.shareLinkItem.findMany({ where: { linkId }, select: { id: true, fileId: true, stale: true, sealedMeta: true, updatedAt: true } }),
        prisma.shareLinkEvent.findMany({ where: { linkId }, orderBy: { createdAt: 'desc' }, take: 200, select: { type: true, itemId: true, userId: true, createdAt: true } }),
    ]);
    return ok({ ...toSummary(link, await isWorkspaceMember(actorId, link.workspaceId)), items, events });
}

export async function updateLink(actorId: string, orgId: string, linkId: string, input: UpdateLinkInput): Promise<ServiceResult<{ id: string }>> {
    const ranks = new RankCache();
    const link = await loadManagedLink(actorId, orgId, linkId, ranks);
    if (!link) return fail(404, 'Lien introuvable.');
    if (link.revokedAt || link.suspendedAt) return fail(409, 'Ce lien est révoqué ou suspendu : créez-en un nouveau.');

    // Comptée depuis la création : prolonger un lien ne repousse pas la limite de 90 jours.
    if (input.expiresAt) {
        if (input.expiresAt.getTime() < Date.now() + LINK_LIMITS.minLifetimeMs) return fail(400, 'Date d\'expiration trop proche.');
        if (input.expiresAt.getTime() > link.createdAt.getTime() + LINK_LIMITS.maxLifetimeMs) {
            return fail(400, 'Un lien expire au plus tard 90 jours après sa création.');
        }
    }

    const upsert = input.items?.upsert ?? [];
    if (!(await checkItems(actorId, link, upsert, ranks))) return fail(403, 'Un des fichiers ne peut pas être partagé par vous.');
    if (link.fileId && (input.items?.remove.length ?? 0) > 0) return fail(400, 'Un lien de fichier garde son fichier.');

    const add = input.recipients?.add ?? [];
    const remove = input.recipients?.remove ?? [];
    if ((add.length || remove.length) && link.mode !== 'USERS') return fail(400, 'Ce lien n\'a pas de destinataires.');
    const recipientError = await checkRecipients(actorId, add);
    if (recipientError) return fail(400, recipientError);
    const remaining = new Set(link.recipients.map(r => r.userId));
    for (const id of remove) remaining.delete(id);
    for (const r of add) remaining.add(r.userId);
    if (link.mode === 'USERS' && remaining.size === 0) return fail(400, 'Au moins un destinataire : sinon, révoquez le lien.');
    if (remaining.size > LINK_LIMITS.maxRecipients) return fail(400, 'Trop de destinataires.');

    const existing = new Set(link.recipients.map(r => r.userId));
    const newRecipients = add.filter(r => !existing.has(r.userId));

    await prisma.$transaction([
        prisma.shareLink.update({
            where: { id: linkId },
            data: {
                ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
                ...(input.maxDownloads !== undefined ? { maxDownloads: input.maxDownloads } : {}),
            },
        }),
        ...upsert.map(item => prisma.shareLinkItem.upsert({
            where: { linkId_fileId: { linkId, fileId: item.fileId } },
            create: { linkId, ...item },
            update: { wrappedDek: item.wrappedDek, sealedMeta: item.sealedMeta, stale: false },
        })),
        prisma.shareLinkItem.deleteMany({ where: { linkId, fileId: { in: input.items?.remove ?? [] } } }),
        prisma.shareLinkRecipient.deleteMany({ where: { linkId, userId: { in: remove } } }),
        ...add.map(r => prisma.shareLinkRecipient.upsert({
            where: { linkId_userId: { linkId, userId: r.userId } },
            create: { linkId, ...r },
            update: { wrappedSecret: r.wrappedSecret, keyFingerprint: r.keyFingerprint },
        })),
    ]);

    // Un destinataire retiré ne doit plus finir un téléchargement en cours.
    if (remove.length > 0 || (input.items?.remove.length ?? 0) > 0) await revokeLinkTickets(linkId);
    await notifyRecipients(linkId, actorId, newRecipients.map(r => r.userId));
    return ok({ id: linkId });
}

export async function revokeLink(actorId: string, orgId: string, linkId: string): Promise<ServiceResult<{ id: string }>> {
    const link = await loadManagedLink(actorId, orgId, linkId, new RankCache());
    if (!link) return fail(404, 'Lien introuvable.');
    if (!link.revokedAt) {
        await prisma.shareLink.update({ where: { id: linkId }, data: { revokedAt: new Date() } });
        await revokeLinkTickets(linkId);
        await logEvent(linkId, 'REVOKED', { userId: actorId });
    }
    return ok({ id: linkId });
}

// ---------------------------------------------------------------------------
// Ouverture et téléchargement (destinataires, public)
// ---------------------------------------------------------------------------

const linkStateSelect = {
    id: true, mode: true, orgId: true, createdById: true, fileId: true, folderId: true, workspaceId: true,
    expiresAt: true, maxDownloads: true, downloadCount: true, revokedAt: true, suspendedAt: true,
    authHash: true, kdfSalt: true, kdfIterations: true,
} as const satisfies Prisma.ShareLinkSelect;

type LinkStateRow = Prisma.ShareLinkGetPayload<{ select: typeof linkStateSelect }>;

/** Identité de la DEK pour l'AAD de son emballage : fileUid (v3), sinon l'id du fichier. */
function fileKeyParts(file: { id: string; encryptedFileKey: string }): { fileRef: string; manifest: string | null } {
    if (file.encryptedFileKey.startsWith('v3:')) {
        const [uid, , manifest] = file.encryptedFileKey.slice(3).split(':');
        if (uid && manifest) return { fileRef: uid, manifest };
    }
    return { fileRef: `file:${file.id}`, manifest: null };
}

export interface OpenedLinkItem {
    id: string;
    fileRef: string;
    manifest: string | null;
    iv: string;
    size: number;
    wrappedDek: string;
    sealedMeta: string;
}

async function servedItems(link: LinkStateRow, ranks: RankCache): Promise<OpenedLinkItem[]> {
    const items = await prisma.shareLinkItem.findMany({
        where: { linkId: link.id, stale: false },
        select: { id: true, fileId: true, wrappedDek: true, sealedMeta: true, file: { select: { id: true, encryptedFileKey: true, iv: true, size: true } } },
        orderBy: { createdAt: 'asc' },
    });
    const allowed = await servableFileIds(link, items.map(i => i.fileId), ranks);
    return items.filter(i => allowed.has(i.fileId)).map(i => ({
        id: i.id,
        ...fileKeyParts(i.file),
        iv: i.file.iv,
        size: Number(i.file.size),
        wrappedDek: i.wrappedDek,
        sealedMeta: i.sealedMeta,
    }));
}

/**
 * Téléchargements déjà comptés : une reprise, un renouvellement de ticket
 * ou des plages parallèles du même fichier par la même personne ne
 * consomment qu'un crédit (fenêtre glissante = durée d'un ticket).
 */
const counted = new Map<string, number>();
const COUNT_WINDOW_MS = DOWNLOAD_TICKET_TTL_SECS * 1000;

function isCounted(key: string, now = Date.now()): boolean {
    const at = counted.get(key);
    return at !== undefined && now - at <= COUNT_WINDOW_MS;
}

function markCounted(key: string, now = Date.now()): void {
    if (counted.size > 50_000) {
        for (const [k, at] of counted) if (now - at > COUNT_WINDOW_MS) counted.delete(k);
    }
    counted.set(key, now);
}

/** Pour les tests. */
export const resetDownloadCounter = () => counted.clear();

export interface LinkDownload {
    blobId: string;
    download: { url: string; ticket: string; expiresAt: number };
}

async function issueDownload(link: LinkStateRow, itemId: string, actorKey: string, userId?: string): Promise<ServiceResult<LinkDownload>> {
    const ranks = new RankCache();
    const countKey = `${link.id}:${itemId}:${actorKey}`;
    const resuming = isCounted(countKey);
    if (!(await isLinkServable(link, ranks, { resuming }))) return fail(404, NOT_FOUND);

    const item = await prisma.shareLinkItem.findFirst({
        where: { id: itemId, linkId: link.id, stale: false },
        select: { id: true, fileId: true, file: { select: { blobId: true } } },
    });
    if (!item || !(await servableFileIds(link, [item.fileId], ranks)).has(item.fileId)) return fail(404, NOT_FOUND);

    const blob = await fileManager.statBlob(item.file.blobId);
    if (!blob) return fail(404, NOT_FOUND);

    if (resuming) {
        markCounted(countKey); // fenêtre glissante : un long téléchargement reste une reprise
    } else {
        // Conditionnel : deux téléchargements simultanés ne dépassent pas la limite.
        const { count } = await prisma.shareLink.updateMany({
            where: {
                id: link.id,
                OR: [{ maxDownloads: null }, { downloadCount: { lt: prisma.shareLink.fields.maxDownloads } }],
            },
            data: { downloadCount: { increment: 1 }, lastAccessAt: new Date() },
        });
        if (count === 0) return fail(404, NOT_FOUND);
        markCounted(countKey);
        await logEvent(link.id, 'DOWNLOAD', { itemId: item.id, userId });
    }

    const signed = signDownloadTicket({ fid: item.file.blobId, sub: linkTicketSub(link.id), size: blob.size, mtimeNs: blob.mtimeNs });
    return ok({
        blobId: item.file.blobId,
        download: { url: `${cdnConfig().publicUrl}/v1/files/${item.file.blobId}`, ...signed },
    });
}

// --- Destinataires (comptes Synco) -----------------------------------------

async function loadRecipientLink(userId: string, linkId: string): Promise<{ link: LinkStateRow; wrappedSecret: string } | null> {
    const link = await prisma.shareLink.findUnique({ where: { id: linkId }, select: linkStateSelect });
    if (!link || link.mode !== 'USERS') return null;
    const recipient = await prisma.shareLinkRecipient.findUnique({
        where: { linkId_userId: { linkId, userId } },
        select: { wrappedSecret: true },
    });
    return recipient ? { link, wrappedSecret: recipient.wrappedSecret } : null;
}

export async function listReceived(userId: string) {
    const rows = await prisma.shareLinkRecipient.findMany({
        where: { userId, link: { revokedAt: null, suspendedAt: null, expiresAt: { gt: new Date() } } },
        select: {
            createdAt: true,
            link: {
                select: {
                    id: true, expiresAt: true, fileId: true, folderId: true,
                    createdBy: { select: { id: true, name: true, avatarUrl: true } },
                    organization: { select: { id: true, name: true, logo: true } },
                },
            },
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
    });
    return ok(rows.map(r => ({
        id: r.link.id,
        kind: r.link.fileId ? 'file' as const : 'folder' as const,
        expiresAt: r.link.expiresAt,
        sharedAt: r.createdAt,
        sharedBy: r.link.createdBy,
        organization: r.link.organization,
    })));
}

export async function openForRecipient(userId: string, linkId: string) {
    const found = await loadRecipientLink(userId, linkId);
    const ranks = new RankCache();
    if (!found || !(await isLinkServable(found.link, ranks))) return fail(404, NOT_FOUND);

    await prisma.shareLink.update({ where: { id: linkId }, data: { lastAccessAt: new Date() } });
    await logEvent(linkId, 'OPEN', { userId });
    return ok({
        id: linkId,
        kind: found.link.fileId ? 'file' as const : 'folder' as const,
        expiresAt: found.link.expiresAt,
        wrappedSecret: found.wrappedSecret,
        items: await servedItems(found.link, ranks),
    });
}

export async function downloadForRecipient(userId: string, linkId: string, itemId: string) {
    const found = await loadRecipientLink(userId, linkId);
    if (!found) return fail(404, NOT_FOUND);
    return issueDownload(found.link, itemId, `user:${userId}`, userId);
}

// --- Public (sans compte) --------------------------------------------------

/** Ce qu'il faut pour dériver les clés : le type de lien et les paramètres du mot de passe. Rien d'autre. */
export async function publicInfo(linkId: string) {
    const link = await prisma.shareLink.findUnique({ where: { id: linkId }, select: linkStateSelect });
    if (!link || !(await isLinkServable(link))) return fail(404, NOT_FOUND);
    return ok({
        mode: link.mode,
        kdf: link.kdfSalt && link.kdfIterations ? { alg: 'pbkdf2-sha256' as const, salt: link.kdfSalt, iterations: link.kdfIterations } : null,
    });
}

/** Mauvaise preuve : journalisée ; au-delà du seuil sur 24 h, le lien est suspendu. */
async function recordAuthFailure(link: LinkStateRow): Promise<void> {
    await logEvent(link.id, 'AUTH_FAILED');
    const failures = await prisma.shareLinkEvent.count({
        where: { linkId: link.id, type: 'AUTH_FAILED', createdAt: { gt: new Date(Date.now() - 24 * 3600 * 1000) } },
    });
    if (failures < SUSPEND_AFTER_FAILURES || link.suspendedAt) return;

    const { count } = await prisma.shareLink.updateMany({ where: { id: link.id, suspendedAt: null }, data: { suspendedAt: new Date() } });
    if (count === 0) return;
    await revokeLinkTickets(link.id);
    await logEvent(link.id, 'SUSPENDED');
    try {
        const notification = await createAndSendNotification({
            userId: link.createdById,
            senderId: link.createdById,
            type: 'CUSTOM',
            title: 'Lien de téléchargement suspendu',
            body: 'Trop de tentatives d\'accès avec un mauvais mot de passe : le lien a été suspendu par précaution.',
            data: { type: 'SHARE_LINK_SUSPENDED', linkId: link.id, orgId: link.orgId },
        });
        io.to(`user:${link.createdById}`).emit('notification:push', notification);
    } catch (error) {
        console.error('[shareLinks] notification de suspension :', error);
    }
}

async function loadPublicLink(linkId: string, auth: string): Promise<LinkStateRow | null> {
    const link = await prisma.shareLink.findUnique({ where: { id: linkId }, select: linkStateSelect });
    if (!link || link.mode === 'USERS' || !isLinkActive(link)) return null;
    if (!authMatches(link, auth)) {
        await recordAuthFailure(link);
        return null;
    }
    return link;
}

export async function publicOpen(linkId: string, auth: string) {
    const link = await loadPublicLink(linkId, auth);
    const ranks = new RankCache();
    if (!link || !(await isLinkServable(link, ranks))) return fail(404, NOT_FOUND);

    await prisma.shareLink.update({ where: { id: linkId }, data: { lastAccessAt: new Date() } });
    await logEvent(linkId, 'OPEN');
    return ok({
        kind: link.fileId ? 'file' as const : 'folder' as const,
        expiresAt: link.expiresAt,
        items: await servedItems(link, ranks),
    });
}

export async function publicDownload(linkId: string, itemId: string, auth: string, actorKey: string) {
    const link = await loadPublicLink(linkId, auth);
    if (!link) return fail(404, NOT_FOUND);
    return issueDownload(link, itemId, actorKey);
}
