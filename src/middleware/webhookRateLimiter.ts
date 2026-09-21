import rateLimit from 'express-rate-limit';
import type { Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';

// ============================================
// Configuration du Rate Limiting
// ============================================

// Configuration par défaut
const DEFAULT_RATE_LIMIT_PER_MINUTE = parseInt(process.env.WEBHOOK_RATE_LIMIT_PER_MINUTE || '100');
const DEFAULT_IP_RATE_LIMIT_PER_MINUTE = parseInt(process.env.WEBHOOK_IP_RATE_LIMIT_PER_MINUTE || '1000');

// Utilitaire pour obtenir l'IP comme string
function getClientIp(req: Request): string {
  const ip = req.ip || req.connection.remoteAddress || req.socket.remoteAddress || '';
  return Array.isArray(ip) ? ip[0] : (ip || '');
}

// ============================================
// Rate Limiting par Webhook
// ============================================

/**
 * Rate limiter par webhook (100 requêtes/minute par défaut)
 * Utilise l'ID du webhook comme clé
 */
export const webhookLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: DEFAULT_RATE_LIMIT_PER_MINUTE,
  // @ts-ignore - keyGenerator peut retourner string
  keyGenerator: (req) => {
    return req.params.webhookId || getClientIp(req) || 'unknown';
  },
  handler: (req: Request, res: Response) => {
    const webhookId = req.params.webhookId;
    const retryAfter = Math.ceil((req as any).rateLimit?.resetTime / 1000) || 60;
    
    // Mettre à jour le statut rate-limited en base
    if (webhookId) {
      prisma.webhook.update({
        // @ts-ignore - webhookId peut être string | string[]
        where: { id: webhookId },
        data: {
          isRateLimited: true,
          rateLimitReset: new Date(Date.now() + 60000),
          errorCount: { increment: 1 }
        }
      }).catch(() => {});
      
      // Logger dans l'audit
      prisma.webhookAuditLog.create({
        data: {
          // @ts-ignore - webhookId peut être string | string[]
          webhookId,
          action: 'call',
          // @ts-ignore - req.ip peut être string | string[]
          ipAddress: req.ip,
          userAgent: req.get('User-Agent'),
          success: false,
          errorMessage: 'Rate limit exceeded',
          metadata: {
            limit: DEFAULT_RATE_LIMIT_PER_MINUTE,
            window: 60000
          }
        }
      }).catch(() => {});
    }
    
    res.status(429).json({
      success: false,
      error: 'Rate limited',
      message: 'Too many requests for this webhook. Try again later.',
      retryAfter
    });
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // Ne pas limiter si déjà authentifié via webhookAuth
    // (le middleware webhookAuth sera appelé avant)
    return !req.params.webhookId;
  }
});

// ============================================
// Rate Limiting par IP
// ============================================

/**
 * Rate limiter par IP (1000 requêtes/minute par défaut)
 * S'applique à toutes les requêtes webhook
 */
export const webhookIPLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: DEFAULT_IP_RATE_LIMIT_PER_MINUTE,
  keyGenerator: (req) => {
    // @ts-ignore - keyGenerator peut retourner string
    return getClientIp(req) || 'unknown';
  },
  handler: (_req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Rate limited',
      message: 'Too many requests from this IP address.',
      retryAfter: 60
    });
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // Skip si webhook authentifié (déjà limité par webhookLimiter)
    return (req as any).webhookAuthenticated === true;
  }
});

// ============================================
// Rate Limiting global (optionnel)
// ============================================

/**
 * Rate limiter global pour toutes les requêtes webhook
 * Utile pour protéger contre les attaques massives
 */
export const globalWebhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: DEFAULT_IP_RATE_LIMIT_PER_MINUTE * 10, // 10x la limite IP
  keyGenerator: () => 'global_webhooks',
  handler: (_req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Rate limited',
      message: 'Too many requests to the webhook service.',
      retryAfter: 60
    });
  },
  standardHeaders: true,
  legacyHeaders: false
});

// ============================================
// Middleware de rate limiting personnalisé
// ============================================

/**
 * Applique le rate limiting basé sur la configuration du webhook
 * Peut être utilisé pour des limites personnalisées
 */
export function createCustomWebhookLimiter(maxRequests: number, windowMs: number = 60 * 1000) {
  return rateLimit({
    windowMs,
    max: maxRequests,
    // Clé composite IP + webhookId. `webhookId` seul est un segment d'URL
    // librement choisi par l'appelant : chaque identifiant inventé ouvrait son
    // propre compteur, ce qui annulait la limite — et c'est précisément pour
    // cette raison que le correctif M7 (unknownWebhookLimiter) était inopérant
    // sur des identifiants aléatoires (audit P13).
    // @ts-ignore - keyGenerator peut retourner string
  keyGenerator: (req) => `${getClientIp(req) || 'unknown'}:${req.params.webhookId || '-'}`,
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        success: false,
        error: 'Rate limited',
        message: `Too many requests. Limit: ${maxRequests} per ${windowMs / 1000} seconds.`,
        retryAfter: Math.ceil(windowMs / 1000)
      });
    },
    standardHeaders: true,
    legacyHeaders: false
  });
}

// ============================================
// Utilitaires
// ============================================

/**
 * Reset le statut rate-limited d'un webhook
 */
export async function resetWebhookRateLimit(webhookId: string): Promise<void> {
  await prisma.webhook.update({
    where: { id: webhookId },
    data: {
      isRateLimited: false,
      rateLimitReset: null
    }
  }).catch(() => {});
}

/**
 * Vérifie si un webhook est rate-limited
 */
export async function isWebhookRateLimited(webhookId: string): Promise<boolean> {
  const webhook = await prisma.webhook.findUnique({
    where: { id: webhookId }
  });
  
  if (!webhook) return false;
  
  if (!webhook.isRateLimited) return false;
  
  // Vérifier si la période de rate limit est expirée
  if (webhook.rateLimitReset && new Date() > webhook.rateLimitReset) {
    // Reset automatique
    await resetWebhookRateLimit(webhookId);
    return false;
  }
  
  return true;
}

/**
 * Plafond absolu par IP sur les requêtes webhook non authentifiées,
 * indépendant du `webhookId` fourni : c'est lui qui borne réellement la
 * croissance de `WebhookAuditLog`, puisqu'un attaquant contrôle librement le
 * segment d'URL (audit P13).
 *
 * Se désactive dès qu'un webhook est authentifié — le quota par webhook
 * légitime prend alors le relais.
 */
export const unknownWebhookIpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.WEBHOOK_UNKNOWN_IP_RATE_LIMIT_PER_MINUTE || '100'),
  keyGenerator: (req: Request) => getClientIp(req) || 'unknown',
  handler: (_req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Rate limited',
      message: 'Too many unauthenticated webhook requests from this IP address.',
      retryAfter: 60
    });
  },
  skip: (req: Request) => (req as any).webhookAuthenticated === true,
  standardHeaders: true,
  legacyHeaders: false,
});
