import type { Request, Response, NextFunction } from 'express';
import { prisma } from '@/lib/prisma.js';
import { webhookSenderMeta } from '../privacy/earlyDeletion.js';

// Utilitaire pour obtenir l'IP comme string
function getClientIp(req: Request): string {
  const ip = req.ip || req.connection.remoteAddress || req.socket.remoteAddress || '';
  return Array.isArray(ip) ? ip[0] : (ip || '');
}

// ============================================
// Middleware de logging pour les webhooks
// ============================================

/**
 * Log toutes les requêtes webhook (pour audit)
 * Enregistre dans webhook_audit_logs
 */
export async function webhookLogger(req: Request, res: Response, next: NextFunction) {
  const startTime = Date.now();
  
  // Stocker la réponse pour le logging
  const originalSend = res.send;
  const originalJson = res.json;
  const originalStatus = res.status;
  
  let responseStatusCode = 200;
  let responseBody: any = null;
  
  // Intercepter res.status
  // @ts-ignore - this type issue
  res.status = function(code: number) {
    responseStatusCode = code;
    return originalStatus.call(this, code);
  };
  
  // Intercepter res.json
  // @ts-ignore - this type issue
  res.json = function(data: any) {
    responseBody = data;
    originalJson.call(this, data);
  };
  
  // Intercepter res.send
  // @ts-ignore - this type issue
  res.send = function(data: any) {
    if (typeof data === 'object') {
      responseBody = data;
    }
    originalSend.call(this, data);
  };
  
  // Attendre la fin de la requête
  res.on('finish', async () => {
    try {
      const duration = Date.now() - startTime;
      const webhookId = req.params.webhookId;
      const isWebhookEndpoint = req.path.includes('/api/webhooks/');
      const isManagementEndpoint = req.path.includes('/api/workspaces/') && req.path.includes('/webhooks');
      
      // Ne logger que les requêtes webhook
      if (!isWebhookEndpoint && !isManagementEndpoint) {
        return;
      }
      
      // Extraire les informations
      const action = getActionFromRequest(req);
      const userId = req.user?.sub;
      const success = responseStatusCode >= 200 && responseStatusCode < 300;
      
      // Préparer les métadonnées
      const metadata: any = {
        method: req.method,
        path: req.path,
        statusCode: responseStatusCode,
        durationMs: duration
        // Ni IP ni user-agent ici : ils sont déjà dans les colonnes `ipAddress` / `userAgent` (90 j, PC68),
        // ne pas les répéter en clair dans le JSON.
      };
      
      // Ajouter des infos spécifiques selon le type de requête
      if (isManagementEndpoint) {
        metadata.workspaceId = req.params.workspaceId;
        if (req.method === 'POST') {
          metadata.webhookId = responseBody?.webhook?.id;
        }
      }
      
      if (isWebhookEndpoint) {
        metadata.webhookId = webhookId;
        metadata.hasSignature = !!req.get('X-Synco-Signature');
        metadata.hasTimestamp = !!req.get('X-Synco-Timestamp');
      }
      
      // Créer le log d'audit
      await prisma.webhookAuditLog.create({
        data: {
          // @ts-ignore - webhookId peut être string | string[]
          webhookId: webhookId || '',
          action,
          ipAddress: getClientIp(req),
          userAgent: req.get('User-Agent'),
          userId: userId || undefined,
          metadata,
          success,
          errorMessage: !success ? getErrorMessage(responseBody) : undefined
        }
      });
      
      // Log en console pour le débogage
      console.log(`[WebhookLogger] ${req.method} ${req.path} -> ${responseStatusCode} (${duration}ms)`);
      
    } catch (error) {
      console.error('[WebhookLogger] Erreur lors du logging:', error);
    }
  });
  
  next();
}

/**
 * Middleware simplifié pour logger uniquement les erreurs
 */
