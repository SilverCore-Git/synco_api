import { prisma } from '@/lib/prisma.js';
import { io } from '@/websocket/ws.js';
import { emitNewMessageNotif } from '@/websocket/newMessageNotif.js';
import getPermission from '@/utils/getPermission.js';
import {
  generateToken,
  generateSecret
} from '@/utils/webhookSecurity.js';
import {
  encryptPrivateKey,
  generateECDHKeyPair,
  decryptPrivateKey,
  decryptMessage,
  deriveWebhookAESKeyFromECDH
} from '@/utils/webhookCrypto.js';
import {
  mapDiscordToSynco,
  mapGitHubToSynco,
  isDiscordPayload,
  isGitHubPayload,
  isSyncoPayload
} from '@/utils/webhookMappers.js';
import { createAndSendNotification, filterUnmutedRecipients } from '@/services/notificationService.js';
import type { Response } from 'express';
import type { Webhook, WebhookPayload } from '@/types/webhooks.js';
import crypto from 'crypto';
import { webhookPayloadSchema, sanitizeWebhookEmbeds } from '@/middleware/webhookValidation.js';
import { ZodError } from 'zod';
import { missingWebhookPermissions } from '@/utils/webhookPermissions.js';
import { PROCESSED_WEBHOOK_CLEARED } from '../privacy/earlyDeletion.js';

// ============================================
// Configuration
// ============================================

const API_URL = process.env.API_URL || 'https://api.synco.fr';

// ============================================
// Contrôleurs de gestion des webhooks
// ============================================

/**
 * Crée un nouveau webhook pour un workspace
 * Requiert: JWT auth, permissions sur le workspace
 */
export async function createWebhook(req: any, res: Response): Promise<void> {
  try {
    // Mapper spaceId (URL param) vers workspaceId (utilisé dans le backend)
    const workspaceId = req.params.spaceId;
    const {
      name,
      description,
      permissions = ['send_messages'],
      e2eeEnabled = false
    } = req.body;
    // Lu depuis la sortie Zod pour bénéficier du défaut `true` (audit P17).
    const requireSignature: boolean = req.validatedWebhookData?.requireSignature ?? true;
    // Idem : la photo passe par la sortie Zod, seule à faire respecter la
    // borne de taille et le format data URL.
    const avatarUrl: string | undefined = req.validatedWebhookData?.avatarUrl;
    const creatorId = req.user!.sub;

    const workspace = await prisma.workSpace.findUnique({
      where: { id: workspaceId },
      include: { organization: true }
    });

    if (!workspace) {
      res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Workspace not found'
      });
      return;
    }

    const perm = await getPermission(creatorId, { spaceId: workspaceId });
    if (!perm || !perm.permissions['ORG_WEBHOOKS']) {
      res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'Permission ORG_WEBHOOKS requise'
      });
      return;
    }


    // Le salon par défaut, s'il est fourni, doit appartenir à cet espace —
    // sinon le webhook pourrait poster dans un salon d'une organisation tierce.
    const targetChannelId: string | undefined = req.validatedWebhookData.targetChannelId;
    if (targetChannelId) {
      const validThread = await prisma.thread.findFirst({
        where: { id: targetChannelId, workspaceId },
        select: { id: true },
      });
      if (!validThread) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'targetChannelId does not belong to this workspace'
        });
        return;
      }
    }

    // Générer token et secret
    const token = generateToken();
    const secret = generateSecret();
    
    // Générer les clés E2EE si nécessaire
    let publicKey: string | null = null;
    let privateKey: string | null = null;
    let keyIv: string | null = null;
    
    if (e2eeEnabled) {
      // ECDH P-256 : la clé publique peut être diffusée sans risque à
      // l'intégration externe, la clé privée ne quitte jamais le serveur (cf. H4).
      const keyPair = await generateECDHKeyPair();
      publicKey = keyPair.publicKey;

      const encrypted = await encryptPrivateKey(keyPair.privateKey);
      privateKey = encrypted.encrypted;
      keyIv = encrypted.iv;
    }
    
    // Créer le webhook
    const webhook = await prisma.webhook.create({
      data: {
        workspaceId,
        creatorId,
        name,
        description,
        avatarUrl,
        defaultThreadId: targetChannelId,
        token,
        secret,
        e2eeEnabled,
        requireSignature,
        publicKey,
        privateKey,
        keyIv,
        permissions
      }
    });
    
    // URL du webhook
    const url = `${API_URL}/api/webhooks/${webhook.id}/${webhook.token}`;
    
    // Audit log
    await prisma.webhookAuditLog.create({
      data: {
        webhookId: webhook.id,
        action: 'create',
        userId: creatorId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        // `url` contient le token — même règle qu'à la régénération (audit P22).
        metadata: {
          name,
          description,
          permissions,
          e2eeEnabled
        },
        success: true
      }
    });
    
    // Retourner la réponse
    res.status(201).json({
      success: true,
      webhook: {
        ...webhook,
        url,
        // NE PAS RETOURNER LE SECRET EN PRODUCTION
        // Sauf pour la première création (l'UI peut l'afficher une fois)
        secret: e2eeEnabled ? undefined : secret
      }
    });
    
  } catch (error: any) {
    console.error('[WebhookController] createWebhook error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      // Jamais error.message brut : noms de modèles/colonnes Prisma, chemins
      // du système de fichiers, hôtes internes (audit P16).
      message: 'An unexpected error occurred'
    });
  }
}

