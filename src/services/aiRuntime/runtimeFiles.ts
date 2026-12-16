import { createHash } from 'crypto';
import { z } from 'zod';
import { err, ok, type Result, type ServiceCtx } from './conversationResult.js';
import type { AuthorizedConversation } from './conversationLease.js';
import { checkToolGate } from './conversationTools.js';
import { formatIntSchema } from './conversationValidation.js';

/**
 * Lecture d'un fichier d'espace par le runtime, étape 2 du relais CDN (synco_ai_runtime/docs/plan/10 §4.3 ;
 * 04 §4.3, `POST /e2ee/files/:fileId/download`). Le contenu ne passe jamais par l'API : elle rend seulement
 * le ticket CDN `down` (60 s), le chemin de l'objet et les champs de chiffrement (clé du fichier emballée sous la
 * clé d'espace). Le worker les présente au relais du superviseur, qui joint SEUL le CDN configuré, puis déchiffre.
 *
 * Contrôles, dans l'ordre (aucun ne confirme l'existence d'un objet hors périmètre) :
 *   1. porte de l'outil `read_file` (module IA, politique D5, bail courant) ;
 *   2. le fichier appartient à l'org de l'autorisation ET à un espace, ni pièce jointe de MP (EX-13) ni de
 *      support : sinon `out_of_scope` (comme un fichier inconnu) ;
 *   3. l'utilisateur y a accès MAINTENANT, par le MÊME service que `GET /api/cdn/meta/:id` : sinon `out_of_scope` ;
 *   4. l'entrée `space:<workspaceId>` de la version de la clé du fichier figure dans la délégation : sinon
 *      `key_not_delegated` ;
 *   5. taille en clair ≤ 256 Kio : sinon `413 file_too_large`.
 */

/** Plus gros fichier lu par le runtime, en clair (09 §4.2, `MAX_TEXT_BYTES` de l'app). */
export const MAX_RUNTIME_FILE_PLAIN_BYTES = 262_144;
/** Durée du ticket de téléchargement remis au worker. */
export const RUNTIME_DOWNLOAD_TICKET_SECS = 60;
/** Outil dont dépend la route (porte, politique). */
export const RUNTIME_READ_FILE_TOOL = 'read_file';

export const runtimeFileDownloadSchema = z.object({ leaseEpoch: formatIntSchema }).strict();
export type RuntimeFileDownloadBody = z.infer<typeof runtimeFileDownloadSchema>;

export interface RuntimeFileDownload {
    ticket: string;
    /** Chemin de l'objet sur le CDN : `/v1/files/<blobId>` (le superviseur le contrôle, l'hôte vient de sa configuration). */
    objectPath: string;
    /** Taille stockée (chiffrée), celle que le ticket couvre. */
    size: number;
    encryptedFileKey: string;
    keyVersion: number;
    iv: string;
    mimeType: string;
    /** `baseVersion` de 12 §4.2 : empreinte opaque de (fichier, contenu), comme `fileVersion` de l'app. */
    version: string;
    /** Espace du fichier : clé d'espace à employer. */
    workspaceId: string;
    /** Nom de l'enregistrement (comparé au manifeste authentifié du fichier, FC11). */
    originalName: string;
}

/** Marge admise entre la taille stockée et la taille en clair (étiquettes GCM, 4 Kio : même borne que le relais cdn). */
export const MAX_STORED_OVERHEAD_BYTES = 4096;
/** Étiquette GCM de 16 octets ajoutée à CHAQUE morceau chiffré (la taille d'un morceau vient de l'IV `v2:<taille>:…`). */
const TAG_BYTES = 16;
const IV_V2 = /^v2:(\d{1,9}):[A-Za-z0-9+/]{11}=$/;

