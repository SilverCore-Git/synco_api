import { randomUUID } from 'crypto';
import { Prisma, type CdnTransfer, type StoredFile } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { cdnConfig } from './cdnConfig.js';
import { abortCdnUpload } from './cdnClient.js';
import { isValidGeometry, partCount, signUploadTicket, UPLOAD_TICKET_TTL_SECS } from './cdnTickets.js';
import { canWriteStoredFile } from './fileAccess.js';
import { emitFileEvent } from './fileEvents.js';
import { fileManager, toFileResponse } from './FileManager.js';
import { openTransferWithQuota } from './storageQuota.js';
import { resolveUploadTarget, type UploadTargetInput } from './uploadTarget.js';
import { guardSpaceWriteTx, guardThreadWriteTx, type TxClient, type WriteGuard } from '@/services/keyRotation/keyRotationService.js';
import { recordPlanUploadFinalized } from '@/services/aiRuntime/actionPlanHeader.js';
import { FILE_LOCKED, activeRequestWhere, isFileLockedForSignature } from '@/services/signature/fileLock.js';

/**
 * Transferts vers synco_cdn.
 *
 *   1. Ouverture (client → API) : droits, quota, CdnTransfer OPEN, ticket.
 *   2. Envoi des parts (client → CDN, sans l'API).
 *   3. Finalisation (CDN → API, /internal/cdn/uploads/:tid/complete) :
 *      droits rejoués, StoredFile créé (ou blob remplacé), COMPLETED.
 *
 * Deux sortes de transferts :
 *   - création : un nouveau fichier, dont l'id est fixé dès l'ouverture ;
 *   - remplacement : nouveau contenu d'un fichier existant (édition). Le
 *     nouveau blob est écrit à côté de l'ancien, puis blobId bascule.
 *
 * Une demande de signature en attente verrouille le contenu du fichier
 * (E_SIGNATURE_FEATURE.md §3.2) : seul le PDF signé de cette demande le
 * remplace (openSignedReplaceTransfer), et le blob préparé est conservé.
 */

/** Un transfert OPEN expiré n'est abandonné qu'après ce délai : le CDN
 *  garde ses sessions 1 h de plus que le ticket, et rappelle l'API jusqu'à
 *  une réponse définitive (panne de l'API pendant la finalisation). */
export const OPEN_TRANSFER_GRACE_MS = 3 * 60 * 60 * 1000;

const MAX_CHUNK_SIZE = 64 * 1024 * 1024;
const GCM_TAG_LENGTH = 16;

export class TransferError extends Error {
    constructor(public status: number, message: string) {
        super(message);
        this.name = 'TransferError';
    }
}

/**
 * Format E2EE v2 (synco_app/src/assets/utils/chunkedCryptoCore.ts) :
 * iv = "v2:<chunkSize>:<préfixe de nonce de 8 octets en base64>". Chaque
 * morceau chiffré fait chunkSize + 16 octets (le dernier est plus court).
 */
export function parseV2Iv(iv: string): { chunkSize: number } | null {
    const match = /^v2:(\d{1,9}):[A-Za-z0-9+/]{11}=$/.exec(iv);
    if (!match) return null;
    const chunkSize = Number(match[1]);
    return chunkSize > 0 && chunkSize <= MAX_CHUNK_SIZE ? { chunkSize } : null;
}

/**
 * Cohérence entre la géométrie déclarée et le format v2 : chaque part
 * contient un nombre entier de morceaux chiffrés, et la taille est celle
 * d'un chiffré possible (au moins un tag par morceau).
 */
export function isConsistentV2(size: number, partSize: number, chunkSize: number): boolean {
    const encryptedChunk = chunkSize + GCM_TAG_LENGTH;
    const chunks = Math.max(1, Math.ceil(size / encryptedChunk));
    return partSize % encryptedChunk === 0 && size >= chunks * GCM_TAG_LENGTH;
}

const SAFE_MIME = /^[\w.+-]{1,127}\/[\w.+-]{1,127}$/;
export const sanitizeMimeType = (mimeType: string | undefined) =>
    mimeType && SAFE_MIME.test(mimeType) ? mimeType.toLowerCase() : 'application/octet-stream';

