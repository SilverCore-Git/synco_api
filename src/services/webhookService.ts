import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { generateToken, generateSecret } from '@/utils/webhookSecurity.js';
import { encryptPrivateKey, generateECDHKeyPair } from '@/utils/webhookCrypto.js';
import { computeWebhookStats } from '@/privacy/webhookStats.js';
import { webhookPayloadSchema } from '@/middleware/webhookValidation.js';
import { requireThreadAccess } from '@/utils/access.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import { takeTestSlot } from './outboundTestLimit.js';

/**
 * Webhooks ENTRANTS (un service externe poste dans un salon avec l'URL signée du webhook) : logique de
 * l'outil IA, calquée sur `controllers/webhooks.ts` (mêmes droits, mêmes refus). Ce service ne renvoie
 * JAMAIS le jeton, l'URL d'entrée, le secret HMAC ni la clé privée E2EE (PC103, EX-8) : la sélection
 * Prisma ci-dessous ne les lit même pas. Pour les voir, l'utilisateur ouvre l'écran des webhooks.
 */

/** Plafond de lecture des listes (org de 1000+ membres). */
export const WEBHOOK_LIST_CAP = 100;

export const WEBHOOK_SPACE_CAP = 500;

export const WEBHOOK_PERMISSION_VALUES = ['send_messages', 'send_embeds', 'send_attachments', 'manage_webhook', 'view_stats'] as const;
export type WebhookPermissionValue = (typeof WEBHOOK_PERMISSION_VALUES)[number];

export interface CreateWebhookInput {
    spaceId: string;
    name: string;
    description?: string;
    targetChannelId?: string;
    permissions?: WebhookPermissionValue[];
    e2eeEnabled?: boolean;
    requireSignature?: boolean;
}

export interface UpdateWebhookInput {
    webhookId: string;
    name?: string;
    description?: string;
    targetChannelId?: string;
    permissions?: WebhookPermissionValue[];
    isActive?: boolean;
    e2eeEnabled?: boolean;
    requireSignature?: boolean;
}


/** ORG_WEBHOOKS sur l'espace, comme les routes (`getPermission` ne résout rien hors d'une org où l'on est membre). */
async function hasWebhookRight(userId: string, spaceId: string): Promise<boolean> {
    const perm = await getPermission(userId, { spaceId });
    return !!perm?.permissions['ORG_WEBHOOKS'];
}

async function threadInSpace(threadId: string, spaceId: string): Promise<boolean> {
    return !!(await prisma.thread.findFirst({ where: { id: threadId, workspaceId: spaceId }, select: { id: true } }));
}

type SafeWebhook = Pick<WebhookRow, 'id' | 'workspaceId' | 'name' | 'description' | 'defaultThreadId' | 'permissions' | 'isActive'
    | 'isRateLimited' | 'e2eeEnabled' | 'requireSignature' | 'usageCount' | 'errorCount' | 'lastUsedAt' | 'lastErrorAt' | 'createdAt'>;

/** Forme rendue au modèle : explicite champ par champ, pour qu'un futur champ secret n'y passe jamais par ricochet. */
function view(w: SafeWebhook) {
    return {
        id: w.id,
        spaceId: w.workspaceId,
        name: w.name,
        description: w.description,
        targetChannelId: w.defaultThreadId,
        permissions: w.permissions,
        isActive: w.isActive,
        isRateLimited: w.isRateLimited,
        e2eeEnabled: w.e2eeEnabled,
        requireSignature: w.requireSignature,
        usageCount: w.usageCount,
        errorCount: w.errorCount,
        lastUsedAt: w.lastUsedAt,
        lastErrorAt: w.lastErrorAt,
        createdAt: w.createdAt,
    };
}

/** Salon cible d'un webhook (PC106) : dans l'espace du webhook, et le créateur y a accès (membre de l'org, de l'espace, du salon privé). */
export async function checkWebhookChannel(creatorId: string, spaceId: string, threadId: string): Promise<ServiceResult<null>> {
    if (!(await threadInSpace(threadId, spaceId))) return fail(400, 'targetChannelId does not belong to this workspace');
    const access = await requireThreadAccess(creatorId, threadId);
    if (!access.ok) return fail(403, 'You do not have access to this channel');
    return ok(null);
}

type WebhookRow = NonNullable<Awaited<ReturnType<typeof prisma.webhook.findUnique>>>;

