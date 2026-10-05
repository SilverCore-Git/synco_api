import { z } from 'zod';
import type { Request, Response, NextFunction } from 'express';
import type { WebhookPayload } from '@/types/webhooks.js';

// ============================================
// Schémas de validation Zod
// ============================================

// Schema pour un champ d'embed
const embedFieldSchema = z.object({
  name: z.string().max(256).min(1),
  value: z.string().max(1024).min(1),
  inline: z.boolean().optional().default(false)
});

// Schema pour author/footer d'embed
const embedAuthorSchema = z.object({
  name: z.string().max(256).optional(),
  icon_url: z.string().url().optional()
});

const embedFooterSchema = z.object({
  text: z.string().max(2048).optional(),
  icon_url: z.string().url().optional()
});

// Schema pour un embed
const embedSchema = z.object({
  title: z.string().max(256).optional(),
  description: z.string().max(4096).optional(),
  url: z.string().url().optional(),
  color: z.string().regex(/^#([0-9A-Fa-f]{6})$/).optional(),
  author: embedAuthorSchema.optional(),
  footer: embedFooterSchema.optional(),
  fields: z.array(embedFieldSchema).max(25).optional(),
  timestamp: z.string().datetime().optional(),
  image: z.object({
    url: z.string().url().optional()
  }).optional(),
  thumbnail: z.object({
    url: z.string().url().optional()
  }).optional()
});

// Schema pour un attachment
const attachmentSchema = z.object({
  url: z.string().url(),
  filename: z.string().max(256).optional(),
  size: z.number().int().positive().optional()
});

/**
 * Rend un champ optionnel tolérant au `null`.
 *
 * Sérialiser un champ absent en `null` est le comportement par défaut de
 * beaucoup de clients (et de notre propre formulaire de test quand le
 * webhook n'a pas de photo) : le rejeter en erreur de validation n'apporte
 * rien, on le ramène à `undefined`.
 */
function optionalNullable<T extends z.ZodTypeAny>(schema: T) {
  return schema.nullish().transform(value => value ?? undefined);
}

// Schema principal pour le payload webhook
export const webhookPayloadSchema = z.object({
  content: optionalNullable(z.string().max(4096)),
  embeds: optionalNullable(z.array(embedSchema).max(10)),
  mentions: optionalNullable(z.array(z.string().max(100)).max(50)),
  attachments: optionalNullable(z.array(attachmentSchema).max(10)),
  username: optionalNullable(z.string().max(100)),
  avatar_url: optionalNullable(z.string().url()),
  encrypted: z.boolean().nullish().transform(value => value ?? false),
  nonce: optionalNullable(z.string().max(64)),
  tag: optionalNullable(z.string().max(64)),
  // ECDH P-256 (SPKI/PEM) ephemeral public key + HKDF salt used to derive the
  // AES key for this message — required for `encrypted: true` payloads since
  // the webhook's own key pair is now a real asymmetric ECDH pair (see H4).
  senderPublicKey: optionalNullable(z.string().max(512)),
  salt: optionalNullable(z.string().max(64)),
  ephemeral: z.boolean().nullish().transform(value => value ?? false),
  _synco: z.object({
    encrypted: z.boolean().optional(),
    targetThreadId: z.string().optional(),
    mappings: z.record(z.string(), z.string()).optional()
  }).optional()
});

// Schema pour la création d'un webhook
// Une photo de profil est une data URL (image/jpeg 256×256 produite côté
// client, ~30 Ko en base64). La borne haute laisse de la marge sans ouvrir
// la porte à un payload arbitrairement gros dans une colonne chiffrée.
const webhookAvatarSchema = z.string()
  .max(200_000)
  .regex(/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/, 'avatarUrl must be an image data URL');

export const createWebhookSchema = z.object({
  name: z.string().min(1).max(256),
  description: z.string().max(1024).optional(),
  avatarUrl: webhookAvatarSchema.optional(),
  targetChannelId: z.string().optional(),
  permissions: z.array(z.enum(['send_messages', 'send_embeds', 'send_attachments', 'manage_webhook', 'view_stats']))
    .default(['send_messages']),
  e2eeEnabled: z.boolean().optional().default(false),
  // Vrai par défaut pour les nouveaux webhooks : sans signature obligatoire, le
  // token d'URL — qui transite en clair et finit dans les journaux de proxy —
  // est le seul facteur d'authentification effectif (audit P17).
  requireSignature: z.boolean().optional().default(true)
});

// Schema pour la mise à jour d'un webhook
export const updateWebhookSchema = z.object({
  name: z.string().min(1).max(256).optional(),
  description: z.string().max(1024).optional(),
  // `null` retire explicitement la photo, `undefined` la laisse inchangée.
  avatarUrl: webhookAvatarSchema.nullable().optional(),
  targetChannelId: z.string().optional(),
  permissions: z.array(z.enum(['send_messages', 'send_embeds', 'send_attachments', 'manage_webhook', 'view_stats']))
    .optional(),
  isActive: z.boolean().optional(),
  e2eeEnabled: z.boolean().optional(),
  requireSignature: z.boolean().optional()
});

// Schema pour les paramètres de requête (workspaceId, webhookId, etc.)
export const webhookParamsSchema = z.object({
  workspaceId: z.string().min(1),
  webhookId: z.string().min(1).optional(),
  token: z.string().min(1).optional()
});

// ============================================
// Middleware de validation
// ============================================

/**
 * Middleware de validation du payload webhook
 * Valide le body de la requête selon le schema webhookPayloadSchema
 */
// @ts-ignore - All code paths return value
export function webhookValidation(req: Request, res: Response, next: NextFunction) {
  try {
    // Parser le body en raw pour la signature HMAC (déjà fait par extractRawBody)
    const rawBody = (req as any).rawBody || JSON.stringify(req.body);
    
    // Vérifier que le body n'est pas trop grand (max 1MB)
    const MAX_PAYLOAD_SIZE = 1024 * 1024; // 1MB
    if (rawBody.length > MAX_PAYLOAD_SIZE) {
      return res.status(413).json({
        success: false,
        error: 'Payload too large',
        message: `Maximum payload size is ${MAX_PAYLOAD_SIZE / 1024 / 1024}MB`
      });
    }

    // Bypass Zod validation pour GitHub qui a un format très différent et géré côté mapper
    if ((req as any).isGithubWebhook) {
      // Le corps brut part tel quel vers le mapper GitHub (receiveWebhook) ;
      // la sanitisation des embeds a lieu une fois pour toutes sur le
      // résultat du mapping, via sanitizeWebhookEmbeds ci-dessous — jamais
      // ici, où le format n'est pas encore celui d'un WebhookPayload
      // (audit QI1 : cette route court-circuitait Zod ET l'assainissement).
      (req as any).validatedPayload = req.body;
      return next();
    }

    // Valider avec Zod
    const payload = webhookPayloadSchema.parse(req.body);

    // Sanitization des champs utilisateur
    const sanitizedPayload: WebhookPayload = { ...payload };

    if (sanitizedPayload.username) {
      sanitizedPayload.username = sanitize(sanitizedPayload.username);
    }
    if (sanitizedPayload.content) {
      sanitizedPayload.content = sanitize(sanitizedPayload.content);
    }
    if (sanitizedPayload.embeds) {
      sanitizedPayload.embeds = sanitizeWebhookEmbeds(sanitizedPayload.embeds);
    }

    (req as any).validatedPayload = sanitizedPayload;
    next();
    
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Invalid payload format',
        details: error.issues.map(issue => ({
          path: issue.path.join('.'),
          message: issue.message
        }))
      });
    }
    
    // Erreur inattendue
    console.error('[WebhookValidation] Erreur:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'An error occurred during validation'
    });
  }
}