export interface E2eeContent {
    size: number;
    partSize: number;
    mimeType?: string;
    encryptedFileKey: string;
    keyVersion: number;
    iv: string;
}

export interface CreateTransferInput extends E2eeContent, UploadTargetInput {
    // Requis sauf pour une pièce jointe de ticket de support (orgId absent,
    // supportTicketId présent) — revérifié dans openCreateTransfer.
    orgId?: string;
    fileName: string;
}

export interface TransferTicket {
    tid: string;
    fileId: string;
    cdnUrl: string;
    ticket: string;
    expiresAt: number;
    size: number;
    partSize: number;
    partCount: number;
}

function validateContent(content: E2eeContent): void {
    const v2 = parseV2Iv(content.iv);
    if (!v2) {
        throw new TransferError(400, 'Format de chiffrement non pris en charge (v2 attendu).');
    }
    if (!isValidGeometry(content.size, content.partSize, cdnConfig().maxFileBytes)) {
        throw new TransferError(400, 'Taille de fichier ou de part hors limites.');
    }
    if (!isConsistentV2(content.size, content.partSize, v2.chunkSize)) {
        throw new TransferError(400, 'Taille de part incohérente avec le format de chiffrement.');
    }
}

function ticketFor(transfer: CdnTransfer): TransferTicket {
    const size = Number(transfer.size);
    const { ticket, expiresAt } = signUploadTicket({
        tid: transfer.id, fid: transfer.blobId, sub: transfer.ownerId, size, partSize: transfer.partSize,
    });
    return {
        tid: transfer.id,
        fileId: transfer.fileId,
        cdnUrl: cdnConfig().publicUrl,
        ticket,
        expiresAt,
        size,
        partSize: transfer.partSize,
        partCount: partCount(size, transfer.partSize),
    };
}

async function open(
    ownerId: string,
    maxStorage: bigint,
    data: Omit<Prisma.CdnTransferUncheckedCreateInput, 'id' | 'blobId' | 'ownerId' | 'expiresAt'>,
): Promise<TransferTicket> {
    const result = await openTransferWithQuota({
        ...data,
        id: randomUUID(),
        blobId: randomUUID(),
        ownerId,
        expiresAt: new Date(Date.now() + UPLOAD_TICKET_TTL_SECS * 1000),
    }, maxStorage);
    if (!result.ok) {
        throw result.reason === 'quota'
            ? new TransferError(403, 'Limite de stockage atteinte pour cette organisation.')
            : new TransferError(429, 'Trop d\'envois simultanés, patientez.');
    }
    return ticketFor(result.transfer);
}

/**
 * Rotation des clés (14 §4.2) : `keyVersion` d'un fichier de salon (pièce jointe d'un message) ou d'espace contrôlé par
 * la même règle que les messages — refus `409 key_rotation_required` / `key_rotated`, `400 invalid_body`. Contrôlé à
 * l'ouverture (refus précoce) ET à la finalisation, sous le verrou de ligne et dans la transaction qui écrit le fichier (I1).
 */
async function guardTransferKeyTx(db: TxClient, target: { messageId?: string | null; threadId?: string | null; workspaceId?: string | null }, keyVersion: unknown): Promise<WriteGuard> {
    // Fichier de transcription d'appel : rangé dans un espace, mais chiffré sous la clé du SALON (`threadId` l'emporte).
    if (target.threadId) return guardThreadWriteTx(db, target.threadId, keyVersion);
    if (target.messageId) {
        const message = await db.message.findUnique({ where: { id: target.messageId }, select: { threadId: true } });
        return message ? guardThreadWriteTx(db, message.threadId, keyVersion) : { ok: true, version: 1 };
    }
    if (target.workspaceId) return guardSpaceWriteTx(db, target.workspaceId, keyVersion);
    return { ok: true, version: 1 };
}

async function guardTransferKey(target: { messageId?: string | null; threadId?: string | null; workspaceId?: string | null }, keyVersion: unknown): Promise<void> {
    const guard = await prisma.$transaction((tx) => guardTransferKeyTx(tx, target, keyVersion));
    if (!guard.ok) throw new TransferError(guard.status, guard.error);
}

