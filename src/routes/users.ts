/**
 * ROUTES - UTILISATEURS
 */

import { Router } from "express";
import { UserController } from "@/controllers/userController";
import { validateBody, validateParams } from "@/middlewares/validation";
import { createUserSchema, updateProfileSchema, uuidSchema } from "@/utils/validation";
import { requireAuthentication } from "@/middlewares/auth";

const router = Router();

/**
 * POST /users
 * Crée ou met à jour un profil utilisateur
 * 
 * Authentification: Clerk JWT
 * 
 * Body:
 * - username: Nom d'utilisateur unique (3-32 caractères, alphanumériques + _ -)
 * - publicKey: Clé publique pour E2EE (PEM ou base64)
 * - displayName: (optionnel) Nom d'affichage
 * - avatarUrl: (optionnel) URL de l'avatar
 */
router.post(
  "/",
  requireAuthentication,
  validateBody(createUserSchema),
  UserController.createOrUpdateUser
);

/**
 * GET /users/me
 * Récupère le profil de l'utilisateur authentifié
 */
router.get("/me", requireAuthentication, UserController.getCurrentUser);

/**
 * PATCH /users/me
 * Met à jour le profil de l'utilisateur
 * 
 * Body:
 * - displayName: (optionnel) Nouveau nom d'affichage
 * - avatarUrl: (optionnel) Nouvelle URL d'avatar
 * - statusMessage: (optionnel) Nouveau message de statut
 */
router.patch(
  "/me",
  requireAuthentication,
  validateBody(updateProfileSchema),
  UserController.updateProfile
);

/**
 * GET /users/:userId/public-key
 * Récupère la clé publique d'un utilisateur (pour E2EE)
 * 
 * Params:
 * - userId: Clerk ID de l'utilisateur
 * 
 * IMPORTANT: Les clés publiques sont volontairement publiques
 * pour permettre le chiffrement par d'autres utilisateurs
 */
router.get(
  "/:userId/public-key",
  validateParams(uuidSchema),
  UserController.getPublicKey
);

export default router;
