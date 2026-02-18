import { z } from 'zod';

// Organization validators
export const createOrgSchema = z.object({
  name: z.string().min(1).max(255),
  logo: z.string().url().optional(),
});

export const updateOrgSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  logo: z.string().url().optional(),
});

export const updateOrgStatsSchema = z.object({
  memberCount: z.number().int().min(0).optional(),
  onlineCount: z.number().int().min(0).optional(),
});

export const updateOrgConfigSchema = z.object({
  maxNotesPerSpace: z.number().int().positive().optional(),
  maxFileStoragePerSpace: z.number().int().positive().optional(),
  maxUsersPerSpace: z.number().int().positive().optional(),
  maxTotalUsers: z.number().int().positive().optional(),
});

// WorkSpace validators
export const createWorkSpaceSchema = z.object({
  name: z.string().min(1).max(255),
  logo: z.string().url().optional(),
});

export const updateWorkSpaceSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  logo: z.string().url().optional(),
});

// Category validators
export const createCategorySchema = z.object({
  name: z.string().min(1).max(255),
  index: z.number().int().min(0),
});

export const updateCategorySchema = z.object({
  name: z.string().min(1).max(255).optional(),
  index: z.number().int().min(0).optional(),
});

// Thread validators
export const createThreadSchema = z.object({
  name: z.string().min(1).max(255),
  type: z.enum(['text', 'vocal']),
  index: z.number().int().min(0),
  categoryId: z.string().cuid(),
});

export const updateThreadSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  type: z.enum(['text', 'vocal']).optional(),
  index: z.number().int().min(0).optional(),
  categoryId: z.string().cuid().optional(),
});

// Message validators
export const createMessageSchema = z.object({
  threadId: z.string().cuid(),
  content: z.string().min(1), // Encrypted content
  nonce: z.string().min(1),
});

export const updateMessageSchema = z.object({
  content: z.string().min(1).optional(),
  nonce: z.string().min(1).optional(),
});

// User public key validator
export const updateUserPublicKeySchema = z.object({
  publicKey: z.string().min(1),
});