/** Refus de la garde à la finalisation : le transfert est abandonné, rien n'est écrit (le CDN supprime le blob). */
class KeyGuardRefused extends Error {
    constructor(public readonly code: string) { super(code); }
}

/** Ouvre l'envoi d'un nouveau fichier. */
export async function openCreateTransfer(ownerId: string, input: CreateTransferInput): Promise<TransferTicket> {
    validateContent(input);

    // Exactement une destination « organisation » OU « ticket de support »
    // (jamais les deux, jamais aucune) : orgId est requis par resolveUploadTarget
    // pour toute autre destination, et absent pour un ticket de support.
    if (!input.supportTicketId && !input.orgId) {
        throw new TransferError(400, 'orgId requis.');
    }

    const target = await resolveUploadTarget(ownerId, input, input.size);
    if (!target.ok) throw new TransferError(target.status, target.error);
    await guardTransferKey(input, input.keyVersion);

    return open(ownerId, target.maxStorage, {
        fileId: randomUUID(),
        replace: false,
        orgId: input.supportTicketId ? null : (input.orgId as string),
        size: BigInt(input.size),
        partSize: input.partSize,
        workspaceId: input.workspaceId ?? null,
        // Pièce jointe de tâche : rangée dans <espace>/Tâches/<titre>.
        folderId: input.taskId ? target.taskAttachmentFolderId ?? null : input.folderId ?? null,
        messageId: input.messageId ?? null,
        dmMessageId: input.dmMessageId ?? null,
        taskId: input.taskId ?? null,
        threadId: input.threadId ?? null,
        supportTicketId: input.supportTicketId ?? null,
        supportMessageId: input.supportMessageId ?? null,
        supportChannel: input.supportChannel ?? null,
        originalName: input.fileName,
        mimeType: sanitizeMimeType(input.mimeType),
        encryptedFileKey: input.encryptedFileKey,
        keyVersion: input.keyVersion,
        iv: input.iv,
    });
}

/** Ouvre l'envoi d'un nouveau contenu pour un fichier existant (édition). */
export async function openReplaceTransfer(ownerId: string, fileId: string, input: E2eeContent & { expectedBlobId?: string }): Promise<TransferTicket> {
    validateContent(input);
    const file = await prisma.storedFile.findUnique({ where: { id: fileId } });
    if (!file) throw new TransferError(404, 'Fichier introuvable');

    const rights = await checkReplaceRights(ownerId, file, input.size);
    if (!rights.ok) throw new TransferError(rights.status, rights.error);
    // Le droit d'abord, puis l'état : le refus ne révèle rien à qui ne peut pas écrire.
    if (input.expectedBlobId && file.blobId !== input.expectedBlobId) throw new TransferError(409, 'file_changed');
    if (await isFileLockedForSignature(fileId)) throw new TransferError(409, FILE_LOCKED);
    await guardTransferKey(file, input.keyVersion);

    return open(ownerId, rights.maxStorage, {
        fileId,
        replace: true,
        expectedBlobId: input.expectedBlobId ?? null,
        orgId: file.orgId,
        size: BigInt(input.size),
        partSize: input.partSize,
        workspaceId: file.workspaceId,
        originalName: file.originalName,
        mimeType: input.mimeType ? sanitizeMimeType(input.mimeType) : file.mimeType,
        encryptedFileKey: input.encryptedFileKey,
        keyVersion: input.keyVersion,
        iv: input.iv,
    });
}

/**
 * Envoi du PDF signé d'une demande de signature (E_SIGNATURE_FEATURE.md §3.3), au nom du créateur
 * de la demande et avec ses droits, rejoués à la finalisation. Même DEK (le signataire n'a pas la
 * clé de l'espace) : `encryptedFileKey` garde le fileUid et l'emballage de la DEK, seul le manifeste
 * change ; même keyVersion. Bascule seulement si le fichier est toujours la version préparée.
 */
export async function openSignedReplaceTransfer(
    request: { id: string; createdById: string; fileId: string },
    input: E2eeContent & { expectedBlobId: string },
    maxGrowthBytes: number,
): Promise<TransferTicket> {
    return openSameKeyReplace(request.createdById, request.fileId, input, maxGrowthBytes, { signatureRequestId: request.id });
}