export async function webhookErrorLogger(err: Error, req: Request, _res: Response, next: NextFunction) {
  try {
    const webhookId = req.params.webhookId;
    const isWebhookRequest = req.path.includes('/api/webhooks/') || 
      (req.path.includes('/webhooks') && req.method === 'POST');
    
    if (!isWebhookRequest) {
      return next(err);
    }
    
    // Créer le log d'erreur
    await prisma.webhookAuditLog.create({
      data: {
        // @ts-ignore - webhookId peut être string | string[]
        webhookId: webhookId || '',
        action: 'call',
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        userId: req.user?.sub || undefined,
        success: false,
        errorMessage: err.message,
        metadata: {
          method: req.method,
          path: req.path,
          stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
        }
      }
    });
    
    console.error('[WebhookErrorLogger]', err);
    
    // Passer au middleware d'erreur suivant
    next(err);
    
  } catch (logError) {
    console.error('[WebhookErrorLogger] Erreur lors du logging:', logError);
    next(err);
  }
}

/**
 * Log manuellement une requête webhook
 */
export async function logWebhookRequest(
  req: Request,
  webhookId: string,
  action: string,
  options: {
    success?: boolean;
    errorMessage?: string;
    metadata?: any;
    userId?: string;
  } = {}
): Promise<void> {
  try {
    await prisma.webhookAuditLog.create({
      data: {
        webhookId,
        action,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        userId: options.userId || req.user?.sub || undefined,
        success: options.success !== undefined ? options.success : true,
        errorMessage: options.errorMessage,
        metadata: options.metadata
      }
    });
  } catch (error) {
    console.error('[logWebhookRequest] Erreur:', error);
  }
}

// ============================================
// Utilitaires
// ============================================

/**
 * Détermine l'action à partir de la requête
 */
function getActionFromRequest(req: Request): string {
  const method = req.method;
  const path = req.path;
  
  if (path.includes('/webhooks/') && method === 'POST') {
    return 'call';
  }
  
  if (path.includes('/workspaces/') && path.includes('/webhooks')) {
    switch (method) {
      case 'GET':
        if (path.endsWith('/stats')) return 'view_stats';
        if (path.match(/(?:\/|^)[a-f0-9-]+$/)) return 'get';
        return 'list';
      case 'POST':
        return 'create';
      case 'PUT':
      case 'PATCH':
        return 'update';
      case 'DELETE':
        return 'delete';
    }
  }
  
  if (path.includes('/regenerate')) {
    return 'regenerate_token';
  }
  
  return 'unknown';
}

/**
 * Extrait un message d'erreur à partir de la réponse
 */
function getErrorMessage(responseBody: any): string | undefined {
  if (!responseBody) return undefined;
  
  if (typeof responseBody === 'string') {
    return responseBody;
  }
  
  if (responseBody.error) {
    return responseBody.error;
  }
  
  if (responseBody.message) {
    return responseBody.message;
  }
  
  return undefined;
}

// ============================================
// Middleware pour la journalisation des messages reçus
// ============================================

/**
 * Log les messages reçus par webhook (pour historique)
 */
export async function logWebhookMessage(
  webhookId: string,
  payload: any,
  status: 'pending' | 'processed' | 'failed',
  options: {
    errorMessage?: string;
    messageId?: string;
    threadId?: string;
    senderIp?: string;
    userAgent?: string;
  } = {}
): Promise<void> {
  try {
    await prisma.webhookMessage.create({
      data: {
        webhookId,
        rawPayload: payload,
        content: typeof payload === 'object' ? payload.content : undefined,
        nonce: payload.nonce,
        isEncrypted: payload.encrypted === true,
        senderName: payload.username,
        senderAvatar: payload.avatar_url,
        // PC50 : un message déjà traité n'a plus besoin de l'IP ni du user-agent (effacés dès le traitement).
        ...webhookSenderMeta(status, options),
        status,
        errorMessage: options.errorMessage
      }
    });
  } catch (error) {
    console.error('[logWebhookMessage] Erreur:', error);
  }
}
