import type { Request, Response, NextFunction } from 'express';
import { prisma } from '@/lib/prisma.js';
import { verifySignature, parseSignature, validateTimestamp } from '@/utils/webhookSecurity.js';
import type { Webhook } from '@/types/webhooks.js';
import { safeEquals as safeTokenEquals } from '@/utils/safeCompare.js';

// Utilitaire pour obtenir l'IP comme string
function getClientIp(req: Request): string {
  const ip = req.ip || req.connection.remoteAddress || req.socket.remoteAddress || '';
  return Array.isArray(ip) ? ip[0] : (ip || '');
}

// ============================================
// Middleware d'authentification des webhooks
// ============================================

/**
 * Middleware d'authentification pour les webhooks
 * Vérifie:
 * 1. Le token dans l'URL
 * 2. La signature HMAC (si présente)
 * 3. Le timestamp anti-replay (si présent)
 * 4. Le statut actif du webhook
 */
export async function webhookAuth(req: Request, res: Response, next: NextFunction): Promise<Response | void> {
  try {
    const { webhookId, token } = req.params;
    // req.params can technically be string | string[] depending on route
    // config — decide explicitly instead of masking with @ts-ignore.
    const webhookIdStr = Array.isArray(webhookId) ? webhookId[0] : webhookId;
    const tokenStr = Array.isArray(token) ? token[0] : token;

    if (!webhookIdStr || !tokenStr) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'webhookId and token are required in the URL'
      });
    }

    // 1. Vérification du token URL
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookIdStr }
    });
    
    if (!webhook) {
      // Pas d'écriture en base ici : un identifiant inexistant n'a pas d'audit
      // à porter (la ligne était créée avec `webhookId: ''`), et cette écriture
      // était le levier de croissance non bornée de WebhookAuditLog depuis un
      // segment d'URL contrôlé par l'appelant (audit P13, correctif M7).
      console.warn(`[WebhookAuth] Unknown webhookId from ${getClientIp(req)} on ${req.originalUrl}`);
      return res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
    }
    
    if (!webhook.isActive) {
      await logWebhookRequest(req, webhook, 'failed', 'Webhook is disabled');
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'Webhook is disabled'
      });
    }
    
    if (!safeTokenEquals(webhook.token, tokenStr)) {
      await logWebhookRequest(req, webhook, 'failed', 'Invalid token');
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Invalid token'
      });
    }
    
    // 2. Vérification de la signature HMAC
    const signatureHeader = req.get('X-Synco-Signature');
    const timestampHeader = req.get('X-Synco-Timestamp');

    // Sans ce contrôle, la signature n'est vérifiée que si l'appelant veut
    // bien l'envoyer : quiconque possède le token d'URL — qui transite en
    // clair et finit dans les journaux de proxy — l'omet simplement et
    // contourne HMAC ET anti-rejeu (audit P17).
    if (webhook.requireSignature && !(signatureHeader && timestampHeader)) {
      await logWebhookRequest(req, webhook, 'failed', 'Signature required');
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'X-Synco-Signature and X-Synco-Timestamp headers are required for this webhook'
      });
    }
    
    if (signatureHeader && timestampHeader) {
      const parsed = parseSignature(signatureHeader);
      
      if (!parsed) {
        await logWebhookRequest(req, webhook, 'failed', 'Invalid signature format');
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message: 'Invalid signature format'
        });
      }
      
      const isValid = verifySignature(
        parsed.signature,
        parsed.timestamp,
        (req as any).rawBody || JSON.stringify(req.body),
        webhook.secret
      );
      
      if (!isValid) {
        await logWebhookRequest(req, webhook, 'failed', 'Invalid signature');
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message: 'Invalid signature'
        });
      }
      
      // 3. Vérification anti-replay
      if (!validateTimestamp(parsed.timestamp)) {
        await logWebhookRequest(req, webhook, 'failed', 'Timestamp too old');
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message: 'Timestamp too old'
        });
      }
    }
    
    // 4. Vérification du timestamp si header présent
    if (timestampHeader && !signatureHeader) {
      if (!validateTimestamp(timestampHeader)) {
        await logWebhookRequest(req, webhook, 'failed', 'Timestamp too old');
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message: 'Timestamp too old'
        });
      }
    }
    
    // 5. Attacher le webhook à la requête
    (req as any).webhook = webhook;
    (req as any).webhookAuthenticated = true;
    
    // 6. Incrémenter le compteur d'utilisation
    await prisma.webhook.update({
      where: { id: webhook.id },
      data: {
        usageCount: { increment: 1 },
        lastUsedAt: new Date(),
        isRateLimited: false,
        rateLimitReset: null
      }
    });
    
    await logWebhookRequest(req, webhook, 'authenticated');
    next();
    
  } catch (error: any) {
    await logWebhookRequest(req, (req as any).webhook || null, 'error', error.message);
    console.error('[WebhookAuth] Erreur:', error);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'An error occurred during authentication'
    });
  }
}

/**
 * Log une requête webhook
 */
async function logWebhookRequest(
  req: Request,
  webhook: any,
  status: 'authenticated' | 'failed' | 'error',
  message?: string
) {
  try {
    await prisma.webhookAuditLog.create({
      data: {
        webhookId: webhook.id,
        action: 'call',
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        metadata: {
          status,
          message,
          endpoint: req.originalUrl,
          hasSignature: !!req.get('X-Synco-Signature'),
          hasTimestamp: !!req.get('X-Synco-Timestamp')
        },
        success: status === 'authenticated'
      }
    });
  } catch {
    // Ne pas échouer si le log échoue
  }
}

// ============================================
// Middleware de vérification des permissions
// ============================================

/**
 * Vérifie que le webhook a une permission spécifique
 */
export function checkWebhookPermission(permission: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const webhook = (req as any).webhook as Webhook | undefined;
    
    if (!webhook) {
      res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'Webhook not authenticated'
      });
      return;
    }
    
    const hasPermission = webhook.permissions.includes(permission as any);
    if (!hasPermission) {
      res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: `Webhook does not have permission: ${permission}`
      });
      return;
    }
    
    next();
  };
}

// ============================================
// Middleware de vérification de l'état du webhook
// ============================================

/**
 * Vérifie que le webhook n'est pas rate-limited
 */
export async function checkRateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
  const { webhookId } = req.params;
  const webhookIdStr = Array.isArray(webhookId) ? webhookId[0] : webhookId;

  if (!webhookIdStr) {
    next();
    return;
  }

  try {
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookIdStr }
    });
    
    if (webhook && webhook.isRateLimited) {
      const retryAfter = webhook.rateLimitReset 
        ? Math.ceil((webhook.rateLimitReset.getTime() - Date.now()) / 1000)
        : 60;
      
      res.status(429).json({
        success: false,
        error: 'Rate limited',
        message: 'Webhook is rate limited',
        retryAfter: Math.max(retryAfter, 0)
      });
      return;
    }
    
    next();
  } catch {
    next();
  }
}