/**
 * PDF signé par un membre (signature directe d'une zone) : admis même quand des demandes sont en
 * attente, à la même condition que celui d'une demande (même DEK, version lue, croissance bornée).
 * L'appelant a vérifié le droit d'écrire et la signature récente par le cachet.
 */
export async function openSelfSignedReplaceTransfer(
    userId: string,
    fileId: string,
    input: E2eeContent & { expectedBlobId: string },
    maxGrowthBytes: number,
): Promise<TransferTicket> {
    return openSameKeyReplace(userId, fileId, input, maxGrowthBytes, { selfSigned: true });
}

/**
 * Remplacement par une version signée : elle prolonge la version lue (le serveur ne voit pas le
 * clair, le client du signataire l'a vérifié) et reste sous la même DEK, pour que les autres
 * demandes en attente l'ouvrent encore. Le transfert est imputé à `ownerId`.
 */
async function openSameKeyReplace(
    ownerId: string,
    fileId: string,
    input: E2eeContent & { expectedBlobId: string },
    maxGrowthBytes: number,
    flag: { signatureRequestId: string } | { selfSigned: true },
): Promise<TransferTicket> {
    validateContent(input);
    const file = await prisma.storedFile.findUnique({ where: { id: fileId } });
    if (!file) throw new TransferError(404, 'Fichier introuvable');
    if (file.blobId !== input.expectedBlobId) throw new TransferError(409, 'file_changed');
    if (input.keyVersion !== file.keyVersion || !sameDataKey(file.encryptedFileKey, input.encryptedFileKey)) {
        throw new TransferError(400, 'Clé du fichier inattendue.');
    }
    if (BigInt(input.size) <= file.size) throw new TransferError(400, 'Le PDF signé doit prolonger la version actuelle.');
    if (BigInt(input.size) > file.size + BigInt(maxGrowthBytes)) throw new TransferError(400, 'PDF signé trop volumineux.');

    const rights = await checkReplaceRights(ownerId, file, input.size);
    if (!rights.ok) throw new TransferError(rights.status, rights.error);

    return open(ownerId, rights.maxStorage, {
        fileId: file.id,
        replace: true,
        expectedBlobId: file.blobId,
        ...flag,
        orgId: file.orgId,
        size: BigInt(input.size),
        partSize: input.partSize,
        workspaceId: file.workspaceId,
        originalName: file.originalName,
        mimeType: file.mimeType,
        encryptedFileKey: input.encryptedFileKey,
        keyVersion: file.keyVersion,
        iv: input.iv,
    });
}

/** v3 : même fileUid et même DEK emballée (les deux premiers champs) ; le manifeste peut changer. */
export function sameDataKey(current: string, next: string): boolean {
    const parts = (key: string) => key.startsWith('v3:') ? key.slice(3).split(':') : [];
    const [uidA, dekA] = parts(current);
    const [uidB, dekB, manifestB, ...rest] = parts(next);
    return !!uidA && !!dekA && uidA === uidB && dekA === dekB && !!manifestB && rest.length === 0;
}

type Rights = { ok: true; maxStorage: bigint; folderId?: string | null } | { ok: false; status: number; error: string };

async function checkReplaceRights(userId: string, file: StoredFile, size: number): Promise<Rights> {
    // Remplacer le CONTENU d'une pièce jointe de support n'est pas un
    // parcours prévu par la spec (seule l'édition des fichiers attachés —
    // ajout/retrait — existe, via support:edit-message-files) : un fichier
    // sans orgId n'a de toute façon aucune destination "classique" valide ici.
    if (file.supportMessageId || file.supportTicketId) {
        return { ok: false, status: 403, error: 'Remplacement impossible pour une pièce jointe de support.' };
    }
    if (!(await canWriteStoredFile(userId, file))) {
        return { ok: false, status: 403, error: 'Interdit : vous n\'avez pas la permission d\'éditer ce fichier' };
    }
    const target = await resolveUploadTarget(userId, { orgId: file.orgId ?? undefined, workspaceId: file.workspaceId ?? undefined }, size);
    return target.ok ? { ok: true, maxStorage: target.maxStorage } : target;
}