/**
 * Masque d'un webhook renvoyé dans un listing.
 *
 * L'URL complète (jeton compris) n'est révélée qu'à la création et à la
 * régénération explicite — jamais dans un listing (cf. audit H3).
 */
function toListedWebhook(webhook: any) {
  return {
    ...webhook,
    secret: undefined,
    token: undefined,
    privateKey: undefined,
    keyIv: undefined,
    urlPreview: `${API_URL}/api/webhooks/${webhook.id}/${'•'.repeat(24)}`
  };
}

/**
 * Liste les webhooks de TOUS les workspaces d'une organisation.
 * Requiert: JWT auth, et la permission ORG_WEBHOOKS workspace par workspace.
 */
export async function listOrgWebhooks(req: any, res: Response): Promise<void> {
  try {
    const { orgId } = req.params;
    const userId = req.user!.sub;

    // Appartenance à l'organisation d'abord : sans ce contrôle, un inconnu
    // apprendrait au moins qu'elle existe et combien de workspaces elle n'a
    // pas voulu lui montrer.
    const orgPerm = await getPermission(userId, { orgId });
    if (!orgPerm) {
      res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'You do not have access to this organization'
      });
      return;
    }

    const workspaces = await prisma.workSpace.findMany({
      where: { orgId },
      select: { id: true }
    });

    // ORG_WEBHOOKS se résout workspace par workspace : la permission peut
    // être accordée sur l'un et refusée sur l'autre, donc on ne peut pas se
    // contenter du verdict au niveau de l'organisation. Les lookups sont
    // servis par le cache LRU de getPermission.
    const allowedWorkspaceIds: string[] = [];
    for (const workspace of workspaces) {
      const perm = await getPermission(userId, { spaceId: workspace.id });
      if (perm?.permissions['ORG_WEBHOOKS']) allowedWorkspaceIds.push(workspace.id);
    }

    if (allowedWorkspaceIds.length === 0) {
      res.json({ success: true, webhooks: [], total: 0 });
      return;
    }

    const webhooks = await prisma.webhook.findMany({
      where: { workspaceId: { in: allowedWorkspaceIds } },
      orderBy: { createdAt: 'desc' }
    });

    const result = webhooks.map(toListedWebhook);

    res.json({
      success: true,
      webhooks: result,
      total: result.length
    });

  } catch (error: any) {
    console.error('[WebhookController] listOrgWebhooks error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      // Jamais error.message brut : noms de modèles/colonnes Prisma, chemins
      // du système de fichiers, hôtes internes (audit P16).
      message: 'An unexpected error occurred'
    });
  }
}

/**
 * Liste les webhooks d'un workspace
 * Requiert: JWT auth, permissions sur le workspace
 */
export async function listWebhooks(req: any, res: Response): Promise<void> {
  try {
    // Mapper spaceId (URL param) vers workspaceId (utilisé dans le backend)
    const workspaceId = req.params.spaceId;
    const userId = req.user!.sub;
    
    // Vérifier que l'utilisateur a accès au workspace
    const workspace = await prisma.workSpace.findUnique({
      where: { id: workspaceId },
      include: {
        organization: true
      }
    });
    
    if (!workspace) {
      res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Workspace not found'
      });
      return;
    }
    
    // Vérifier les permissions
    const perm = await getPermission(userId, { spaceId: workspaceId });
    if (!perm || !perm.permissions['ORG_WEBHOOKS']) {
      res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'Permission ORG_WEBHOOKS requise'
      });
      return;
    }

    const webhooks = await prisma.webhook.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' }
    });

    const result = webhooks.map(toListedWebhook);

    res.json({
      success: true,
      webhooks: result
    });
    
  } catch (error: any) {
    console.error('[WebhookController] listWebhooks error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      // Jamais error.message brut : noms de modèles/colonnes Prisma, chemins
      // du système de fichiers, hôtes internes (audit P16).
      message: 'An unexpected error occurred'
    });
  }
}

