import { createHash, timingSafeEqual } from 'crypto';
import type { SignatureRequest, StoredFile } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { canAccessStoredFile, canWriteStoredFile } from '@/cdn/fileAccess.js';
import { fileManager } from '@/cdn/FileManager.js';
import { cdnConfig } from '@/cdn/cdnConfig.js';
import { signDownloadTicket } from '@/cdn/cdnTickets.js';
import { revokeSignatureTickets, signatureTicketSub } from '@/cdn/cdnClient.js';
import { TransferError, openSelfSignedReplaceTransfer, openSignedReplaceTransfer, type TransferTicket } from '@/cdn/cdnTransfers.js';
import { ok, fail, type ServiceResult } from '@/services/ai/serviceResult.js';
import { RankCache, canShareFile, isOwnerOrAbove, shareableFileSelect } from '@/services/shareLinks/access.js';
import { activeRequestWhere } from './fileLock.js';
import { SEAL_MAX_CMS_BYTES, sealDigest } from './sealSigner.js';
import { signatureConfig, type SealHash, type SignatureConfig } from './signatureConfig.js';
import { relayRevocation, relayTimestamp, type RelayResponse, type RevocationRelayRequest } from './relays.js';
import {
    SIGNATURE_LIMITS, type CreateRequestInput, type PublicSignInput, type PublicUploadInput, type SelfSignInput, type SelfUploadInput,
} from './schemas.js';

/**
 * Signature électronique des PDF (vibe/features/E_SIGNATURE_FEATURE.md).
 *
 * Le serveur ne voit ni le PDF ni le secret d'un lien : il signe des empreintes avec le cachet
 * Synco, relaie l'horodatage, garde le dossier de preuve et bascule le fichier vers le PDF signé.
 * Côté public, tout refus est le même 404.
 */

const NOT_FOUND = 'Demande de signature invalide ou expirée.';
const UNAVAILABLE = fail(503, 'La signature électronique n\'est pas configurée sur ce serveur.');
const PDF_MIME = 'application/pdf';

/** Échecs de preuve d'accès sur 24 h au-delà desquels la demande est suspendue. */
export const SUSPEND_AFTER_FAILURES = 100;

export interface ClientMeta { ip?: string | null; userAgent?: string | null }

const meta = (m: ClientMeta) => ({ ip: m.ip?.slice(0, 64) ?? null, userAgent: m.userAgent?.slice(0, 512) ?? null });
const fromB64 = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64'));
const toB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