/** Droits rejoués pour un transfert en cours (renouvellement, finalisation). */
async function checkTransferRights(transfer: CdnTransfer): Promise<Rights> {
    if (transfer.replace) {
        const file = await prisma.storedFile.findUnique({ where: { id: transfer.fileId } });
        if (!file) return { ok: false, status: 409, error: 'Le fichier a été supprimé pendant l\'envoi.' };
        return checkReplaceRights(transfer.ownerId, file, Number(transfer.size));
    }
    const target = await resolveUploadTarget(transfer.ownerId, {
        orgId: transfer.orgId ?? undefined,
        workspaceId: transfer.workspaceId ?? undefined,
        messageId: transfer.messageId ?? undefined,
        dmMessageId: transfer.dmMessageId ?? undefined,
        // Pièce jointe de tâche : le dossier a été choisi à l'ouverture.
        folderId: transfer.taskId ? undefined : transfer.folderId ?? undefined,
        taskId: transfer.taskId ?? undefined,
        threadId: transfer.threadId ?? undefined,
        supportMessageId: transfer.supportMessageId ?? undefined,
        supportTicketId: transfer.supportTicketId ?? undefined,
        supportChannel: transfer.supportChannel ?? undefined,
    }, Number(transfer.size));
    if (!target.ok) return target;
    return { ok: true, maxStorage: target.maxStorage, folderId: transfer.taskId ? target.taskAttachmentFolderId ?? null : transfer.folderId };
}

/** Marque un transfert ouvert comme abandonné (quota libéré). */
async function markAborted(tid: string): Promise<boolean> {
    const { count } = await prisma.cdnTransfer.updateMany({ where: { id: tid, status: 'OPEN' }, data: { status: 'ABORTED' } });
    return count > 0;
}

/**
 * Nouveau ticket pour un envoi long. Les droits sont revérifiés : retirés
 * entre-temps, le transfert est annulé ici et côté CDN.
 */
export async function renewTransfer(userId: string, tid: string): Promise<TransferTicket> {
    const transfer = await prisma.cdnTransfer.findUnique({ where: { id: tid } });
    if (!transfer || transfer.ownerId !== userId) throw new TransferError(404, 'Envoi introuvable');
    if (transfer.status !== 'OPEN') throw new TransferError(409, 'Envoi terminé ou annulé');

    const rights = await checkTransferRights(transfer);
    if (!rights.ok) {
        await markAborted(tid);
        void abortCdnUpload(tid);
        throw new TransferError(rights.status === 409 ? 409 : 403, rights.error);
    }

    const renewed = await prisma.cdnTransfer.update({
        where: { id: tid },
        data: { expiresAt: new Date(Date.now() + UPLOAD_TICKET_TTL_SECS * 1000) },
    });
    return ticketFor(renewed);
}

/** Annulation demandée par le client depuis l'API. */
export async function cancelTransfer(userId: string, tid: string): Promise<void> {
    const transfer = await prisma.cdnTransfer.findUnique({ where: { id: tid }, select: { ownerId: true } });
    if (!transfer || transfer.ownerId !== userId) throw new TransferError(404, 'Envoi introuvable');
    if (await markAborted(tid)) void abortCdnUpload(tid);
}

// ---------------------------------------------------------------------------
// Rappels du CDN
// ---------------------------------------------------------------------------

export interface CompleteBody {
    tid: string;
    fid: string;
    size: number;
    hash: string;
}

export type CallbackResult = { status: number; body: unknown };

const conflict = (error: string): CallbackResult => ({ status: 409, body: { error } });

/**
 * Le CDN a écrit le blob en entier : enregistrement du fichier. Idempotent
 * sur tid (le CDN rappelle jusqu'à une réponse définitive). Un 4xx fait
 * supprimer le blob par le CDN ; une exception (5xx) le fait réessayer.
 */
