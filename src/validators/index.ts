import { z } from 'zod';

// Organization validators
export const createOrgSchema = z.object({
  name: z.string().min(1).max(255),
  logo: z.string().optional(),
});

export const updateOrgSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  logo: z.string().optional(),
  activeModules: z.record(z.string(), z.any()).optional(),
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

// E2EE validators
export const initE2EESchema = z.object({
  iv: z.string().min(10).max(100),
  pinSalt: z.string().min(10).max(100),
  publicKey: z.string().min(100),
  encryptedPrivateKey: z.string().min(100),
});

export const resetE2EESchema = initE2EESchema; // Same fields needed for reset

// WorkSpace validators
export const createWorkSpaceSchema = z.object({
  name: z.string().min(1).max(255),
  logo: z.string().optional(),
  membersId: z.array(z.string()).optional(),
});

export const updateWorkSpaceSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  logo: z.string().optional(),
});

// Folder & File validators
export const createFolderSchema = z.object({
  name: z.string().min(1).max(255).regex(/^[^<>:"/\\|?*]+$/, "Nom de dossier invalide"),
});

export const moveFileSchema = z.object({
  folderId: z.string().cuid().nullable().optional(),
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
  type: z.enum(['text', 'vocal', 'board']),
  index: z.number().int().min(0),
  categoryId: z.string().cuid(),
  isReadOnly: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
  writersId: z.array(z.string()).optional(),
  boardCategory: z.enum(['web', 'software', 'hardware', 'immobilier', 'marketing', 'autre']).optional(),
});

export const updateThreadSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  type: z.enum(['text', 'vocal', 'board']).optional(),
  index: z.number().int().min(0).optional(),
  categoryId: z.string().cuid().optional(),
  isReadOnly: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
  writersId: z.array(z.string()).optional(),
});

// Board (brainstorm) card validators
export const createCardSchema = z.object({
  step: z.enum(['CONTEXT', 'SCOPE', 'FUNCTIONAL', 'TECHNICAL', 'CONSTRAINTS']),
  content: z.string().min(1),
  nonce: z.string().min(1).optional(),
  iv: z.string().min(1).optional(),
  isAiGenerated: z.boolean().optional(),
});

export const updateCardSchema = z.object({
  content: z.string().min(1).optional(),
  nonce: z.string().min(1).optional(),
  iv: z.string().min(1).optional(),
  step: z.enum(['CONTEXT', 'SCOPE', 'FUNCTIONAL', 'TECHNICAL', 'CONSTRAINTS']).optional(),
  status: z.enum(['PENDING', 'VALIDATED', 'REJECTED', 'MERGED']).optional(),
  similarToCardId: z.string().nullable().optional(),
});

export const voteCardSchema = z.object({
  value: z.union([z.literal(1), z.literal(-1)]),
});

export const mergeCardSchema = z.object({
  intoCardId: z.string(),
});

export const boardAiSuggestSchema = z.object({
  step: z.enum(['CONTEXT', 'SCOPE', 'FUNCTIONAL', 'TECHNICAL', 'CONSTRAINTS']),
  existingCards: z.array(z.object({ step: z.string(), content: z.string() })).max(200),
});

export const boardAiDuplicatesSchema = z.object({
  cards: z.array(z.object({ id: z.string(), step: z.string(), content: z.string() })).min(2).max(200),
});

export const boardAiSynthesizeSchema = z.object({
  cards: z.array(z.object({ step: z.string(), content: z.string() })).max(500),
});

export const convertCardsToTasksSchema = z.object({
  spaceId: z.string().optional(),
  cards: z.array(z.object({
    cardId: z.string(),
    title: z.string().min(1).max(255),
    description: z.string().optional(),
  })).min(1).max(100),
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


// invit link
export const CreateInviteSchema = z.object({
  organizationId: z.string(), // .cuid({ message: "ID d'organisation invalide" })
  maxUses: z.number().int().positive().optional().nullable(),
  expiresInHours: z.number().positive().optional(),
});

export const InviteCheckResponseSchema = z.object({
  valid: z.boolean(),
  organizationName: z.string().optional(),
  organizationLogo: z.string().url().optional().nullable(),
  error: z.enum(['EXPIRED', 'MAX_USES_REACHED', 'NOT_FOUND']).optional(),
});

// User validators
export const updateUserSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  email: z.string().email().optional(),
  avatarUrl: z.string().optional(),
  job: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  notificationPreferences: z.object({
    push: z.boolean().optional(),
    email: z.boolean().optional(),
    sound: z.boolean().optional(),
    mentionsOnly: z.boolean().optional(),
  }).optional(),
  data: z.record(z.string(), z.any()).optional(),
});