/**
 * ROUTES - CANAUX
 */

import { Router } from "express";
import { ChannelController } from "@/controllers/channelController";
import { validateBody, validateParams } from "@/middlewares/validation";
import {
  createChannelSchema,
  addChannelMemberSchema,
  uuidSchema,
} from "@/utils/validation";
import { requireAuthentication } from "@/middlewares/auth";

const router = Router();

/**
 * POST /channels
 * Crée un nouveau canal
 * 
 * Authentification: Clerk JWT
 * 
 * Body:
 * - organizationId: UUID de l'organisation
 * - name: Nom du canal
 * - description: (optionnel) Description
 * - type: Type du canal (TEXT, VOICE, VIDEO)
 * - isPrivate: (optionnel, défaut: false) Canal privé
 * - enforceE2EE: (optionnel, défaut: true) E2EE obligatoire
 */
router.post(
  "/",
  requireAuthentication,
  validateBody(createChannelSchema),
  ChannelController.createChannel
);

/**
 * GET /channels/:channelId
 * Récupère les détails d'un canal
 * 
 * Params:
 * - channelId: UUID du canal
 */
router.get(
  "/:channelId",
  requireAuthentication,
  validateParams(uuidSchema),
  ChannelController.getChannel
);

/**
 * GET /organizations/:organizationId/channels
 * Récupère tous les canaux d'une organisation
 * 
 * Params:
 * - organizationId: UUID de l'organisation
 */
router.get(
  "/organizations/:organizationId/channels",
  requireAuthentication,
  validateParams(uuidSchema),
  ChannelController.getOrganizationChannels
);

/**
 * POST /channels/:channelId/members
 * Ajoute un membre au canal
 * 
 * Params:
 * - channelId: UUID du canal
 * 
 * Body:
 * - userId: Clerk ID de l'utilisateur à ajouter
 */
router.post(
  "/:channelId/members",
  requireAuthentication,
  validateParams(uuidSchema),
  validateBody(addChannelMemberSchema),
  ChannelController.addMember
);

/**
 * DELETE /channels/:channelId/members/:userId
 * Supprime un membre du canal
 * 
 * Params:
 * - channelId: UUID du canal
 * - userId: Clerk ID de l'utilisateur à supprimer
 */
router.delete(
  "/:channelId/members/:userId",
  requireAuthentication,
  ChannelController.removeMember
);

export default router;