/** Comme getWebhook/getWebhookStats : le créateur, ou un porteur d'ORG_WEBHOOKS sur l'espace. */
async function loadReadable(userId: string, webhookId: string, orgId?: string): Promise<ServiceResult<{ row: WebhookRow; isCreator: boolean }>> {
    const row = await prisma.webhook.findFirst({
        where: { id: webhookId, ...(orgId ? { workspace: { orgId } } : {}) },
    });
    if (!row) return fail(404, 'Webhook not found');
    const isCreator = row.creatorId === userId;
    if (!isCreator && !(await hasWebhookRight(userId, row.workspaceId))) {
        return fail(403, 'You do not have permission to view this webhook');
    }
    return ok({ row, isCreator });
}

/** GET /webhooks/:id (ligne complète : la route masque elle-même ce qui doit l'être). */
export async function getWebhookRow(userId: string, webhookId: string, orgId?: string) {
    return loadReadable(userId, webhookId, orgId);
}

/** GET /space/:spaceId/webhooks. `take` : plafond optionnel (l'outil), sans plafond pour la route. */
export async function listSpaceWebhookRows(userId: string, spaceId: string, orgId?: string, take?: number): Promise<ServiceResult<{ rows: WebhookRow[]; truncated: boolean }>> {
    const space = await prisma.workSpace.findFirst({ where: { id: spaceId, ...(orgId ? { orgId } : {}) }, select: { id: true } });
    if (!space) return fail(404, 'Workspace not found');
    if (!(await hasWebhookRight(userId, spaceId))) return fail(403, 'Permission ORG_WEBHOOKS requise');
    const rows = await prisma.webhook.findMany({
        where: { workspaceId: spaceId },
        orderBy: { createdAt: 'desc' },
        ...(take ? { take: take + 1 } : {}),
    });
    return ok({ rows: take ? rows.slice(0, take) : rows, truncated: !!take && rows.length > take });
}

/** GET /orgs/:orgId/webhooks. `limits` : plafonds optionnels (l'outil) ; `truncated` si l'un d'eux est atteint. */
export async function listOrgWebhookRows(userId: string, orgId: string, limits?: { spaces: number; webhooks: number }): Promise<ServiceResult<{ rows: WebhookRow[]; truncated: boolean }>> {
    // Appartenance à l'org d'abord (ne rien révéler à un inconnu), puis ORG_WEBHOOKS espace par espace.
    if (!(await getPermission(userId, { orgId }))) return fail(403, 'You do not have access to this organization');
    const spaces = await prisma.workSpace.findMany({
        where: { orgId }, select: { id: true },
        ...(limits ? { take: limits.spaces + 1 } : {}),
    });
    const spacesTruncated = !!limits && spaces.length > limits.spaces;
    const allowed: string[] = [];
    for (const s of limits ? spaces.slice(0, limits.spaces) : spaces) if (await hasWebhookRight(userId, s.id)) allowed.push(s.id);
    if (allowed.length === 0) return ok({ rows: [], truncated: spacesTruncated });
    const rows = await prisma.webhook.findMany({
        where: { workspaceId: { in: allowed } },
        orderBy: { createdAt: 'desc' },
        ...(limits ? { take: limits.webhooks + 1 } : {}),
    });
    const rowsTruncated = !!limits && rows.length > limits.webhooks;
    return ok({ rows: limits ? rows.slice(0, limits.webhooks) : rows, truncated: spacesTruncated || rowsTruncated });
}

export async function listWebhooksForAgent(userId: string, orgId: string, spaceId?: string): Promise<ServiceResult<unknown>> {
    const r = spaceId
        ? await listSpaceWebhookRows(userId, spaceId, orgId, WEBHOOK_LIST_CAP)
        : await listOrgWebhookRows(userId, orgId, { spaces: WEBHOOK_SPACE_CAP, webhooks: WEBHOOK_LIST_CAP });
    if (!r.ok) return r;
    const webhooks = r.data.rows.map(view);
    return ok({ webhooks, total: webhooks.length, truncated: r.data.truncated });
}

export async function getWebhookForAgent(userId: string, orgId: string, webhookId: string): Promise<ServiceResult<unknown>> {
    const found = await loadReadable(userId, webhookId, orgId);
    if (!found.ok) return found;
    const counts = await computeWebhookStats(prisma, found.data.row.id);
    return ok({
        webhook: { ...view(found.data.row), createdByMe: found.data.isCreator },
        stats: { totalCalls: counts.totalCalls, successCount: counts.successCount, errorCount: counts.errorCount, window: counts.window },
        // PC103 / EX-8 : ni jeton, ni URL d'entrée, ni secret. L'écran des webhooks les montre au créateur.
        note: "L'URL d'entrée et le secret ne sont pas communiqués ici : ils se consultent dans l'écran des webhooks.",
    });
}

export interface WebhookAuditMeta { ipAddress?: string; userAgent?: string; via?: string }

export interface CreateWebhookCoreInput extends CreateWebhookInput { avatarUrl?: string }

