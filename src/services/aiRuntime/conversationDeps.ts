import { errorTag } from './conversationResult.js';
import type { RequestHandler } from 'express';
import type { PermissionResult } from '@/utils/getPermission.js';
import type { AccessResult } from '@/utils/access.js';
import type { RuntimeStreamEvent } from './runtimeStreamEvents.js';
import type { PolicyReadDb } from './featurePolicy.js';
import type { OrgRuntimePolicy } from './runtimePolicyContract.js';
import type { RuntimeToolSpec as ToolSpec } from '@/services/ai/toolSpec.js';
import type { CreateThreadBody, CreatedThread, ThreadCreator, ThreadTarget } from '@/services/threadCreationService.js';
import type { ServiceResult } from '@/services/ai/serviceResult.js';
import type { CreateTransferInput, TransferTicket } from '@/cdn/cdnTransfers.js';
import type { SpaceMemberKey } from '@/services/spaceMemberKeysService.js';
import type { EditThreadMessageInput, MessageWriteResult, SendThreadMessageInput } from '@/services/messagesService.js';
import type { AddThreadMembersInput } from '@/services/threadsService.js';
import type { Thread } from '@/types/types.js';

/**
 * Dépendances des services et routes de L03 (conversations v2, délégations, canal interne).
 *
 * Tout ce qui touche la base, les sockets, le push ou le code de L02 est chargé PARESSEUSEMENT
 * (import dynamique) : les modules de L03 restent importables sans `DATABASE_URL` ni clé de
 * chiffrement de champ, ce qui permet de les tester avec une base en mémoire
 * (`conversationTestkit.ts`) et de garder ces tests valides une fois l'implémentation de L02
 * (qui importera Prisma) intégrée.
 */

/** Client Prisma étendu (`prisma-field-encryption`) : type seulement, aucun chargement. */
export type Db = typeof import('@/lib/prisma.js')['prisma'];

export type PushType =
    | 'AI_TURN_DONE'
    | 'AI_AWAITING_CONFIRMATION'
    | 'AI_AWAITING_KEY'
    | 'AI_AWAITING_USER'
    | 'AI_FAILED'
    | 'AI_AUTONOMY_WITHDRAWN'
    | 'AI_WEB_ACCESS_WITHDRAWN';

export interface ThreadEnvelopeResetPayload {
    orgId: string;
    threadId: string;
    resetAt: string;
    resetBy: string;
}

export interface SessionStatusSocketPayload {
    orgId: string;
    sessionId: string;
    status: string;
    lastErrorCode: string | null;
    regime: string | null;
}

/** Ouverture d'un envoi CDN : ticket, ou statut HTTP de l'erreur métier (`TransferError`). */
export type UploadTransferResult = { ok: true; ticket: TransferTicket } | { ok: false; status: number };

/** Fichier stocké vu du canal du runtime (relais CDN, 04 §4.3) : ce qu'il faut pour contrôler l'accès et signer un ticket. */
export interface StoredFileForRuntime {
    id: string;
    ownerId: string | null;
    orgId: string | null;
    workspaceId: string | null;
    messageId: string | null;
    dmMessageId: string | null;
    /** Fichier de salon rangé dans un dossier d'espace (transcription d'appel) : l'accès au salon s'ajoute à celui du dossier. */
    threadId?: string | null;
    taskId: string | null;
    folderId: string | null;
    supportMessageId: string | null;
    supportTicketId: string | null;
    blobId: string;
}

/** Ticket de téléchargement CDN signé pour un blob (`size` = taille stockée relevée au moment de l'émission). */
export interface FileDownloadTicket {
    ticket: string;
    expiresAt: number;
    size: number;
}

/** Liste fermée des fonctionnalités à politique d'org (12 §11.1, L03h). */
export type { PolicyFeature } from './featurePolicyContract.js';
import type { PolicyFeature } from './featurePolicyContract.js';