/**
 * Obtient un webhook spécifique
 * Requiert: JWT auth
 */
export async function getWebhook(req: any, res: Response): Promise<void> {
  try {
    const { webhookId } = req.params;
    const userId = req.user!.sub;
    
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId },
      include: { workspace: true }
    });
    
    if (!webhook) {
      res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
      return;
    }
    
    // Vérifier les permissions (seul le créateur ou un porteur d'ORG_WEBHOOKS peuvent voir)
    const isCreator = webhook.creatorId === userId;
    if (!isCreator) {
      const perm = await getPermission(userId, { spaceId: webhook.workspaceId });
      if (!perm || !perm.permissions['ORG_WEBHOOKS']) {
        res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'You do not have permission to view this webhook'
        });
        return;
      }
    }

    res.json({
      success: true,
      webhook: {
        ...webhook,
        secret: '***', // Toujours masqué
        token: isCreator ? webhook.token : undefined,
        // createWebhook/regenerateToken renvoient `url` (jeton compris) ;
        // ici il manquait, donc le frontend affichait "undefined" pour
        // quiconque rouvrait les détails d'un webhook existant.
        url: isCreator ? `${API_URL}/api/webhooks/${webhook.id}/${webhook.token}` : undefined,
        urlPreview: `${API_URL}/api/webhooks/${webhook.id}/${'•'.repeat(24)}`,
        privateKey: undefined, // jamais renvoyée après création
        keyIv: undefined
      }
    });


  } catch (error: any) {
    console.error('[WebhookController] getWebhook error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      // Jamais error.message brut : noms de modèles/colonnes Prisma, chemins
      // du système de fichiers, hôtes internes (audit P16).
      message: 'An unexpected error occurred'
    });
  }
}

/**
 * Met à jour un webhook
 * Requiert: JWT auth, être le créateur
 */
export async function updateWebhook(req: any, res: Response): Promise<void> {
  try {
    const { webhookId } = req.params;
    const userId = req.user!.sub;
    const {
      name,
      description,
      permissions,
      isActive,
      e2eeEnabled,
      requireSignature,
      targetChannelId
    } = req.body;
    // Depuis la sortie Zod : c'est elle qui borne la taille et impose le
    // format data URL. `null` retire la photo, `undefined` la laisse telle
    // quelle.
    const avatarUrl: string | null | undefined = req.validatedWebhookData?.avatarUrl;
    
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId }
    });
    
    if (!webhook) {
      res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
      return;
    }
    
    // Vérifier que l'utilisateur est le créateur
    if (webhook.creatorId !== userId) {
      res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'You can only update your own webhooks'
      });
      return;
    }
    
    // Préparer les données de mise à jour
    const updateData: any = {};
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (avatarUrl !== undefined) updateData.avatarUrl = avatarUrl;
    if (permissions !== undefined) updateData.permissions = permissions;
    if (isActive !== undefined) updateData.isActive = isActive;
    if (e2eeEnabled !== undefined) updateData.e2eeEnabled = e2eeEnabled;

    // La paire ECDH n'était générée qu'à la création : activer le chiffrement
    // après coup produisait un webhook marqué E2EE mais sans clé publique à
    // donner au service externe, donc inutilisable. On la génère ici si elle
    // manque. Une paire déjà présente n'est jamais remplacée : les messages
    // chiffrés en vol avec l'ancienne clé publique doivent rester lisibles.
    if (e2eeEnabled === true && !webhook.publicKey) {
      const keyPair = await generateECDHKeyPair();
      const encrypted = await encryptPrivateKey(keyPair.privateKey);
      updateData.publicKey = keyPair.publicKey;
      updateData.privateKey = encrypted.encrypted;
      updateData.keyIv = encrypted.iv;
    }
    if (requireSignature !== undefined) updateData.requireSignature = requireSignature;
    if (targetChannelId !== undefined) {
      if (targetChannelId !== null) {
        const validThread = await prisma.thread.findFirst({
          where: { id: targetChannelId, workspaceId: webhook.workspaceId },
          select: { id: true },
        });
        if (!validThread) {
          res.status(400).json({
            success: false,
            error: 'Bad Request',
            message: 'targetChannelId does not belong to this workspace'
          });
          return;
        }
      }
      updateData.defaultThreadId = targetChannelId;
    }
    
    // Mettre à jour
    const updatedWebhook = await prisma.webhook.update({
      where: { id: webhookId },
      data: updateData
    });
    
    // Audit log
    await prisma.webhookAuditLog.create({
      data: {
        webhookId: webhook.id,
        action: 'update',
        userId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        oldValues: {
          name: webhook.name,
          description: webhook.description,
          permissions: webhook.permissions,
          isActive: webhook.isActive,
          e2eeEnabled: webhook.e2eeEnabled
        },
        newValues: {
          name: updatedWebhook.name,
          description: updatedWebhook.description,
          permissions: updatedWebhook.permissions,
          isActive: updatedWebhook.isActive,
          e2eeEnabled: updatedWebhook.e2eeEnabled
        },
        success: true
      }
    });
    
    // Même politique de masquage que getWebhook : l'objet Prisma brut
    // contient le secret HMAC, la clé privée E2EE et son IV, qui n'ont
    // aucune raison de ressortir d'une mise à jour (le listing et la lecture
    // les masquent déjà, cf. audit H3). Le jeton et l'URL restent visibles :
    // cette route est déjà réservée au créateur.
    res.json({
      success: true,
      webhook: {
        ...updatedWebhook,
        secret: '***',
        url: `${API_URL}/api/webhooks/${updatedWebhook.id}/${updatedWebhook.token}`,
        urlPreview: `${API_URL}/api/webhooks/${updatedWebhook.id}/${'•'.repeat(24)}`,
        privateKey: undefined,
        keyIv: undefined
      }
    });
    
  } catch (error: any) {
    console.error('[WebhookController] updateWebhook error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      // Jamais error.message brut : noms de modèles/colonnes Prisma, chemins
      // du système de fichiers, hôtes internes (audit P16).
      message: 'An unexpected error occurred'
    });
  }
}