export async function completeTransfer(tid: string, body: CompleteBody): Promise<CallbackResult> {
    const transfer = await prisma.cdnTransfer.findUnique({ where: { id: tid } });
    if (!transfer) return conflict('transfer_unknown');

    if (transfer.status === 'COMPLETED') {
        const file = await prisma.storedFile.findUnique({ where: { id: transfer.fileId } });
        return file ? { status: 200, body: toFileResponse(file) } : conflict('file_deleted');
    }
    if (transfer.status === 'ABORTED') return conflict('transfer_aborted');

    if (body.fid !== transfer.blobId || BigInt(body.size) !== transfer.size) {
        await markAborted(tid);
        return conflict('transfer_mismatch');
    }

    const rights = await checkTransferRights(transfer);
    if (!rights.ok) {
        await markAborted(tid);
        return conflict('forbidden');
    }

    if (transfer.replace) return completeReplace(transfer, body.hash);

    let file: StoredFile;
    try {
        file = await prisma.$transaction(async (tx) => {
            const guard = await guardTransferKeyTx(tx, transfer, transfer.keyVersion);
            if (!guard.ok) throw new KeyGuardRefused(guard.error);
            const { count } = await tx.cdnTransfer.updateMany({
                where: { id: tid, status: 'OPEN' },
                data: { status: 'COMPLETED', completedAt: new Date() },
            });
            if (count === 0) throw new TransferError(409, 'concurrent');
            return tx.storedFile.create({
                data: {
                    id: transfer.fileId,
                    blobId: transfer.blobId,
                    originalName: transfer.originalName,
                    mimeType: transfer.mimeType,
                    size: transfer.size,
                    hash: body.hash,
                    encryptedFileKey: transfer.encryptedFileKey,
                    keyVersion: transfer.keyVersion,
                    iv: transfer.iv,
                    ownerId: transfer.ownerId,
                    orgId: transfer.orgId,
                    workspaceId: transfer.workspaceId,
                    folderId: rights.folderId ?? null,
                    messageId: transfer.messageId,
                    dmMessageId: transfer.dmMessageId,
                    taskId: transfer.taskId,
                    threadId: transfer.threadId,
                    supportMessageId: transfer.supportMessageId,
                    supportTicketId: transfer.supportTicketId,
                },
            });
        });
    } catch (error) {
        if (error instanceof KeyGuardRefused) {
            await markAborted(tid);
            return conflict(error.code);
        }
        // Finalisation concurrente (le CDN a rappelé deux fois) : la première
        // a gagné, on renvoie son résultat.
        if (error instanceof TransferError || isUniqueViolation(error)) return completeTransfer(tid, body);
        throw error;
    }

    const response = toFileResponse(file);
    emitFileEvent('file-added', file);
    // Plan d'action (12 §8.5) : la sortie d'une action d'appareil n'est enregistrée qu'ici, fichier créé.
    if (file.orgId) await recordPlanUploadFinalized(file.ownerId, { id: file.id, spaceId: file.workspaceId ?? undefined }, file.orgId);
    return { status: 201, body: response };
}

const isUniqueViolation = (error: unknown) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

