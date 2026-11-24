import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { generateToken, generateSecret } from '@/utils/webhookSecurity.js';
import { encryptPrivateKey, generateECDHKeyPair } from '@/utils/webhookCrypto.js';
import { computeWebhookStats } from '@/privacy/webhookStats.js';
import { webhookPayloadSchema } from '@/middleware/webhookValidation.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

/**
 * Webhooks ENTRANTS (un service externe poste dans un salon avec l'URL signée du webhook) : logique de
 * l'outil IA, calquée sur `controllers/webhooks.ts` (mêmes droits, mêmes refus). Ce service ne renvoie
 * JAMAIS le jeton, l'URL d'entrée, le secret HMAC ni la clé privée E2EE (PC103, EX-8) : la sélection
 * Prisma ci-dessous ne les lit même pas. Pour les voir, l'utilisateur ouvre l'écran des webhooks.
 */

/** Plafond de lecture des listes (org de 1000+ membres). */
export const WEBHOOK_LIST_CAP = 100;

/** Seule forme de webhook lue par ce service : aucun champ secret n'y figure. */
const SAFE_SELECT = {
    id: true,
    workspaceId: true,
    creatorId: true,
    name: true,
    description: true,
    defaultThreadId: true,
    permissions: true,
    isActive: true,
    isRateLimited: true,
    e2eeEnabled: true,
    requireSignature: true,
    lastUsedAt: true,
    lastErrorAt: true,
    usageCount: true,
    errorCount: true,
    createdAt: true,
} as const;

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

const NOT_FOUND = () => fail(404, 'Webhook introuvable.');
const FORBIDDEN_PERMISSION = () => fail(403, 'Permission ORG_WEBHOOKS requise');

/** ORG_WEBHOOKS sur l'espace, comme les routes (`getPermission` ne résout rien hors d'une org où l'on est membre). */
async function hasWebhookRight(userId: string, spaceId: string): Promise<boolean> {
    const perm = await getPermission(userId, { spaceId });
    return !!perm?.permissions['ORG_WEBHOOKS'];
}

/** Webhook de l'org de la conversation, ou null : un identifiant d'une autre org est traité comme inconnu. */
async function webhookInOrg(webhookId: string, orgId: string) {
    return prisma.webhook.findFirst({
        where: { id: webhookId, workspace: { orgId } },
        select: SAFE_SELECT,
    });
}

/** Espace de l'org de la conversation, ou null. */
async function spaceInOrg(spaceId: string, orgId: string) {
    return prisma.workSpace.findFirst({ where: { id: spaceId, orgId }, select: { id: true } });
}

async function threadInSpace(threadId: string, spaceId: string): Promise<boolean> {
    return !!(await prisma.thread.findFirst({ where: { id: threadId, workspaceId: spaceId }, select: { id: true } }));
}

type SafeWebhook = NonNullable<Awaited<ReturnType<typeof webhookInOrg>>>;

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

export async function listWebhooksForAgent(userId: string, orgId: string, spaceId?: string): Promise<ServiceResult<unknown>> {
    let spaceIds: string[];
    if (spaceId) {
        if (!(await spaceInOrg(spaceId, orgId))) return fail(404, 'Espace introuvable.');
        if (!(await hasWebhookRight(userId, spaceId))) return FORBIDDEN_PERMISSION();
        spaceIds = [spaceId];
    } else {
        // Comme GET /orgs/:orgId/webhooks : appartenance à l'org d'abord, puis ORG_WEBHOOKS espace par espace.
        if (!(await getPermission(userId, { orgId }))) return fail(403, 'You do not have access to this organization');
        const spaces = await prisma.workSpace.findMany({ where: { orgId }, select: { id: true }, take: 500 });
        spaceIds = [];
        for (const s of spaces) if (await hasWebhookRight(userId, s.id)) spaceIds.push(s.id);
    }
    if (spaceIds.length === 0) return ok({ webhooks: [], total: 0, truncated: false });

    const rows = await prisma.webhook.findMany({
        where: { workspaceId: { in: spaceIds } },
        select: SAFE_SELECT,
        orderBy: { createdAt: 'desc' },
        take: WEBHOOK_LIST_CAP + 1,
    });
    const truncated = rows.length > WEBHOOK_LIST_CAP;
    const webhooks = rows.slice(0, WEBHOOK_LIST_CAP).map(view);
    return ok({ webhooks, total: webhooks.length, truncated });
}