/** `isFeatureAllowed` (12 §11.2) : « autorisé et activé » = les deux. */
export interface FeatureDecision {
    allowed: boolean;
    enabled: boolean;
}

export interface ConversationDeps {
    db(): Promise<Db>;
    now(): Date;
    getPermission(userId: string, target: { orgId?: string; spaceId?: string; threadId?: string }): Promise<PermissionResult | null>;
    requireThreadAccess(userId: string, threadId: string): Promise<AccessResult>;
    requireSpaceAccess(userId: string, spaceId: string): Promise<AccessResult>;
    readPolicy(aiConfig: unknown): Promise<OrgRuntimePolicy>;
    /** Réveil du runtime (L02, `notifyRuntime`) ; jamais bloquant. */
    notifyRuntime(runtimeId: string, event: RuntimeStreamEvent): Promise<void>;
    /** `ai:session-status` sur la room de l'utilisateur. */
    emitSessionStatus(userId: string, payload: SessionStatusSocketPayload): Promise<void>;
    /** Notification push sans contenu (07 §7). */
    sendPush(userId: string, type: PushType, data: { orgId: string; sessionId?: string }): Promise<void>;
    getToolSpec(name: string): Promise<ToolSpec | undefined>;
    listTools(): Promise<ToolSpec[]>;
    /** Second verrou de L02 (04 §3.2) pour les routes S+A. */
    sessionAuthorization: RequestHandler;
    /** Création de salon : MÊME service que `POST /api/threads/…` (threadCreationService.ts). */
    createThread(creator: ThreadCreator, target: ThreadTarget, body: CreateThreadBody): Promise<ServiceResult<CreatedThread>>;
    /** Ouverture d'envoi CDN : MÊME service que `POST /api/cdn/transfers/uploads` (`openCreateTransfer`). */
    openUploadTransfer(userId: string, input: CreateTransferInput): Promise<UploadTransferResult>;
    /** Accès en lecture à un fichier stocké : MÊME contrôle que `GET /api/cdn/meta/:id` (`canAccessStoredFile`, READ). */
    canReadStoredFile(userId: string, file: StoredFileForRuntime): Promise<boolean>;
    /**
     * Appartenance ACTUELLE à l'espace (`membersId`), sans les dérogations de `canAccessStoredFile` (propriétaire du
     * fichier, propriétaire de l'org) : exigée en plus par la route de lecture du runtime.
     */
    isCurrentSpaceMember(userId: string, spaceId: string): Promise<boolean>;
    /**
     * Ticket CDN `down` de `ttlSecs` secondes pour le blob du fichier (même signature que `GET /api/cdn/meta/:id`),
     * lié à sa taille et à sa date de modification ; `null` si le blob est absent du disque.
     */
    signFileDownload(userId: string, file: StoredFileForRuntime, ttlSecs: number): Promise<FileDownloadTicket | null>;
    /** `thread:key-envelope-reset` sur les salles données (mêmes salles que `thread:created`). */
    emitThreadEnvelopeReset(rooms: string[], payload: ThreadEnvelopeResetPayload): Promise<void>;
    /**
     * Politique d'org d'une fonctionnalité (12 §11.2) : `featurePolicy.ts` (L03h). Sans ligne en base,
     * `autonomous_mode` vaut `none` (PC39, administrateurs compris) : aucune délégation `auto` n'est
     * déposable ni utilisable tant qu'une politique ne l'autorise pas.
     */
    isFeatureAllowed(orgId: string, userId: string, feature: PolicyFeature, db?: PolicyReadDb): Promise<FeatureDecision>;
    /** Clés publiques des membres d'un espace : MÊME service que `GET /api/spaces/:spaceId/members-keys`. */
    listSpaceMemberKeys(userId: string, spaceId: string): Promise<ServiceResult<SpaceMemberKey[]>>;
    /** Envoi d'un message de salon : MÊME service que le socket `send-message` (messagesService.ts, L15-rt). */
    sendThreadMessage(userId: string, input: SendThreadMessageInput): Promise<MessageWriteResult<Record<string, unknown>>>;
    /** Modification d'un message de salon : MÊME service que le socket `edit-message`. */
    editThreadMessage(userId: string, input: EditThreadMessageInput): Promise<MessageWriteResult<{ id: string; threadId: string }>>;
    /** Accès à un salon privé : MÊME service que `POST /api/threads/:threadId/members` (threadsService.ts). */
    addThreadMembers(userId: string, threadId: string, input: AddThreadMembersInput): Promise<ServiceResult<Thread>>;
}