/**
 * Supprime un webhook
 * Requiert: JWT auth, être le créateur
 */
export async function deleteWebhook(req: any, res: Response): Promise<void> {
  try {
    const { webhookId } = req.params;
    const userId = req.user!.sub;
    
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId }
    });
    
    if (!webhook) {
      res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
      return;
    }
    
    // Vérifier que l'utilisateur est le créateur
    if (webhook.creatorId !== userId) {
      res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'You can only delete your own webhooks'
      });
      return;
    }
    
    // Supprimer le webhook (cascade vers messages et auditLogs)
    await prisma.webhook.delete({
      where: { id: webhookId }
    });
    
    // Audit log
    await prisma.webhookAuditLog.create({
      data: {
        webhookId,
        action: 'delete',
        userId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        metadata: {
          name: webhook.name,
          description: webhook.description
        },
        success: true
      }
    });
    
    res.json({
      success: true,
      message: 'Webhook deleted successfully'
    });
    
  } catch (error: any) {
    console.error('[WebhookController] deleteWebhook error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      // Jamais error.message brut : noms de modèles/colonnes Prisma, chemins
      // du système de fichiers, hôtes internes (audit P16).
      message: 'An unexpected error occurred'
    });
  }
}

/**
 * Régénère le token d'un webhook
 * Requiert: JWT auth, être le créateur
 */
export async function regenerateWebhookToken(req: any, res: Response): Promise<void> {
  try {
    const { webhookId } = req.params;
    const userId = req.user!.sub;
    
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId }
    });
    
    if (!webhook) {
      res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
      return;
    }
    
    // Vérifier que l'utilisateur est le créateur
    if (webhook.creatorId !== userId) {
      res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'You can only regenerate tokens for your own webhooks'
      });
      return;
    }
    
    // Générer un nouveau token
    const newToken = generateToken();
    const newSecret = generateSecret();
    
    // Mettre à jour
    const updatedWebhook = await prisma.webhook.update({
      where: { id: webhookId },
      data: {
        token: newToken,
        secret: newSecret
      }
    });
    
    // Audit log
    await prisma.webhookAuditLog.create({
      data: {
        webhookId,
        action: 'regenerate_token',
        userId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        // Ne jamais consigner le token : c'est le facteur d'authentification
        // du webhook, et le journaliser en clair annule l'intérêt même de la
        // régénération — le nouveau token était archivé à l'instant où il
        // remplaçait un token supposé compromis (audit P22). L'horodatage et
        // l'auteur suffisent à tracer l'opération.
        metadata: {
          rotatedAt: new Date().toISOString()
        },
        success: true
      }
    });
    
    res.json({
      success: true,
      webhook: {
        ...updatedWebhook,
        token: newToken,
        secret: newSecret,
        url: `${API_URL}/api/webhooks/${updatedWebhook.id}/${newToken}`
      }
    });
    
  } catch (error: any) {
    console.error('[WebhookController] regenerateWebhookToken error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      // Jamais error.message brut : noms de modèles/colonnes Prisma, chemins
      // du système de fichiers, hôtes internes (audit P16).
      message: 'An unexpected error occurred'
    });
  }
}