/** Lecture : le créateur, ou un porteur d'ORG_WEBHOOKS (comme GET /webhooks/:id, /stats et /test). */
async function readableWebhook(userId: string, orgId: string, webhookId: string): Promise<ServiceResult<SafeWebhook>> {
    const webhook = await webhookInOrg(webhookId, orgId);
    if (!webhook) return NOT_FOUND();
    if (webhook.creatorId !== userId && !(await hasWebhookRight(userId, webhook.workspaceId))) {
        return fail(403, 'You do not have permission to view this webhook');
    }
    return ok(webhook);
}

export async function getWebhookForAgent(userId: string, orgId: string, webhookId: string): Promise<ServiceResult<unknown>> {
    const found = await readableWebhook(userId, orgId, webhookId);
    if (!found.ok) return found;
    const counts = await computeWebhookStats(prisma, found.data.id);
    return ok({
        webhook: { ...view(found.data), createdByMe: found.data.creatorId === userId },
        stats: { totalCalls: counts.totalCalls, successCount: counts.successCount, errorCount: counts.errorCount, window: counts.window },
        // PC103 / EX-8 : ni jeton, ni URL d'entrée, ni secret. L'écran des webhooks les montre au créateur.
        note: "L'URL d'entrée et le secret ne sont pas communiqués ici : ils se consultent dans l'écran des webhooks.",
    });
}

export async function createWebhookForAgent(userId: string, orgId: string, input: CreateWebhookInput): Promise<ServiceResult<unknown>> {
    if (!(await spaceInOrg(input.spaceId, orgId))) return fail(404, 'Espace introuvable.');
    if (!(await hasWebhookRight(userId, input.spaceId))) return FORBIDDEN_PERMISSION();

    // Le salon par défaut doit appartenir à cet espace, sinon le webhook posterait dans une autre organisation.
    if (input.targetChannelId && !(await threadInSpace(input.targetChannelId, input.spaceId))) {
        return fail(400, 'targetChannelId does not belong to this workspace');
    }

    const e2eeEnabled = input.e2eeEnabled ?? false;
    let publicKey: string | null = null;
    let privateKey: string | null = null;
    let keyIv: string | null = null;
    if (e2eeEnabled) {
        const keyPair = await generateECDHKeyPair();
        publicKey = keyPair.publicKey;
        const encrypted = await encryptPrivateKey(keyPair.privateKey);
        privateKey = encrypted.encrypted;
        keyIv = encrypted.iv;
    }

    const created = await prisma.webhook.create({
        data: {
            workspaceId: input.spaceId,
            creatorId: userId,
            name: input.name,
            description: input.description,
            defaultThreadId: input.targetChannelId,
            token: generateToken(),
            secret: generateSecret(),
            e2eeEnabled,
            // Signature obligatoire par défaut (audit P17), comme la route.
            requireSignature: input.requireSignature ?? true,
            publicKey,
            privateKey,
            keyIv,
            permissions: input.permissions ?? ['send_messages'],
        },
        select: SAFE_SELECT,
    });

    await prisma.webhookAuditLog.create({
        data: {
            webhookId: created.id,
            action: 'create',
            userId,
            // Aucun jeton ni URL dans l'audit (audit P22). `via` distingue un geste de l'agent d'un geste manuel.
            metadata: { name: input.name, description: input.description, permissions: created.permissions, e2eeEnabled, via: 'synco_ai' },
            success: true,
        },
    });

    return ok({
        webhook: { ...view(created), createdByMe: true },
        note: "Webhook créé. Son URL d'entrée et son secret ne sont pas communiqués ici : l'utilisateur les copie depuis l'écran des webhooks.",
    });
}