const PUSH_TEXT: Record<PushType, { title: string; body: string }> = {
    AI_TURN_DONE: { title: 'Synco AI', body: 'Synco AI a terminé.' },
    AI_AWAITING_CONFIRMATION: { title: 'Synco AI', body: 'Synco AI attend votre confirmation.' },
    AI_AWAITING_KEY: { title: 'Synco AI', body: 'Ouvrez Synco pour donner accès à de nouveaux salons à Synco AI.' },
    AI_AWAITING_USER: { title: 'Synco AI', body: 'Synco AI attend votre réponse.' },
    AI_FAILED: { title: 'Synco AI', body: "Synco AI n'a pas pu terminer." },
    AI_AUTONOMY_WITHDRAWN: { title: 'Synco AI', body: 'Votre organisation a désactivé le mode autonome.' },
    AI_WEB_ACCESS_WITHDRAWN: { title: 'Synco AI', body: "Votre organisation a désactivé l'accès web de Synco AI." },
};

export function pushText(type: PushType): { title: string; body: string } {
    return PUSH_TEXT[type];
}

/**
 * Charge `requireSessionAuthorization` (runtimeAuth.ts, L02) au premier appel : le contrat gelé
 * est importé statiquement depuis `runtimeAuthContract.ts`, l'implémentation seulement ici.
 */
const lazySessionAuthorization: RequestHandler = (req, res, next) => {
    import('./runtimeAuth.js')
        .then((m) => m.requireSessionAuthorization(req, res, next))
        .catch(next);
};