/**
 * Obtient les statistiques d'un webhook
 * Requiert: JWT auth, permissions sur le workspace
 */
export async function getWebhookStats(req: any, res: Response): Promise<void> {
  try {
    const { webhookId } = req.params;
    const userId = req.user!.sub;
    
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId },
      include: { workspace: true }
    });
    
    if (!webhook) {
      res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
      return;
    }
    
    // Vérifier les permissions
    const isCreator = webhook.creatorId === userId;
    if (!isCreator) {
      // La simple appartenance à l'organisation ne suffit pas : la télémétrie
      // d'usage d'une intégration relève de la même permission que sa lecture
      // et sa création (audit P11).
      const perm = await getPermission(userId, { spaceId: webhook.workspaceId });
      if (!perm || !perm.permissions['ORG_WEBHOOKS']) {
        res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Permission ORG_WEBHOOKS requise'
        });
        return;
      }
    }
    
    // Compter les messages
    const totalCalls = await prisma.webhookMessage.count({
      where: { webhookId }
    });
    
    const successCount = await prisma.webhookMessage.count({
      where: { webhookId, status: 'processed' }
    });
    
    const errorCount = await prisma.webhookMessage.count({
      where: { webhookId, status: 'failed' }
    });
    
    res.json({
      success: true,
      stats: {
        totalCalls,
        successCount,
        errorCount,
        lastUsedAt: webhook.lastUsedAt,
        lastErrorAt: webhook.lastErrorAt,
        createdAt: webhook.createdAt
      }
    });
    
  } catch (error: any) {
    console.error('[WebhookController] getWebhookStats error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      // Jamais error.message brut : noms de modèles/colonnes Prisma, chemins
      // du système de fichiers, hôtes internes (audit P16).
      message: 'An unexpected error occurred'
    });
  }
}

// ============================================
// Contrôleur de test des webhooks
// ============================================

/**
 * Teste un webhook en simulant une requête vers son URL publique
 * Requiert: JWT auth, permissions sur le workspace
 */
export async function testWebhook(req: any, res: Response): Promise<void> {
  try {
    const { webhookId } = req.params;
    const userId = req.user!.sub;
    
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId },
      include: { workspace: true }
    });
    
    if (!webhook) {
      res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
      return;
    }
    
    // Vérifier les permissions
    const isCreator = webhook.creatorId === userId;
    if (!isCreator) {
      // `testWebhook` ne simule rien : il délègue à receiveWebhook(), qui crée
      // un vrai Message en base et le diffuse — sous une identité d'expéditeur
      // choisie par l'appelant (username / avatar_url), et potentiellement dans
      // un salon privé dont il n'est pas membre. La simple appartenance à
      // l'organisation ne suffit donc pas : il faut la même permission que pour
      // créer ou lire le webhook (audit P11).
      const perm = await getPermission(userId, { spaceId: webhook.workspaceId });
      if (!perm || !perm.permissions['ORG_WEBHOOKS']) {
        res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Permission ORG_WEBHOOKS requise'
        });
        return;
      }
    }
    
    // Pour le test interne, on by-pass la validation HMAC et on appelle directement receiveWebhook
    // On doit juste valider le payload
    // Le test ne sert qu'à valider la configuration : il n'a aucune raison
    // d'accepter une destination différente de celle du webhook.
    delete (req.body as Record<string, unknown>)._synco;
    const payload = webhookPayloadSchema.parse(req.body);
    
    // receiveWebhook va s'occuper d'envoyer la réponse HTTP via `res`
    req.params.webhookId = webhook.id;
    req.params.token = webhook.token;
    req.webhook = webhook;
    req.validatedPayload = payload;
    
    await receiveWebhook(req, res);
    
  } catch (error: any) {
    // Le payload est validé ici et non par un middleware : sans ce cas, une
    // simple faute de frappe dans le formulaire de test remontait en 500
    // « An unexpected error occurred », impossible à corriger côté appelant.
    if (error instanceof ZodError) {
      res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Invalid payload format',
        details: error.issues.map(issue => ({
          path: issue.path.join('.'),
          message: issue.message
        }))
      });
      return;
    }

    console.error('[WebhookController] testWebhook error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      // Jamais error.message brut : noms de modèles/colonnes Prisma, chemins
      // du système de fichiers, hôtes internes (audit P16).
      message: 'An unexpected error occurred'
    });
  }
}