/** POST /space/:spaceId/webhooks. Salon obligatoire et accessible au créateur (PC106). Renvoie la ligne complète et le secret. */
export async function createWebhookCore(
    userId: string, input: CreateWebhookCoreInput, meta: WebhookAuditMeta = {}, orgId?: string,
): Promise<ServiceResult<{ row: WebhookRow; secret: string }>> {
    const workspace = await prisma.workSpace.findFirst({ where: { id: input.spaceId, ...(orgId ? { orgId } : {}) }, select: { id: true } });
    if (!workspace) return fail(404, 'Workspace not found');
    if (!(await hasWebhookRight(userId, input.spaceId))) return fail(403, 'Permission ORG_WEBHOOKS requise');

    if (!input.targetChannelId) return fail(400, 'targetChannelId is required');
    const channel = await checkWebhookChannel(userId, input.spaceId, input.targetChannelId);
    if (!channel.ok) return channel;

    const e2eeEnabled = input.e2eeEnabled ?? false;
    let publicKey: string | null = null;
    let privateKey: string | null = null;
    let keyIv: string | null = null;
    if (e2eeEnabled) {
        // ECDH P-256 : la clé publique peut être diffusée ; la clé privée ne quitte jamais le serveur (cf. H4).
        const keyPair = await generateECDHKeyPair();
        publicKey = keyPair.publicKey;
        const encrypted = await encryptPrivateKey(keyPair.privateKey);
        privateKey = encrypted.encrypted;
        keyIv = encrypted.iv;
    }
    const secret = generateSecret();
    const permissions = input.permissions ?? ['send_messages'];
    const row = await prisma.webhook.create({
        data: {
            workspaceId: input.spaceId,
            creatorId: userId,
            name: input.name,
            description: input.description,
            avatarUrl: input.avatarUrl,
            defaultThreadId: input.targetChannelId,
            token: generateToken(),
            secret,
            e2eeEnabled,
            // Signature obligatoire par défaut (audit P17).
            requireSignature: input.requireSignature ?? true,
            publicKey,
            privateKey,
            keyIv,
            permissions,
        },
    });
    await prisma.webhookAuditLog.create({
        data: {
            webhookId: row.id,
            action: 'create',
            userId,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            // Aucun jeton ni URL dans l'audit (audit P22).
            metadata: { name: input.name, description: input.description, permissions, e2eeEnabled, ...(meta.via ? { via: meta.via } : {}) },
            success: true,
        },
    });
    return ok({ row, secret });
}

export async function createWebhookForAgent(userId: string, orgId: string, input: CreateWebhookInput): Promise<ServiceResult<unknown>> {
    const r = await createWebhookCore(userId, input, { via: 'synco_ai' }, orgId);
    if (!r.ok) return r;
    return ok({
        webhook: { ...view(r.data.row), createdByMe: true },
        note: "Webhook créé. Son URL d'entrée et son secret ne sont pas communiqués ici : l'utilisateur les copie depuis l'écran des webhooks.",
    });
}

export interface UpdateWebhookCoreInput {
    name?: string;
    description?: string;
    avatarUrl?: string | null;
    permissions?: WebhookPermissionValue[];
    isActive?: boolean;
    e2eeEnabled?: boolean;
    requireSignature?: boolean;
    /** `null` : refusé (PC106, le salon est obligatoire). */
    targetChannelId?: string | null;
}

/** PUT /webhooks/:id : le créateur seul. Un nouveau salon subit les contrôles de la création (PC106). */
export async function updateWebhookCore(
    userId: string, webhookId: string, input: UpdateWebhookCoreInput,
    opts: { orgId?: string; meta?: WebhookAuditMeta; rejectEmpty?: boolean } = {},
): Promise<ServiceResult<{ row: WebhookRow }>> {
    const webhook = await prisma.webhook.findFirst({ where: { id: webhookId, ...(opts.orgId ? { workspace: { orgId: opts.orgId } } : {}) } });
    if (!webhook) return fail(404, 'Webhook not found');
    if (webhook.creatorId !== userId) return fail(403, 'You can only update your own webhooks');

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.description !== undefined) data.description = input.description;
    if (input.avatarUrl !== undefined) data.avatarUrl = input.avatarUrl;
    if (input.permissions !== undefined) data.permissions = input.permissions;
    if (input.isActive !== undefined) data.isActive = input.isActive;
    if (input.e2eeEnabled !== undefined) data.e2eeEnabled = input.e2eeEnabled;
    // Une paire déjà présente n'est jamais remplacée (messages chiffrés en vol).
    if (input.e2eeEnabled === true && !webhook.publicKey) {
        const keyPair = await generateECDHKeyPair();
        const encrypted = await encryptPrivateKey(keyPair.privateKey);
        data.publicKey = keyPair.publicKey;
        data.privateKey = encrypted.encrypted;
        data.keyIv = encrypted.iv;
    }
    if (input.requireSignature !== undefined) data.requireSignature = input.requireSignature;
    if (input.targetChannelId !== undefined) {
        if (input.targetChannelId === null) return fail(400, 'targetChannelId cannot be removed');
        const channel = await checkWebhookChannel(userId, webhook.workspaceId, input.targetChannelId);
        if (!channel.ok) return channel;
        data.defaultThreadId = input.targetChannelId;
    }
    if (opts.rejectEmpty && Object.keys(data).length === 0) return fail(400, 'Aucune modification demandée.');

    const updated = await prisma.webhook.update({ where: { id: webhook.id }, data });
    await prisma.webhookAuditLog.create({
        data: {
            webhookId: webhook.id,
            action: 'update',
            userId,
            ipAddress: opts.meta?.ipAddress,
            userAgent: opts.meta?.userAgent,
            ...(opts.meta?.via ? { metadata: { via: opts.meta.via } } : {}),
            oldValues: {
                name: webhook.name, description: webhook.description, permissions: webhook.permissions,
                isActive: webhook.isActive, e2eeEnabled: webhook.e2eeEnabled,
            },
            newValues: {
                name: updated.name, description: updated.description, permissions: updated.permissions,
                isActive: updated.isActive, e2eeEnabled: updated.e2eeEnabled,
            },
            success: true,
        },
    });
    return ok({ row: updated });
}