/**
 * Middleware de validation pour la création de webhook
 */
export function validateCreateWebhook(req: Request, res: Response, next: NextFunction): void {
  try {
    const data = createWebhookSchema.parse(req.body);
    (req as any).validatedWebhookData = data;
    next();
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Invalid webhook data',
        details: error.issues
      });
      return;
    }
    next(error);
  }
}

/**
 * Middleware de validation pour la mise à jour de webhook
 */
export function validateUpdateWebhook(req: Request, res: Response, next: NextFunction): void {
  try {
    const data = updateWebhookSchema.parse(req.body);
    (req as any).validatedWebhookData = data;
    next();
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Invalid webhook data',
        details: error.issues
      });
      return;
    }
    next(error);
  }
}

// ============================================
// Utilitaires de sanitization
// ============================================

/**
 * Sanitize du texte: retire les balises HTML et limite la longueur
 */
function sanitize(input: string): string {
  // Zod garantit des chaînes sur le chemin standard ; le mapper GitHub n'en
  // construit que (cf. formatGitHubEmbed), mais cette fonction est le seul
  // filet pour tout futur appelant qui passerait une valeur non assainie en
  // amont — un nombre/objet ferait planter .replace() sans ce garde.
  if (typeof input !== 'string' || !input) return input;

  return input
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<[^>]*>/g, '')
    .trim()
    .substring(0, 4096);
}