function authMatches(request: Pick<SignatureRequest, 'authHash'>, auth: string): boolean {
    const expected = Buffer.from(request.authHash, 'hex');
    const actual = createHash('sha256').update(Buffer.from(auth, 'base64url')).digest();
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function logEvent(data: {
    fileId: string; type: string; requestId?: string; userId?: string; digest?: string; algorithm?: string; signerName?: string;
} & ClientMeta): Promise<void> {
    const { ip, userAgent, ...rest } = data;
    await prisma.signatureEvent.create({ data: { ...rest, ...meta({ ip, userAgent }) } }).catch((error: unknown) => {
        console.error('[signature] journal :', error);
    });
}

/** Statut affiché : une demande en attente dont la date est passée est expirée. */
export function effectiveStatus(request: Pick<SignatureRequest, 'status' | 'expiresAt'>, now = new Date()) {
    return request.status === 'PENDING' && request.expiresAt <= now ? 'EXPIRED' as const : request.status;
}

/** Format v3 exigé : le signataire réutilise la DEK et rescelle le manifeste (§3.3). */
const isV3 = (encryptedFileKey: string) => encryptedFileKey.startsWith('v3:') && encryptedFileKey.split(':').length === 4;

// ---------------------------------------------------------------------------
// Membres : création et gestion
// ---------------------------------------------------------------------------

export async function createRequest(actorId: string, orgId: string, input: CreateRequestInput): Promise<ServiceResult<{ id: string }>> {
    if (!(await signatureConfig())) return UNAVAILABLE;
    const now = Date.now();
    const lifetime = input.expiresAt.getTime() - now;
    if (lifetime < SIGNATURE_LIMITS.minLifetimeMs || lifetime > SIGNATURE_LIMITS.maxLifetimeMs) {
        return fail(400, 'Expiration entre 5 minutes et 90 jours.');
    }

    const file = await prisma.storedFile.findUnique({ where: { id: input.fileId } });
    if (!file || file.orgId !== orgId) return fail(404, 'Fichier introuvable.');
    const ranks = new RankCache();
    // Le droit d'abord : un refus ne dit rien du fichier à qui ne peut pas le partager.
    if (!(await canShareFile(actorId, file, ranks)) || !(await canWriteStoredFile(actorId, file))) {
        return fail(403, 'Vous ne pouvez pas demander de signature sur ce fichier.');
    }
    if (file.mimeType !== PDF_MIME) return fail(400, 'Seul un PDF peut être signé.');
    if (!isV3(file.encryptedFileKey)) return fail(409, 'Rouvrez et enregistrez ce PDF avant de demander une signature.');
    if (file.blobId !== input.baseBlobId) return fail(409, 'file_changed');
    // Plusieurs demandes peuvent attendre sur un fichier (une par zone) : jamais deux sur la même zone.
    const pending = await prisma.signatureRequest.findMany({ where: { fileId: file.id, ...activeRequestWhere() }, select: { fieldName: true } });
    if (pending.some((r) => r.fieldName === input.fieldName)) return fail(409, 'zone_already_requested');

    const active = await prisma.signatureRequest.count({ where: { createdById: actorId, ...activeRequestWhere() } });
    if (active >= SIGNATURE_LIMITS.maxActiveRequestsPerUser) return fail(429, 'Trop de demandes de signature en attente.');

    try {
        await prisma.signatureRequest.create({
            data: {
                id: input.id,
                orgId,
                fileId: file.id,
                createdById: actorId,
                workspaceId: file.workspaceId!,
                keyVersion: input.keyVersion,
                wrappedSecret: input.wrappedSecret,
                authHash: input.authHash,
                wrappedDek: input.wrappedDek,
                sealedMeta: input.sealedMeta,
                fieldName: input.fieldName,
                signerLabel: input.signerLabel ?? null,
                baseBlobId: file.blobId,
                baseEncryptedFileKey: file.encryptedFileKey,
                baseIv: file.iv,
                baseSize: file.size,
                baseSha256: input.baseSha256,
                baseLength: input.baseLength,
                expiresAt: input.expiresAt,
            },
        });
    } catch {
        return fail(409, 'Identifiant de demande déjà utilisé.');
    }
    await logEvent({ fileId: file.id, requestId: input.id, userId: actorId, type: 'CREATED' });
    return ok({ id: input.id });
}

const requestSummarySelect = {
    id: true, status: true, expiresAt: true, createdAt: true, signedAt: true, cancelledAt: true, signerName: true,
    fieldName: true, signerLabel: true, createdById: true, orgId: true, createdBy: { select: { id: true, name: true } },
} as const;

/** Demandes et signatures directes d'un fichier : tout lecteur du fichier les voit (bandeau du PDF). */
export async function listForFile(actorId: string, orgId: string, fileId: string) {
    const file = await prisma.storedFile.findUnique({ where: { id: fileId } });
    if (!file || file.orgId !== orgId || !(await canAccessStoredFile(actorId, file, 'READ'))) return fail(404, 'Fichier introuvable.');

    const ranks = new RankCache();
    const [requests, selfSigned] = await Promise.all([
        prisma.signatureRequest.findMany({ where: { fileId }, select: requestSummarySelect, orderBy: { createdAt: 'desc' }, take: 100 }),
        prisma.signatureEvent.findMany({
            where: { fileId, type: 'SELF_SIGNED' },
            select: { id: true, userId: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 100,
        }),
    ]);
    const signerIds = [...new Set(selfSigned.map((e) => e.userId).filter((id): id is string => !!id))];
    const signers = await prisma.user.findMany({ where: { id: { in: signerIds } }, select: { id: true, name: true } });
    const nameOf = new Map(signers.map((u) => [u.id, u.name]));

    return ok({
        locked: requests.some((r) => effectiveStatus(r) === 'PENDING'),
        requests: await Promise.all(requests.map(async (r) => ({
            id: r.id,
            status: effectiveStatus(r),
            expiresAt: r.expiresAt,
            createdAt: r.createdAt,
            signedAt: r.signedAt,
            cancelledAt: r.cancelledAt,
            signerName: r.signerName,
            fieldName: r.fieldName,
            signerLabel: r.signerLabel,
            createdBy: r.createdBy,
            canManage: await isOwnerOrAbove(actorId, r.createdById, r.orgId, ranks),
        }))),
        selfSignatures: selfSigned.map((e) => ({ id: e.id, signedAt: e.createdAt, userId: e.userId, name: e.userId ? nameOf.get(e.userId) ?? null : null })),
    });
}

/** Le créateur de la demande, ou un membre au-dessus de lui. */
async function loadManaged(actorId: string, requestId: string) {
    const request = await prisma.signatureRequest.findUnique({ where: { id: requestId } });
    if (!request || !(await isOwnerOrAbove(actorId, request.createdById, request.orgId))) return null;
    return request;
}

/** Secret emballé par la clé d'espace : réafficher le lien. */
export async function getSecret(actorId: string, requestId: string) {
    const request = await loadManaged(actorId, requestId);
    if (!request) return fail(404, 'Demande introuvable.');
    if (effectiveStatus(request) !== 'PENDING') return fail(409, 'Cette demande n\'est plus en attente.');
    return ok({ id: request.id, workspaceId: request.workspaceId, keyVersion: request.keyVersion, wrappedSecret: request.wrappedSecret });
}

export async function cancelRequest(actorId: string, requestId: string, m: ClientMeta) {
    const request = await loadManaged(actorId, requestId);
    if (!request) return fail(404, 'Demande introuvable.');
    const { count } = await prisma.signatureRequest.updateMany({
        where: { id: requestId, status: 'PENDING' },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    if (count === 0) return fail(409, 'Cette demande n\'est plus en attente.');
    await revokeSignatureTickets(requestId);
    await logEvent({ fileId: request.fileId, requestId, userId: actorId, type: 'CANCELLED', ...m });
    return ok({ id: requestId });
}

/** Dossier de preuve d'un fichier : son propriétaire ou un membre au-dessus, qui peut le lire. */
export async function proofForFile(actorId: string, fileId: string) {
    const file = await prisma.storedFile.findUnique({ where: { id: fileId }, select: shareableFileSelect });
    if (!file || !file.orgId || !(await isOwnerOrAbove(actorId, file.ownerId, file.orgId))
        || !(await canAccessStoredFile(actorId, file, 'READ'))) {
        return fail(404, 'Fichier introuvable.');
    }
    const [requests, events] = await Promise.all([
        prisma.signatureRequest.findMany({
            where: { fileId },
            select: { ...requestSummarySelect, baseSha256: true, baseLength: true, baseBlobId: true, signedBlobId: true },
            orderBy: { createdAt: 'asc' },
        }),
        prisma.signatureEvent.findMany({ where: { fileId }, orderBy: { createdAt: 'asc' }, take: 2000 }),
    ]);
    const config = await signatureConfig();
    return ok({
        fileId,
        generatedAt: new Date(),
        seal: config ? { certificateChain: config.certificateChain.map(toB64) } : null,
        requests: requests.map((r) => ({ ...r, status: effectiveStatus(r) })),
        events: events.map((e) => ({
            id: e.id, type: e.type, requestId: e.requestId, userId: e.userId, digest: e.digest, algorithm: e.algorithm,
            signerName: e.signerName, ip: e.ip, userAgent: e.userAgent, at: e.createdAt,
        })),
    });
}

/**
 * Version préparée d'une demande signée (restauration, contrôle de préfixe) : la DEK est celle du
 * fichier, sous la même clé d'espace ; seuls le blob, l'iv et le manifeste diffèrent.
 */
export async function baseDownload(actorId: string, requestId: string) {
    const request = await prisma.signatureRequest.findUnique({ where: { id: requestId } });
    if (!request || request.status !== 'SIGNED') return fail(404, 'Demande introuvable.');
    const file = await prisma.storedFile.findUnique({ where: { id: request.fileId } });
    if (!file || !(await canAccessStoredFile(actorId, file, 'READ'))) return fail(404, 'Demande introuvable.');
    const blob = await fileManager.statBlob(request.baseBlobId);
    if (!blob) return fail(410, 'La version préparée n\'est plus disponible.');
    const signed = signDownloadTicket({ fid: request.baseBlobId, sub: actorId, size: blob.size, mtimeNs: blob.mtimeNs });
    return ok({
        blobId: request.baseBlobId,
        encryptedFileKey: request.baseEncryptedFileKey,
        iv: request.baseIv,
        keyVersion: file.keyVersion,
        baseSha256: request.baseSha256,
        baseLength: request.baseLength,
        download: { url: `${cdnConfig().publicUrl}/v1/files/${request.baseBlobId}`, ...signed },
    });
}

// ---------------------------------------------------------------------------
// Signature directe (membre authentifié)
// ---------------------------------------------------------------------------

export interface SealResult { cms: string; algorithm: SealHash }

/** Paramètres pour le client : hachage du cachet et place à réserver pour le CMS. */
export async function sealInfo(): Promise<ServiceResult<{ algorithm: SealHash; maxCmsBytes: number }>> {
    const config = await signatureConfig();
    if (!config) return UNAVAILABLE;
    return ok({ algorithm: config.sealHash, maxCmsBytes: SEAL_MAX_CMS_BYTES });
}

async function seal(config: SignatureConfig, digestB64: string, algorithm: SealHash): Promise<ServiceResult<SealResult>> {
    if (algorithm !== config.sealHash) return fail(400, `Empreinte ${config.sealHash} attendue.`);
    const digest = fromB64(digestB64);
    try {
        return ok({ cms: toB64(await sealDigest(config, digest, algorithm)), algorithm });
    } catch {
        return fail(400, 'Empreinte invalide.');
    }
}

export async function selfSign(actorId: string, input: SelfSignInput, m: ClientMeta): Promise<ServiceResult<SealResult>> {
    const config = await signatureConfig();
    if (!config) return UNAVAILABLE;
    const file = await prisma.storedFile.findUnique({ where: { id: input.fileId } });
    if (!file || !(await canWriteStoredFile(actorId, file))) return fail(403, 'Vous ne pouvez pas signer ce fichier.');
    if (file.mimeType !== PDF_MIME) return fail(400, 'Seul un PDF peut être signé.');
    if (file.orgId && !(await orgAllowsFiles(file.orgId))) return fail(403, 'Module Fichiers désactivé.');

    const result = await seal(config, input.digest, input.algorithm);
    if (result.ok) {
        await logEvent({
            fileId: file.id, userId: actorId, type: 'SELF_SIGNED',
            digest: Buffer.from(fromB64(input.digest)).toString('hex'), algorithm: input.algorithm, ...m,
        });
    }
    return result;
}

/** Fenêtre entre la signature d'une empreinte par le cachet et l'envoi du PDF signé. */
const SELF_UPLOAD_WINDOW_MS = 15 * 60 * 1000;

/**
 * Envoi du PDF qu'un membre vient de signer : même DEK (les demandes en attente l'ouvrent encore),
 * admis malgré le verrou, seulement après une signature récente par le cachet sur ce fichier.
 */
export async function selfUpload(actorId: string, input: SelfUploadInput): Promise<ServiceResult<TransferTicket>> {
    const file = await prisma.storedFile.findUnique({ where: { id: input.fileId } });
    if (!file || !(await canWriteStoredFile(actorId, file))) return fail(403, 'Vous ne pouvez pas signer ce fichier.');
    if (file.mimeType !== PDF_MIME) return fail(400, 'Seul un PDF peut être signé.');
    const recent = await prisma.signatureEvent.count({
        where: { fileId: file.id, userId: actorId, type: 'SELF_SIGNED', createdAt: { gt: new Date(Date.now() - SELF_UPLOAD_WINDOW_MS) } },
    });
    if (recent === 0) return fail(409, 'Signez le document avant de l\'envoyer.');
    const { fileId, ...content } = input;
    try {
        return ok(await openSelfSignedReplaceTransfer(actorId, fileId, { ...content, keyVersion: file.keyVersion, mimeType: PDF_MIME }, SIGNATURE_LIMITS.maxGrowthBytes));
    } catch (error) {
        if (error instanceof TransferError) return fail(error.status, error.message);
        throw error;
    }
}

/** Relais d'horodatage pour un membre : il doit pouvoir écrire un PDF (pas de relais ouvert). */
export async function memberTimestamp(query: Uint8Array): Promise<RelayResponse | null> {
    const config = await signatureConfig();
    return config ? relayTimestamp(config, query) : null;
}

export async function memberRevocation(input: RevocationRelayRequest): Promise<RelayResponse | null> {
    const config = await signatureConfig();
    return config ? relayRevocation(config, input) : null;
}

async function orgAllowsFiles(orgId: string): Promise<boolean> {
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { bannedAt: true, features: true } });
    return !!org && !org.bannedAt && org.features.includes('files');
}

// ---------------------------------------------------------------------------
// Public (share.synco.one, sans compte) : la preuve AUTH_sig remplace le compte
// ---------------------------------------------------------------------------

/** Mauvaise preuve : journalisée ; au-delà du seuil sur 24 h, la demande est suspendue. */
async function recordAuthFailure(request: SignatureRequest, m: ClientMeta): Promise<void> {
    await logEvent({ fileId: request.fileId, requestId: request.id, type: 'AUTH_FAILED', ...m });
    const failures = await prisma.signatureEvent.count({
        where: { requestId: request.id, type: 'AUTH_FAILED', createdAt: { gt: new Date(Date.now() - 24 * 3600 * 1000) } },
    });
    if (failures < SUSPEND_AFTER_FAILURES) return;
    const { count } = await prisma.signatureRequest.updateMany({
        where: { id: request.id, status: 'PENDING' },
        data: { status: 'SUSPENDED', suspendedAt: new Date() },
    });
    if (count === 0) return;
    await revokeSignatureTickets(request.id);
    await logEvent({ fileId: request.fileId, requestId: request.id, type: 'SUSPENDED' });
}

/**
 * Demande utilisable : en attente, non expirée, organisation active avec le module Fichiers,
 * créateur ni banni ni privé de ses droits (partage et écriture), fichier toujours la version préparée.
 */
async function loadPublic(requestId: string, auth: string, m: ClientMeta): Promise<{ request: SignatureRequest; file: StoredFile } | null> {
    const request = await prisma.signatureRequest.findUnique({ where: { id: requestId } });
    if (!request || effectiveStatus(request) !== 'PENDING') return null;
    if (!authMatches(request, auth)) {
        await recordAuthFailure(request, m);
        return null;
    }
    const [file, creator] = await Promise.all([
        prisma.storedFile.findUnique({ where: { id: request.fileId } }),
        prisma.user.findUnique({ where: { id: request.createdById }, select: { bannedAt: true } }),
    ]);
    // Le fichier a pu recevoir d'autres signatures depuis la création (verrou : rien d'autre ne l'a
    // modifié) ; le client du signataire vérifie qu'il prolonge la version préparée.
    if (!file || !creator || creator.bannedAt) return null;
    if (!(await orgAllowsFiles(request.orgId))) return null;
    if (!(await canShareFile(request.createdById, file)) || !(await canWriteStoredFile(request.createdById, file))) return null;
    return { request, file };
}

export async function publicOpen(requestId: string, auth: string, m: ClientMeta) {
    const config = await signatureConfig();
    if (!config) return UNAVAILABLE;
    const found = await loadPublic(requestId, auth, m);
    if (!found) return fail(404, NOT_FOUND);
    const { request, file } = found;

    const blob = await fileManager.statBlob(file.blobId);
    if (!blob) return fail(404, NOT_FOUND);
    const org = await prisma.organization.findUnique({ where: { id: request.orgId }, select: { name: true, logo: true } });
    const ticket = signDownloadTicket({ fid: file.blobId, sub: signatureTicketSub(request.id), size: blob.size, mtimeNs: blob.mtimeNs });
    await logEvent({ fileId: file.id, requestId: request.id, type: 'OPENED', ...m });

    return ok({
        expiresAt: request.expiresAt,
        organization: { name: org?.name ?? '', logo: org?.logo ?? null },
        wrappedDek: request.wrappedDek,
        sealedMeta: request.sealedMeta,
        // L'emballage de la DEK par la clé d'espace reste opaque pour le signataire : il le renvoie tel quel.
        encryptedFileKey: file.encryptedFileKey,
        iv: file.iv,
        size: Number(file.size),
        baseSha256: request.baseSha256,
        baseLength: request.baseLength,
        seal: { algorithm: config.sealHash, maxCmsBytes: SEAL_MAX_CMS_BYTES },
        blobId: file.blobId,
        download: { url: `${cdnConfig().publicUrl}/v1/files/${file.blobId}`, ...ticket },
    });
}

export async function publicSign(requestId: string, auth: string, input: PublicSignInput, m: ClientMeta): Promise<ServiceResult<SealResult>> {
    const config = await signatureConfig();
    if (!config) return UNAVAILABLE;
    const found = await loadPublic(requestId, auth, m);
    if (!found) return fail(404, NOT_FOUND);
    const { request } = found;
    if (input.algorithm !== config.sealHash) return fail(400, `Empreinte ${config.sealHash} attendue.`);

    // Conditionnel : deux appels simultanés ne dépassent pas le plafond.
    const { count } = await prisma.signatureRequest.updateMany({
        where: { id: request.id, status: 'PENDING', signCalls: { lt: SIGNATURE_LIMITS.maxSignCalls } },
        data: { signCalls: { increment: 1 }, signerName: input.signerName },
    });
    if (count === 0) return fail(429, 'Trop de tentatives de signature pour cette demande.');

    const result = await seal(config, input.digest, input.algorithm);
    if (result.ok) {
        await logEvent({
            fileId: request.fileId, requestId: request.id, type: 'DIGEST_SIGNED', signerName: input.signerName,
            digest: Buffer.from(fromB64(input.digest)).toString('hex'), algorithm: input.algorithm, ...m,
        });
    }
    return result;
}

export async function publicTimestamp(requestId: string, auth: string, query: Uint8Array, m: ClientMeta): Promise<RelayResponse | ServiceResult<never>> {
    const config = await signatureConfig();
    if (!config) return UNAVAILABLE;
    if (!(await loadPublic(requestId, auth, m))) return fail(404, NOT_FOUND);
    return relayTimestamp(config, query);
}

export async function publicRevocation(requestId: string, auth: string, input: RevocationRelayRequest, m: ClientMeta): Promise<RelayResponse | ServiceResult<never>> {
    const config = await signatureConfig();
    if (!config) return UNAVAILABLE;
    if (!(await loadPublic(requestId, auth, m))) return fail(404, NOT_FOUND);
    return relayRevocation(config, input);
}

/** Ticket d'envoi du PDF signé : seulement après une signature par le cachet pour cette demande. */
export async function publicUpload(requestId: string, auth: string, input: PublicUploadInput, m: ClientMeta): Promise<ServiceResult<TransferTicket>> {
    const found = await loadPublic(requestId, auth, m);
    if (!found) return fail(404, NOT_FOUND);
    const { request, file } = found;
    if (request.signCalls === 0) return fail(409, 'Signez le document avant de l\'envoyer.');
    try {
        return ok(await openSignedReplaceTransfer(request, { ...input, keyVersion: file.keyVersion, mimeType: PDF_MIME }, SIGNATURE_LIMITS.maxGrowthBytes));
    } catch (error) {
        if (error instanceof TransferError) return fail(error.status, error.message);
        throw error;
    }
}

export const isRelayResponse = (value: RelayResponse | ServiceResult<never>): value is RelayResponse => 'contentType' in value;
