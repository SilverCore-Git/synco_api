/**
 * Messages routes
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

// Create encrypted message
router.post(
  "/",
  requireAuthentication,
  validateBody(createMessageSchema),
  MessageController.createMessage
);

// Get channel messages (encrypted content)
router.get(
  "/channels/:channelId/messages",
  requireAuthentication,
  validateParams(uuidSchema),
  validateQuery(getMessagesSchema),
  MessageController.getChannelMessages
);

// Delete message (soft delete)
router.delete(
  "/:messageId",
  requireAuthentication,
  validateParams(uuidSchema),
  MessageController.deleteMessage
);

export default router;
