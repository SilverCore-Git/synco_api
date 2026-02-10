/**
 * SCHÉMAS DE VALIDATION ZOD
 * 
 * Validation stricte pour tous les payloads API.
 */

import { z } from "zod";
import { ChannelType } from "@/types";

// =====================================================
// MESSAGE SCHEMAS
// =====================================================

/**
 * Schéma pour créer un message avec contenu chiffré
 * 
 * CONTRAINTES DE SÉCURITÉ:
 * - Le contenu doit être en base64 (chiffré côté client)
 * - L'IV doit être spécifié (pour le déchiffrement côté client)
 * - Le nonce et authTag sont optionnels mais recommandés
 */
export const createMessageSchema = z.object({
  channelId: z.string().uuid(),
  encryptedContent: z.string().min(1).max(50000), // Base64 encoded
  encryptionIV: z.string().min(1).max(500), // Base64 encoded
  nonce: z.string().optional(),
  authTag: z.string().optional(),
  contentType: z.string().default("text/plain"),
});

export type CreateMessagePayload = z.infer<typeof createMessageSchema>;

/**
 * Schéma pour récupérer les messages d'un canal
 */
export const getMessagesSchema = z.object({
  channelId: z.string().uuid(),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
});

export type GetMessagesPayload = z.infer<typeof getMessagesSchema>;

// =====================================================
// USER SCHEMAS
// =====================================================

/**
 * Schéma pour créer/mettre à jour un profil utilisateur
 */
export const createUserSchema = z.object({
  username: z.string().min(3).max(32).regex(/^[a-zA-Z0-9_-]+$/),
  publicKey: z.string().min(100), // Clé publique PEM ou base64
  displayName: z.string().max(100).optional(),
  avatarUrl: z.string().url().optional(),
});

export type CreateUserPayload = z.infer<typeof createUserSchema>;

/**
 * Schéma pour mettre à jour le profil utilisateur
 */
export const updateProfileSchema = z.object({
  displayName: z.string().max(100).optional(),
  avatarUrl: z.string().url().optional(),
  statusMessage: z.string().max(255).optional(),
});

export type UpdateProfilePayload = z.infer<typeof updateProfileSchema>;

// =====================================================
// ORGANIZATION SCHEMAS
// =====================================================

/**
 * Schéma pour créer une organisation
 */
export const createOrganizationSchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(50).regex(/^[a-z0-9-]+$/),
  description: z.string().max(500).optional(),
  isPrivate: z.boolean().default(true),
  enforceE2EE: z.boolean().default(true),
  dataLocation: z.enum(["EU", "US", "CUSTOM"]).default("EU"),
});

export type CreateOrganizationPayload = z.infer<
  typeof createOrganizationSchema
>;

// =====================================================
// CHANNEL SCHEMAS
// =====================================================

/**
 * Schéma pour créer un canal
 */
export const createChannelSchema = z.object({
  organizationId: z.string().uuid(),
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  type: z.nativeEnum(ChannelType).default("TEXT" as any),
  isPrivate: z.boolean().default(false),
  enforceE2EE: z.boolean().default(true),
});

export type CreateChannelPayload = z.infer<typeof createChannelSchema>;

/**
 * Schéma pour ajouter un membre au canal
 */
export const addChannelMemberSchema = z.object({
  userId: z.string().uuid(),
});

export type AddChannelMemberPayload = z.infer<typeof addChannelMemberSchema>;

// =====================================================
// COMMON SCHEMAS
// =====================================================

/**
 * Schéma pour les IDs (UUID)
 */
export const uuidSchema = z.string().uuid();

/**
 * Schéma pour la pagination
 */
export const paginationSchema = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
});

export type PaginationPayload = z.infer<typeof paginationSchema>;