/** Taille en clair d'un fichier E2EE v2 depuis sa taille stockée, ou `null` (format inconnu, taille incohérente). */
export function plainSizeOfStored(iv: string, storedSize: number): number | null {
    const m = IV_V2.exec(iv);
    const chunkSize = m ? Number(m[1]) : 0;
    if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0 || !Number.isSafeInteger(storedSize) || storedSize < TAG_BYTES) return null;
    const chunks = Math.max(1, Math.ceil(storedSize / (chunkSize + TAG_BYTES)));
    const plain = storedSize - chunks * TAG_BYTES;
    return plain >= 0 ? plain : null;
}

/** Empreinte opaque rendue comme `version` (l'identifiant de blob n'est jamais exposé) : `fileVersion` de l'app. */
export function fileVersionOf(fileId: string, blobId: string): string {
    return createHash('sha256').update(`${fileId}\u001f${blobId}`, 'utf8').digest('hex').slice(0, 24);
}

export async function openRuntimeFileDownload(
    ctx: ServiceCtx,
    conv: AuthorizedConversation,
    runtimeId: string,
    fileId: string,
    body: RuntimeFileDownloadBody,
): Promise<Result<RuntimeFileDownload>> {
    const { userId, orgId } = conv.session;
    const gate = await checkToolGate(ctx, orgId, RUNTIME_READ_FILE_TOOL, { sessionId: conv.session.id, authId: conv.authId, runtimeId, leaseEpoch: body.leaseEpoch });
    if (!gate.ok) return gate;

    const file = await ctx.db.storedFile.findUnique({
        where: { id: fileId },
        select: {
            id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, threadId: true, taskId: true, folderId: true,
            supportMessageId: true, supportTicketId: true, blobId: true, size: true, mimeType: true, originalName: true,
            encryptedFileKey: true, keyVersion: true, iv: true,
        },
    });
    // Autre org, sans espace, MP, support, inconnu : même réponse (aucun oracle d'existence).
    if (!file || file.orgId !== orgId || !file.workspaceId || file.dmMessageId || file.supportMessageId || file.supportTicketId) return err('out_of_scope');
    if (!(await ctx.deps.canReadStoredFile(userId, file))) return err('out_of_scope');
    // Le runtime lit au nom de l'espace : le propriétaire du fichier, qui a quitté l'espace, n'y a plus accès
    // (`canAccessStoredFile` le laisse passer pour la route HTTP, volontairement inchangée).
    if (!(await ctx.deps.isCurrentSpaceMember(userId, file.workspaceId))) return err('out_of_scope');

    const entry = await ctx.db.aiRuntimeDelegationEntry.findFirst({
        where: { delegationId: conv.delegationId, kind: 'space', ref: file.workspaceId, version: file.keyVersion },
        select: { id: true },
    });
    if (!entry) return err('key_not_delegated');

    // Borne sur la taille stockée avant tout calcul et toute signature : contenu max + marge (étiquettes, en-têtes).
    if (Number(file.size) > MAX_RUNTIME_FILE_PLAIN_BYTES + MAX_STORED_OVERHEAD_BYTES) return err('file_too_large');
    const plain = plainSizeOfStored(file.iv, Number(file.size));
    if (plain === null) return err('invalid_body');
    if (plain > MAX_RUNTIME_FILE_PLAIN_BYTES) return err('file_too_large');

    const signed = await ctx.deps.signFileDownload(userId, file, RUNTIME_DOWNLOAD_TICKET_SECS);
    if (!signed) return err('not_found');
    // Le blob a pu être remplacé entre la lecture de la ligne et la relève sur disque : la taille couverte par le ticket fait foi.
    const signedPlain = plainSizeOfStored(file.iv, signed.size);
    if (signedPlain === null || signedPlain > MAX_RUNTIME_FILE_PLAIN_BYTES) return err('file_too_large');
    return ok({
        ticket: signed.ticket,
        objectPath: `/v1/files/${file.blobId}`,
        size: signed.size,
        encryptedFileKey: file.encryptedFileKey,
        keyVersion: file.keyVersion,
        iv: file.iv,
        mimeType: file.mimeType,
        version: fileVersionOf(file.id, file.blobId),
        workspaceId: file.workspaceId,
        originalName: file.originalName,
    });
}