export const defaultConversationDeps: ConversationDeps = {
    async db() {
        return (await import('@/lib/prisma.js')).prisma;
    },
    now: () => new Date(),
    async getPermission(userId, target) {
        return (await import('@/utils/getPermission.js')).default(userId, target);
    },
    async requireThreadAccess(userId, threadId) {
        return (await import('@/utils/access.js')).requireThreadAccess(userId, threadId);
    },
    async requireSpaceAccess(userId, spaceId) {
        return (await import('@/utils/access.js')).requireSpaceAccess(userId, spaceId);
    },
    async readPolicy(aiConfig) {
        return (await import('./runtimePolicy.js')).readOrgRuntimePolicy(aiConfig);
    },
    async notifyRuntime(runtimeId, event) {
        try {
            (await import('./runtimeStream.js')).notifyRuntime(runtimeId, event);
        } catch (error) {
            console.error('[aiRuntime] notifyRuntime a échoué:', errorTag(error));
        }
    },
    async emitSessionStatus(userId, payload) {
        try {
            const { io } = await import('@/websocket/ws.js');
            io.to(`user:${userId}`).emit('ai:session-status', payload);
        } catch (error) {
            console.error('[aiRuntime] ai:session-status non émis:', errorTag(error));
        }
    },
    async sendPush(userId, type, data) {
        // createAndSendNotification : notification persistée (centre de notifications), push FCM (web et
        // Android) et APNS (iOS) selon les préférences de l'utilisateur (`push`, `mentionsOnly`, `sound`),
        // e-mail seulement en mode « tout » (notificationService.ts).
        const { createAndSendNotification, isAgentNotificationEnabled, parseNotificationPrefs } = await import('@/services/notificationService.js');
        // Catégorie « Agent IA » (PC25) : un cas désactivé ne produit ni notification, ni push, ni évènement de bulle.
        const owner = await (await import('@/lib/prisma.js')).prisma.user.findUnique({ where: { id: userId }, select: { notificationPreferences: true } });
        if (!isAgentNotificationEnabled(parseNotificationPrefs(owner?.notificationPreferences), type)) return;
        const text = PUSH_TEXT[type];
        const notification = await createAndSendNotification({
            userId,
            senderId: userId,
            type,
            title: text.title,
            body: text.body,
            data: { ...data, type, route: data.sessionId ? `/${data.orgId}/ai?session=${data.sessionId}` : `/${data.orgId}/ai` },
        });
        // Comme les autres notifications (agendaService, tasksService…) : sans cet évènement, le centre de
        // notifications d'un client ouvert (useNotification.ts, 'notification:push') ne se met à jour
        // qu'au rechargement (L03d, Q19 / PC21).
        try {
            const { io } = await import('@/websocket/ws.js');
            io.to(`user:${userId}`).emit('notification:push', notification);
        } catch (error) {
            console.error('[aiRuntime] notification:push non émis:', errorTag(error));
        }
    },
    async getToolSpec(name) {
        return (await import('@/services/ai/toolRegistry.js')).getToolSpec(name);
    },
    async listTools() {
        return (await import('@/services/ai/toolRegistry.js')).toolRegistry;
    },
    sessionAuthorization: lazySessionAuthorization,
    async createThread(creator, target, body) {
        return (await import('@/services/threadCreationService.js')).createThread(creator, target, body);
    },
    async emitThreadEnvelopeReset(rooms, payload) {
        const { io } = await import('@/websocket/ws.js');
        for (const room of rooms) io.to(room).emit('thread:key-envelope-reset', payload);
    },
    async listSpaceMemberKeys(userId, spaceId) {
        return (await import('@/services/spaceMemberKeysService.js')).listSpaceMemberKeys(userId, spaceId);
    },
    async sendThreadMessage(userId, input) {
        return (await import('@/services/messagesService.js')).sendThreadMessage(userId, input);
    },
    async editThreadMessage(userId, input) {
        return (await import('@/services/messagesService.js')).editThreadMessage(userId, input);
    },
    async addThreadMembers(userId, threadId, input) {
        return (await import('@/services/threadsService.js')).addThreadMembers(userId, threadId, input);
    },
    async isFeatureAllowed(orgId, userId, feature, db) {
        const { isFeatureAllowed } = await import('./featurePolicy.js');
        return isFeatureAllowed(db ?? (await import('@/lib/prisma.js')).prisma, orgId, userId, feature, new Date());
    },
    async canReadStoredFile(userId, file) {
        return (await import('@/cdn/fileAccess.js')).canAccessStoredFile(userId, file, 'READ');
    },
    async isCurrentSpaceMember(userId, spaceId) {
        const { isSpaceMember } = await import('@/utils/access.js');
        return isSpaceMember(userId, spaceId, { isOwner: false });
    },
    async signFileDownload(userId, file, ttlSecs) {
        const { fileManager } = await import('@/cdn/FileManager.js');
        const { signDownloadTicket } = await import('@/cdn/cdnTickets.js');
        const blob = await fileManager.statBlob(file.blobId);
        if (!blob) return null;
        const signed = signDownloadTicket({ fid: file.blobId, sub: userId, size: blob.size, mtimeNs: blob.mtimeNs, ttlSecs });
        return { ticket: signed.ticket, expiresAt: signed.expiresAt, size: blob.size };
    },
    async openUploadTransfer(userId, input) {
        const { openCreateTransfer, TransferError } = await import('@/cdn/cdnTransfers.js');
        try {
            return { ok: true, ticket: await openCreateTransfer(userId, input) };
        } catch (error) {
            if (error instanceof TransferError) return { ok: false, status: error.status };
            throw error;
        }
    },
};
