// import type { WorkSpace } from './types.js'; // Uncomment if needed

// ============================================
// Types de base pour les Webhooks
// ============================================

export type WebhookPermission = 
  | 'send_messages'
  | 'send_embeds'
  | 'send_attachments'
  | 'manage_webhook'
  | 'view_stats';

export type WebhookStatus = 'pending' | 'processed' | 'failed';

export type WebhookAuditAction = 
  | 'create'
  | 'update'
  | 'delete'
  | 'call'
  | 'regenerate_token'
  | 'enable'
  | 'disable';

// ============================================
// Payload Types
// ============================================

// Embed Field (Discord-like)
export interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

// Embed Author/Footer
export interface EmbedAuthor {
  name?: string;
  icon_url?: string;
}

export interface EmbedFooter {
  text?: string;
  icon_url?: string;
}

// Embed complet
export interface Embed {
  title?: string;
  description?: string;
  url?: string;
  color?: string; // Hex color (#RRGGBB)
  author?: EmbedAuthor;
  footer?: EmbedFooter;
  fields?: EmbedField[];
  timestamp?: string;
  image?: {
    url?: string;
  };
  thumbnail?: {
    url?: string;
  };
}

// Attachment
export interface Attachment {
  url: string;
  filename?: string;
  size?: number;
}

// Payload principal reçu par le webhook
export interface WebhookPayload {
  content?: string;
  embeds?: Embed[];
  mentions?: string[];
  attachments?: Attachment[];
  username?: string;
  avatar_url?: string;
  encrypted?: boolean;
  nonce?: string;
  tag?: string;
  senderPublicKey?: string;
  salt?: string;
  ephemeral?: boolean;
  _synco?: {
    encrypted?: boolean;
    targetThreadId?: string;
    mappings?: Record<string, string>;
  };
}

// Payload Discord (format natif)
export interface DiscordWebhookPayload {
  content?: string;
  embeds?: any[]; // Discord embeds peuvent avoir plus de champs
  username?: string;
  avatar_url?: string;
  tts?: boolean;
  file?: any;
  attachments?: any[];
  components?: any[];
  allowed_mentions?: any;
}

// Payload GitHub (simplifié)
export interface GitHubWebhookPayload {
  action?: string;
  repository?: {
    id: number;
    name: string;
    full_name: string;
    private: boolean;
    html_url: string;
    description?: string;
    owner: {
      login: string;
      avatar_url: string;
    };
  };
  sender?: {
    login: string;
    avatar_url: string;
  };
  issue?: any;
  pull_request?: any;
  commit?: any;
  push?: any;
  [key: string]: any;
}

// ============================================
// Modèles de base de données
// ============================================

// Webhook principal
export interface Webhook {
  id: string;
  workspaceId: string;
  workspace?: any; // WorkSpace
  creatorId: string;
  creator?: any; // User

  // Métadonnées
  name: string;
  description?: string | null;
  // Data URL servant d'avatar par défaut aux messages postés par ce webhook.
  avatarUrl?: string | null;
  defaultThreadId?: string | null;

  // Sécurité
  token: string;
  secret: string;

  // Chiffrement E2EE
  e2eeEnabled: boolean;
  requireSignature: boolean;
  publicKey?: string | null;
  privateKey?: string | null;
  keyIv?: string | null;

  // Permissions
  permissions: WebhookPermission[] | string[];

  // Statut
  isActive: boolean;
  isRateLimited: boolean;
  rateLimitReset?: Date | null;

  // Statistiques
  lastUsedAt?: Date | null;
  usageCount: number;
  lastErrorAt?: Date | null;
  errorCount: number;

  // Audit
  createdAt: Date;
  updatedAt: Date;

  // URL calculée (non stockée en DB)
  url?: string;
}

// Message reçu par webhook
export interface WebhookMessage {
  id: string;
  webhookId: string;
  webhook?: Webhook;

  // Contenu
  rawPayload: any; // JSON brut

  // Message traité
  content?: string | null;
  nonce?: string | null;
  isEncrypted: boolean;

  // Métadonnées
  senderName?: string | null;
  senderAvatar?: string | null;
  senderIp?: string | null;
  userAgent?: string | null;

  // Statut
  status: WebhookStatus;
  errorMessage?: string | null;

  // Timestamps
  receivedAt: Date;
  processedAt?: Date | null;
}

// Log d'audit
export interface WebhookAuditLog {
  id: string;
  webhookId: string;
  webhook?: Webhook;

  // Action
  action: WebhookAuditAction;

  // Contexte
  ipAddress?: string | null;
  userAgent?: string | null;
  userId?: string | null;

  // Données
  metadata?: any | null;
  oldValues?: any | null;
  newValues?: any | null;

  // Statut
  success: boolean;
  errorMessage?: string | null;

  // Timestamps
  timestamp: Date;
}

// ============================================
// Types pour les réponses API
// ============================================

// Création de webhook - Réponse
export interface CreateWebhookResponse {
  success: boolean;
  webhook: Omit<Webhook, 'secret'> & { url: string; secret?: string };
}

// Liste des webhooks
export interface ListWebhooksResponse {
  success: boolean;
  webhooks: (Omit<Webhook, 'secret'> & { secret: '***'; url: string })[];
}

// Obtenir un webhook
export interface GetWebhookResponse {
  success: boolean;
  webhook: Omit<Webhook, 'secret'> & { secret: '***'; url: string };
}

// Régénération de token
export interface RegenerateTokenResponse {
  success: boolean;
  webhook: Omit<Webhook, 'secret'> & { token: string; secret: string; url: string };
}

// Statistiques
export interface WebhookStats {
  totalCalls: number;
  successCount: number;
  errorCount: number;
  lastUsedAt?: Date | null;
  lastErrorAt?: Date | null;
  createdAt: Date;
}

export interface GetWebhookStatsResponse {
  success: boolean;
  stats: WebhookStats;
}

// Réception de webhook
export interface ReceiveWebhookResponse {
  success: boolean;
  messageId?: string;
  threadId?: string;
  receivedAt: string;
}

// Erreur standard
export interface WebhookErrorResponse {
  success: boolean;
  error: string;
  message: string;
  details?: any;
  retryAfter?: number;
}

// ============================================
// Types Request (avec les extensions Express)
// ============================================

declare global {
  namespace Express {
    interface Request {
      webhook?: Webhook;
      webhookAuthenticated?: boolean;
      validatedPayload?: WebhookPayload;
      rawBody?: string;
    }
  }
}

// ============================================
// Types utilitaires
// ============================================

// Configuration du webhook
export interface WebhookConfig {
  maxPayloadSize: number; // en octets
  rateLimitPerMinute: number;
  rateLimitPerIP: number;
  maxEmbeds: number;
  maxAttachments: number;
  maxEmbedFields: number;
}

// Événements webhook (pour Socket.io)
export interface WebhookEvent {
  type: 'webhook:new' | 'webhook:updated' | 'webhook:deleted' | 'webhook:call';
  data: any;
  workspaceId: string;
  timestamp: Date;
}