// ============================================
// Contrôleur de réception des messages webhook
// ============================================

/**
 * Reçoit un message via webhook et le traite
 * NE REQUIERT PAS JWT auth (utilise webhookAuth)
 */
export async function receiveWebhook(req: any, res: Response): Promise<void> {
  // Message `pending` créé à l'étape 4 : passé en `failed` par le catch s'il n'arrive pas à `processed`.
  let pendingMessageId: string | undefined;
  try {
    const { webhookId: _webhookId } = req.params;
    const webhook = req.webhook as Webhook;
    const payload = req.validatedPayload as WebhookPayload;
    
    if (!webhook || !payload) {
      res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'Missing webhook or payload'
      });
      return;
    }
    
    let processedPayload = { ...payload };
    
    // 1. Déchiffrement E2EE si nécessaire
    if (payload.encrypted && webhook.e2eeEnabled && webhook.privateKey && webhook.keyIv) {
      try {
        if (!payload.senderPublicKey || !payload.salt || !payload.tag) {
          throw new Error('Missing senderPublicKey/salt/tag for encrypted payload');
        }

        // Notre clé privée ECDH (PEM), déchiffrée depuis son stockage protégé
        // par la clé maître — jamais la clé AES elle-même (cf. H4).
        const ourPrivateKeyPem = await decryptPrivateKey(webhook.privateKey, webhook.keyIv);
        const aesKey = deriveWebhookAESKeyFromECDH(
          ourPrivateKeyPem,
          payload.senderPublicKey,
          payload.salt
        );

        const decryptedContent = await decryptMessage(
          payload.content || '',
          payload.nonce || '',
          payload.tag,
          aesKey.toString('base64')
        );

        processedPayload = {
          ...payload,
          content: decryptedContent,
          encrypted: true
        };
      } catch (cryptoError) {
        console.error('[WebhookController] E2EE decryption failed:', cryptoError);
        
        // Log l'erreur
        await prisma.webhookAuditLog.create({
          data: {
            webhookId: webhook.id,
            action: 'call',
            ipAddress: getClientIp(req),
            userAgent: req.get('User-Agent'),
            success: false,
            errorMessage: 'E2EE decryption failed'
          }
        });
        
        res.status(400).json({
          success: false,
          error: 'Decryption failed',
          message: 'Failed to decrypt E2EE message'
        });
        return;
      }
    }
    
    // 2. Détection du format et mapping
    let finalPayload = processedPayload;
    
    if (req.isGithubWebhook) {
      // La route /github ne doit JAMAIS traiter le corps comme déjà « au
      // format Synco » : `isGithubWebhook` a court-circuité Zod/l'assainis-
      // sement dans webhookValidation, donc un appelant qui pose `_synco`
      // dans son corps (en plus d'un `embeds` arbitraire) sautait aussi le
      // mapping GitHub et publiait des embeds non assainis tels quels
      // (audit QI1 / FX6). Un appel sur /github passe toujours par le mapper.
      finalPayload = mapGitHubToSynco(payload, undefined);
    } else if (isSyncoPayload(payload)) {
      // Déjà au format Synco
    } else if (isDiscordPayload(payload)) {
      finalPayload = mapDiscordToSynco(payload);
    } else if (isGitHubPayload(payload)) {
      finalPayload = mapGitHubToSynco(payload, payload._synco?.mappings);
    }

    // Filet commun à tous les chemins : la route /github arrive ici avec un
    // payload mappé mais jamais assaini (webhookValidation l'a laissé brut),
    // et un payload déjà « Synco » sur la route standard peut aussi porter
    // des embeds — sanitizeWebhookEmbeds est idempotente sur un embed déjà
    // propre, donc sûre à rappeler ici pour tout le monde (audit QI1).
    if (finalPayload.embeds) {
      finalPayload = { ...finalPayload, embeds: sanitizeWebhookEmbeds(finalPayload.embeds) };
    }

    // 2 bis. Application des permissions du webhook
    //
    // `checkWebhookPermission` existait mais n'était montée sur aucune route :
    // le tableau `permissions` n'était donc qu'un ornement, et un webhook
    // n'ayant que `send_messages` postait quand même embeds et pièces jointes.
    // Le contrôle a lieu ICI et pas dans un middleware : il porte sur le
    // payload APRÈS mapping, seul endroit où l'on sait ce qui sera réellement
    // publié (un payload GitHub brut devient des embeds).
    const missingPermissions = missingWebhookPermissions(finalPayload, webhook.permissions);

    if (missingPermissions.length > 0) {
      await prisma.webhookAuditLog.create({
        data: {
          webhookId: webhook.id,
          action: 'call',
          ipAddress: getClientIp(req),
          userAgent: req.get('User-Agent'),
          success: false,
          errorMessage: `Missing permissions: ${missingPermissions.join(', ')}`
        }
      });

      res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: `This webhook is not allowed to: ${missingPermissions.join(', ')}`,
        missingPermissions
      });
      return;
    }

    // 3. Déterminer le thread cible
    // Par défaut, on envoie dans le premier thread du workspace
    // Ou utiliser _synco.targetThreadId si spécifié
    let targetThreadId = payload._synco?.targetThreadId || webhook.defaultThreadId;

    // The target thread must belong to the webhook's workspace. Without this
    // check, an anonymous caller can pick any destination on the platform.
    if (targetThreadId) {
      const allowedThread = await prisma.thread.findFirst({
        where: { id: targetThreadId, workspaceId: webhook.workspaceId },
        select: { id: true },
      });
      if (!allowedThread) {
        await prisma.webhookAuditLog.create({
          data: {
            webhookId: webhook.id,
            action: 'call',
            ipAddress: getClientIp(req),
            userAgent: req.get('User-Agent'),
            success: false,
            errorMessage: 'Target thread outside webhook workspace'
          }
        });
        res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Target thread does not belong to this webhook workspace'
        });
        return;
      }
    }

    if (!targetThreadId) {
      // Trouver le premier thread du workspace
      const workspace = await prisma.workSpace.findUnique({
        where: { id: webhook.workspaceId },
        include: {
          threads: {
            orderBy: { createdAt: 'asc' },
            take: 1
          }
        }
      });
      
      if (workspace?.threads?.[0]) {
        targetThreadId = workspace.threads[0].id;
      }
    }
    
    if (!targetThreadId) {
      res.status(400).json({
        success: false,
        error: 'No thread found',
        message: 'No thread found in workspace to post the message'
      });
      return;
    }
    
    // 4. Stockage du message brut
    const webhookMessage = await prisma.webhookMessage.create({
      data: {
        webhookId: webhook.id,
        rawPayload: payload,
        content: finalPayload.content,
        nonce: payload.nonce,
        isEncrypted: payload.encrypted || false,
        senderName: finalPayload.username,
        // Le payload peut surcharger l'identité message par message (comme
        // Discord) ; sans surcharge, on retombe sur celle du webhook.
        senderAvatar: finalPayload.avatar_url || webhook.avatarUrl,
        senderIp: getClientIp(req),
        userAgent: req.get('User-Agent'),
        status: 'pending'
      }
    });
    pendingMessageId = webhookMessage.id;
    
    // 5. Envoi du message dans le thread
    // Pas de senderId : cette route est publique (pas de JWT), un message
    // webhook n'a pas d'expéditeur humain. webhookCreatorId ne sert qu'à la
    // gestion (qui peut supprimer), jamais à l'affichage de l'expéditeur.
    const message = await prisma.message.create({
      data: {
        threadId: targetThreadId,
        content: finalPayload.content || '',
        nonce: payload.nonce || crypto.randomBytes(16).toString('base64'),
        isWebhook: true,
        webhookId: webhook.id,
        webhookCreatorId: webhook.creatorId,
        webhookName: finalPayload.username || webhook.name,
        webhookAvatar: finalPayload.avatar_url || webhook.avatarUrl,
        embeds: finalPayload.embeds || []
      }
    });
    
    // 6. Mise à jour du status du message webhook
    await prisma.webhookMessage.update({
      where: { id: webhookMessage.id },
      data: {
        status: 'processed',
        processedAt: new Date(),
        // PC50 : l'IP et le user-agent ne servent qu'à l'anti-abus pendant le traitement ; effacés dès qu'il est fini.
        ...PROCESSED_WEBHOOK_CLEARED
      }
    });
    
    // 7. Audit log
    await prisma.webhookAuditLog.create({
      data: {
        webhookId: webhook.id,
        action: 'call',
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        metadata: {
          messageId: message.id,
          threadId: targetThreadId,
          hasEmbeds: !!finalPayload.embeds?.length,
          hasAttachments: !!finalPayload.attachments?.length,
          isEncrypted: payload.encrypted
        },
        success: true
      }
    });
    
    // 8. (pas de second log : la ligne créée à l'étape 4 est déjà passée à `processed`)
    
    // 9. Envoyer le message via WebSocket aux clients connectés au thread
    // Le message porte déjà isWebhook/webhookName/webhookAvatar : pas besoin
    // (et surtout pas question) de lui fabriquer un `sender` humain.
    io.to(`thread:${targetThreadId}`).emit('new-message', message);

    // Salon privé : ses seuls membres ; jamais le contenu en clair (audit QW8).
    await emitNewMessageNotif(targetThreadId, message);

    // 10. Notifications persistées + push (Home, FCM/APNS) pour les membres du
    // salon — jusqu'ici un message webhook ne faisait que les deux emits
    // socket ci-dessus (état éphémère pour un client déjà ouvert sur ce
    // salon), jamais createAndSendNotification : rien n'atterrissait dans
    // Home ni sur les appareils mobiles, contrairement à un message envoyé
    // par un humain (cf. thread.ts::sendMessage). Fire-and-forget pour ne
    // pas retarder la réponse HTTP au webhook.
    (async () => {
      try {
        const targetThread = await prisma.thread.findUnique({
          where: { id: targetThreadId },
          select: { membersId: true, name: true }
        });
        if (!targetThread || targetThread.membersId.length === 0) return;

        const workspace = await prisma.workSpace.findUnique({
          where: { id: webhook.workspaceId },
          select: { orgId: true }
        });
        const orgId = workspace?.orgId;
        if (!orgId) return;

        const senderName = finalPayload.username || webhook.name;

        const recipients = await filterUnmutedRecipients(targetThread.membersId, {
          threadId: targetThreadId,
          spaceId: webhook.workspaceId
        });

        await Promise.all(recipients.map(async (memberId) => {
          try {
            const notification = await createAndSendNotification({
              userId: memberId,
              senderId: webhook.creatorId,
              type: 'MESSAGE',
              title: `Nouveau message dans ${targetThread.name}`,
              body: `${senderName} a envoyé un message`,
              data: {
                threadId: targetThreadId,
                spaceId: webhook.workspaceId,
                orgId,
                route: `/${orgId}/${webhook.workspaceId}/${targetThreadId}?type=text&select=${message.id}`
              },
              metadata: {
                senderName,
                senderAvatar: finalPayload.avatar_url || webhook.avatarUrl,
                spaceName: targetThread.name
              }
            });
            if (notification) {
              io.to(`user:${memberId}`).emit('notification:push', notification);
            }
          } catch (err) {
            console.error('[WebhookController] Error sending notification to member', memberId, err);
          }
        }));
      } catch (err) {
        console.error('[WebhookController] Error creating webhook notifications:', err);
      }
    })();

    res.status(200).json({
      success: true,
      messageId: message.id,
      threadId: targetThreadId,
      receivedAt: new Date().toISOString()
    });
    
  } catch (error: any) {
    console.error('[WebhookController] receiveWebhook error:', error);

    // Un message resté `pending` ne serait jamais purgé : on le passe en `failed` (code machine, pas de message brut).
    if (pendingMessageId) {
      await prisma.webhookMessage.update({
        where: { id: pendingMessageId },
        data: { status: 'failed', errorMessage: 'processing_failed' }
      }).catch((updateError: unknown) => console.error('[WebhookController] pending -> failed non écrit', updateError instanceof Error ? updateError.name : 'error'));
    }
    
    // Log de l'erreur
    const webhookId = req.params.webhookId;
    if (webhookId) {
      await prisma.webhookAuditLog.create({
        data: {
          webhookId,
          action: 'call',
          ipAddress: getClientIp(req),
          userAgent: req.get('User-Agent'),
          success: false,
          errorMessage: error.message
        }
      });
    }
    
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to process webhook request'
    });
  }
}

// ============================================
// Utilitaires
// ============================================

// Utilitaire pour obtenir l'IP comme string
function getClientIp(req: any): string {
  const ip = req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress || '';
  return Array.isArray(ip) ? ip[0] : ip;
}