export async function updateWebhookForAgent(userId: string, orgId: string, input: UpdateWebhookInput): Promise<ServiceResult<unknown>> {
    const webhook = await webhookInOrg(input.webhookId, orgId);
    if (!webhook) return NOT_FOUND();
    // Comme PUT /webhooks/:id : le créateur seul.
    if (webhook.creatorId !== userId) return fail(403, 'You can only update your own webhooks');

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.description !== undefined) data.description = input.description;
    if (input.permissions !== undefined) data.permissions = input.permissions;
    if (input.isActive !== undefined) data.isActive = input.isActive;
    if (input.requireSignature !== undefined) data.requireSignature = input.requireSignature;
    if (input.e2eeEnabled !== undefined) data.e2eeEnabled = input.e2eeEnabled;
    if (input.e2eeEnabled === true) {
        // Une paire déjà présente n'est jamais remplacée (messages chiffrés en vol).
        const existing = await prisma.webhook.findUnique({ where: { id: webhook.id }, select: { publicKey: true } });
        if (!existing?.publicKey) {
            const keyPair = await generateECDHKeyPair();
            const encrypted = await encryptPrivateKey(keyPair.privateKey);
            data.publicKey = keyPair.publicKey;
            data.privateKey = encrypted.encrypted;
            data.keyIv = encrypted.iv;
        }
    }
    if (input.targetChannelId !== undefined && !(await threadInSpace(input.targetChannelId, webhook.workspaceId))) {
        return fail(400, 'targetChannelId does not belong to this workspace');
    }
    if (input.targetChannelId !== undefined) data.defaultThreadId = input.targetChannelId;
    if (Object.keys(data).length === 0) return fail(400, 'Aucune modification demandée.');

    const updated = await prisma.webhook.update({ where: { id: webhook.id }, data, select: SAFE_SELECT });

    await prisma.webhookAuditLog.create({
        data: {
            webhookId: webhook.id,
            action: 'update',
            userId,
            metadata: { via: 'synco_ai' },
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

    return ok({ webhook: { ...view(updated), createdByMe: true } });
}

export async function deleteWebhookForAgent(userId: string, orgId: string, webhookId: string): Promise<ServiceResult<unknown>> {
    const webhook = await webhookInOrg(webhookId, orgId);
    if (!webhook) return NOT_FOUND();
    if (webhook.creatorId !== userId) return fail(403, 'You can only delete your own webhooks');

    await prisma.webhook.delete({ where: { id: webhook.id } });
    // Pas de ligne d'audit : elle cascade avec le webhook (clé étrangère), comme la route.
    return ok({ deleted: true });
}

/** Contenu fixe du message de test : le modèle n'en choisit ni le texte, ni l'identité d'expéditeur. */
export const WEBHOOK_TEST_CONTENT = 'Message de test envoyé depuis Synco AI.';

/**
 * Test : comme POST /webhooks/:id/test, délègue à `receiveWebhook` (message réel dans le salon cible, notifications
 * aux membres). Réponse capturée, jamais relayée telle quelle.
 */
export async function testWebhookForAgent(userId: string, orgId: string, webhookId: string): Promise<ServiceResult<unknown>> {
    const readable = await readableWebhook(userId, orgId, webhookId);
    if (!readable.ok) return readable;
    // `receiveWebhook` a besoin de la ligne complète (clé E2EE chiffrée, etc.) : lue ici, jamais renvoyée.
    const full = await prisma.webhook.findUnique({ where: { id: readable.data.id } });
    if (!full) return NOT_FOUND();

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
