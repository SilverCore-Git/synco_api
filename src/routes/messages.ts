/**
 * ROUTES - MESSAGES
 */

import { Router } from "express";
import { MessageController } from "@/controllers/messageController";
import { validateBody, validateParams, validateQuery } from "@/middlewares/validation";
import {
  createMessageSchema,
  getMessagesSchema,
  uuidSchema,
} from "@/utils/validation";
import { requireAuthentication } from "@/middlewares/auth";

const router = Router();

/**
 * POST /messages
 * Crée un nouveau message chiffré
 * 
 * Body:
 * - channelId: UUID du canal
 * - encryptedContent: Contenu chiffré en base64
 * - encryptionIV: Vecteur d'initialisation en base64
 * - nonce: (optionnel) Nonce pour AEAD
 * - authTag: (optionnel) Tag d'authentification
 */
router.post(
  "/",
  requireAuthentication,
  validateBody(createMessageSchema),
  MessageController.createMessage
);

/**
 * GET /channels/:channelId/messages
 * Récupère les messages d'un canal (contenu chiffré opaque)
 * 
 * Params:
 * - channelId: UUID du canal
 * 
 * Query:
 * - limit: Nombre de messages (défaut: 50, max: 100)
 * - offset: Décalage de pagination (défaut: 0)
 */
router.get(
  "/channels/:channelId/messages",
  requireAuthentication,
  validateParams(uuidSchema),
  validateQuery(getMessagesSchema),
  MessageController.getChannelMessages
);

/**
 * DELETE /messages/:messageId
 * Supprime un message (suppression logique)
 */
router.delete(
  "/:messageId",
  requireAuthentication,
  validateParams(uuidSchema),
  MessageController.deleteMessage
);

export default router;
