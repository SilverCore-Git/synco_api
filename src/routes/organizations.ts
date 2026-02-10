/**
 * ROUTES - ORGANISATIONS
 */

import { Router } from "express";
import { OrganizationController } from "@/controllers/organizationController";
import { validateBody, validateParams } from "@/middlewares/validation";
import { createOrganizationSchema, uuidSchema } from "@/utils/validation";
import { requireAuthentication } from "@/middlewares/auth";

const router = Router();

/**
 * POST /organizations
 * Crée une nouvelle organisation
 * 
 * Authentification: Clerk JWT
 * 
 * Body:
 * - name: Nom de l'organisation
 * - slug: Identifiant unique lisible (lowercase, - autorisé)
 * - description: (optionnel) Description
 * - isPrivate: (optionnel, défaut: true) Organisation privée
 * - enforceE2EE: (optionnel, défaut: true) Chiffrement obligatoire
 * - dataLocation: (optionnel, défaut: EU) Localisation des données (EU, US, CUSTOM)
 */
router.post(
  "/",
  requireAuthentication,
  validateBody(createOrganizationSchema),
  OrganizationController.createOrganization
);

/**
 * GET /organizations/:organizationId
 * Récupère les détails d'une organisation
 * 
 * Params:
 * - organizationId: UUID de l'organisation
 */
router.get(
  "/:organizationId",
  validateParams(uuidSchema),
  OrganizationController.getOrganization
);

export default router;