export async function updateWebhookForAgent(userId: string, orgId: string, input: UpdateWebhookInput): Promise<ServiceResult<unknown>> {
    const { webhookId, ...fields } = input;
    const r = await updateWebhookCore(userId, webhookId, fields, { orgId, meta: { via: 'synco_ai' }, rejectEmpty: true });
    return r.ok ? ok({ webhook: { ...view(r.data.row), createdByMe: true } }) : r;
}

/** DELETE /webhooks/:id : le créateur seul. */
export async function deleteWebhookCore(
    userId: string, webhookId: string, opts: { orgId?: string } = {},
): Promise<ServiceResult<null>> {
    const webhook = await prisma.webhook.findFirst({ where: { id: webhookId, ...(opts.orgId ? { workspace: { orgId: opts.orgId } } : {}) } });
    if (!webhook) return fail(404, 'Webhook not found');
    if (webhook.creatorId !== userId) return fail(403, 'You can only delete your own webhooks');
    // Cascade vers les messages et le journal d'audit.
    await prisma.webhook.delete({ where: { id: webhook.id } });
    // Pas de ligne d'audit : elle cascaderait avec le webhook (clé étrangère onDelete: Cascade).
    return ok(null);
}

export async function deleteWebhookForAgent(userId: string, orgId: string, webhookId: string): Promise<ServiceResult<unknown>> {
    const r = await deleteWebhookCore(userId, webhookId, { orgId });
    return r.ok ? ok({ deleted: true }) : r;
}

/** Contenu fixe du message de test : le modèle n'en choisit ni le texte, ni l'identité d'expéditeur. */
export const WEBHOOK_TEST_CONTENT = 'Message de test envoyé depuis Synco AI.';

/**
 * Test : comme POST /webhooks/:id/test, délègue à `receiveWebhook` (message réel dans le salon cible, notifications
 * aux membres). Réponse capturée, jamais relayée telle quelle.
 */
export async function testWebhookForAgent(userId: string, orgId: string, webhookId: string): Promise<ServiceResult<unknown>> {
    const readable = await loadReadable(userId, webhookId, orgId);
    if (!readable.ok) return readable;
    // Après le contrôle de droit : un refus de débit ne révèle rien à qui n'a pas accès.
    if (!takeTestSlot(userId)) return fail(429, 'Trop de tests envoyés : réessayez dans une minute.');
    const full = readable.data.row;

    const { receiveWebhook } = await import('@/controllers/webhooks.js');
    const captured: { status: number; body: Record<string, unknown> } = { status: 200, body: {} };
    const res = {
        status(code: number) { captured.status = code; return res; },
        json(body: Record<string, unknown>) { captured.body = body; return res; },
    };
    const req = {
        params: { webhookId: full.id, token: full.token },
        webhook: full,
        validatedPayload: webhookPayloadSchema.parse({ content: WEBHOOK_TEST_CONTENT }),
        ip: '',
        get: (_name: string): string | undefined => undefined,
    };
    await receiveWebhook(req, res as never);

    if (captured.status >= 400) {
        const message = typeof captured.body.message === 'string' ? captured.body.message : 'Le test du webhook a échoué.';
        return fail(captured.status, message);
    }
    return ok({ sent: true, threadId: captured.body.threadId, messageId: captured.body.messageId });
}