async function completeReplace(transfer: CdnTransfer, hash: string): Promise<CallbackResult> {
    // Bascule conditionnelle sur l'ancien blob : deux éditions finalisées en
    // même temps s'appliquent l'une après l'autre, chacune supprimant le
    // blob qu'elle remplace.
    for (;;) {
        const current = await prisma.storedFile.findUnique({ where: { id: transfer.fileId }, select: { blobId: true } });
        if (!current) {
            await markAborted(transfer.id);
            return conflict('file_deleted');
        }
        // Le fichier a changé depuis la lecture du client : rien n'est écrit, le CDN supprime le blob (4xx).
        if (transfer.expectedBlobId && current.blobId !== transfer.expectedBlobId) {
            await markAborted(transfer.id);
            return conflict('file_changed');
        }
        const file = await prisma.$transaction(async (tx) => {
            // Un transfert de remplacement ne porte pas `messageId` : celui du fichier remplacé.
            const replaced = await tx.storedFile.findUnique({ where: { id: transfer.fileId }, select: { messageId: true, threadId: true } });
            const guard = await guardTransferKeyTx(tx, { messageId: transfer.messageId ?? replaced?.messageId, threadId: transfer.threadId ?? replaced?.threadId, workspaceId: transfer.workspaceId }, transfer.keyVersion);
            if (!guard.ok) throw new KeyGuardRefused(guard.error);
            const { count } = await tx.cdnTransfer.updateMany({
                where: { id: transfer.id, status: 'OPEN' },
                data: { status: 'COMPLETED', completedAt: new Date() },
            });
            if (count === 0) return 'done' as const;
            // Verrou de signature : seuls les PDF signés (d'une demande en attente, ou d'un membre qui signe
            // une zone) remplacent le contenu ; tous gardent la DEK, que les demandes en attente emballent.
            if (transfer.signatureRequestId) {
                const signed = await tx.signatureRequest.updateMany({
                    where: { id: transfer.signatureRequestId, fileId: transfer.fileId, ...activeRequestWhere() },
                    data: { status: 'SIGNED', signedBlobId: transfer.blobId, signedAt: new Date() },
                });
                if (signed.count === 0) throw new KeyGuardRefused('signature_request_closed');
            } else if (!transfer.selfSigned && await isFileLockedForSignature(transfer.fileId, null, tx)) {
                throw new KeyGuardRefused(FILE_LOCKED);
            }
            const swapped = await tx.storedFile.updateMany({
                where: { id: transfer.fileId, blobId: current.blobId },
                data: {
                    blobId: transfer.blobId,
                    size: transfer.size,
                    hash,
                    mimeType: transfer.mimeType,
                    encryptedFileKey: transfer.encryptedFileKey,
                    keyVersion: transfer.keyVersion,
                    iv: transfer.iv,
                },
            });
            // Annule le passage à COMPLETED : on relit et on recommence.
            if (swapped.count === 0) throw new RetrySwap();
            // Nouvelle DEK : les emballages des liens de téléchargement ne
            // l'ouvrent plus. L'élément n'est plus servi tant qu'un membre
            // de l'espace ne l'a pas ré-emballé (DOWNLOAD_LINKS_FEATURE.md §5.1).
            // Un PDF signé garde la DEK : les liens restent valides.
            if (!transfer.signatureRequestId && !transfer.selfSigned) await tx.shareLinkItem.updateMany({ where: { fileId: transfer.fileId }, data: { stale: true } });
            return tx.storedFile.findUniqueOrThrow({ where: { id: transfer.fileId } });
        }).catch((error) => {
            if (error instanceof RetrySwap) return 'retry' as const;
            if (error instanceof KeyGuardRefused) return { refused: error.code };
            throw error;
        });

        if (file === 'retry') continue;
        if (file !== 'done' && 'refused' in file) {
            await markAborted(transfer.id);
            return conflict(file.refused);
        }
        if (file === 'done') return completeTransfer(transfer.id, { tid: transfer.id, fid: transfer.blobId, size: Number(transfer.size), hash });

        // La version préparée d'une demande reste (baseBlobId), pour la vérifier ou la restaurer ; les
        // versions intermédiaires d'une suite de signatures sont contenues dans la suivante.
        const isBase = await prisma.signatureRequest.count({ where: { baseBlobId: current.blobId } });
        if (!isBase) await fileManager.deleteBlob(current.blobId);
        if (transfer.signatureRequestId) {
            const { onSignedPdfStored } = await import('@/services/signature/signatureCompletion.js');
            await onSignedPdfStored(transfer.signatureRequestId);
        }
        const response = toFileResponse(file);
        emitFileEvent('file-updated', file);
        // Plan d'action (12 §8.5) : sortie enregistrée à la bascule du contenu, si l'action avait réservé ce fichier.
        if (file.orgId) await recordPlanUploadFinalized(file.ownerId, { id: file.id, spaceId: file.workspaceId ?? undefined }, file.orgId);
        return { status: 200, body: response };
    }
}

class RetrySwap extends Error {}

/** Le client a abandonné, ou la session a expiré côté CDN. */
export async function abortFromCdn(tid: string): Promise<boolean> {
    const transfer = await prisma.cdnTransfer.findUnique({ where: { id: tid }, select: { id: true } });
    if (!transfer) return false;
    await markAborted(tid);
    return true;
}