/**
 * Sanitize une URL: vérifie qu'elle est valide
 */
export function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    // Vérifier que c'est http:// ou https://
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return '';
    }
    return url;
  } catch {
    return '';
  }
}

/**
 * Assainit une liste d'embeds (texte + URLs) — utilisée par le chemin
 * standard (ci-dessus, sur le payload Zod-validé) et par receiveWebhook
 * après le mapping GitHub/Discord/Synco, pour que la route `/github` — qui
 * court-circuite Zod — ne publie jamais un `embed.url`/`icon_url`/`image.url`
 * hors http(s) (ex. `javascript:…`), ni un texte avec balises HTML (audit QI1).
 */
export function sanitizeWebhookEmbeds(embeds: WebhookPayload['embeds']): WebhookPayload['embeds'] {
  if (!embeds) return embeds;
  return embeds.map(embed => ({
    ...embed,
    title: embed.title ? sanitize(embed.title) : undefined,
    description: embed.description ? sanitize(embed.description) : undefined,
    url: embed.url ? sanitizeUrl(embed.url) : undefined,
    color: embed.color ? formatColor(embed.color) : undefined,
    author: embed.author ? {
      name: embed.author.name ? sanitize(embed.author.name) : undefined,
      icon_url: embed.author.icon_url ? sanitizeUrl(embed.author.icon_url) : undefined
    } : undefined,
    footer: embed.footer ? {
      text: embed.footer.text ? sanitize(embed.footer.text) : undefined,
      icon_url: embed.footer.icon_url ? sanitizeUrl(embed.footer.icon_url) : undefined
    } : undefined,
    fields: embed.fields?.map(field => ({
      name: sanitize(field.name),
      value: sanitize(field.value),
      inline: field.inline
    })),
    timestamp: embed.timestamp,
    image: embed.image ? { url: sanitizeUrl(embed.image.url || '') } : undefined,
    thumbnail: embed.thumbnail ? { url: sanitizeUrl(embed.thumbnail.url || '') } : undefined
  }));
}

/**
 * Formate une couleur pour l'embed
 */
function formatColor(color: string): string {
  if (!color) return '';
  
  if (/^#([0-9A-Fa-f]{6})$/.test(color)) {
    return color.toLowerCase();
  }
  
  if (/^[0-9]+$/.test(color)) {
    const num = parseInt(color, 10);
    return `#${num.toString(16).padStart(6, '0')}`;
  }
  
  return '';
}

// ============================================
// Validation des paramètres d'URL
// ============================================

/**
 * Valide les paramètres d'URL pour les endpoints de webhook
 */
// @ts-ignore - All code paths return value
export function validateWebhookParams(req: Request, res: Response, next: NextFunction) {
  try {
    const { workspaceId, webhookId, token } = req.params;
    
    if (!workspaceId || workspaceId.length < 1) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'workspaceId is required'
      });
    }
    
    // Pour les endpoints de réception, webhookId et token sont requis
    if (req.path.includes('/webhooks/') && !req.path.includes('/workspaces/')) {
      if (!webhookId || webhookId.length < 1) {
        return res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'webhookId is required'
        });
      }
      if (!token || token.length < 1) {
        return res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'token is required'
        });
      }
    }
    
    next();
  } catch (error) {
    res.status(400).json({
      success: false,
      error: 'Bad Request',
      message: 'Invalid parameters'
    });
  }
}
