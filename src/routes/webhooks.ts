import { Router } from 'express';
import {
  createWebhook,
  listWebhooks,
  listOrgWebhooks,
  getWebhook,
  updateWebhook,
  deleteWebhook,
  regenerateWebhookToken,
  getWebhookStats,
  testWebhook
} from '@/controllers/webhooks.js';
import { validateCreateWebhook, validateUpdateWebhook } from '@/middleware/webhookValidation.js';
import authMiddleware from '@/middleware/authMiddleware.js';

const router = Router();

// ============================================
// Routes de gestion des webhooks (nécessitent JWT auth)
// Ces routes doivent être montées APRÈS le middleware authMiddleware global
// ============================================

// POST /api/spaces/:spaceId/webhooks - Créer un nouveau webhook
router.post(
  '/space/:spaceId/webhooks',
  authMiddleware,
  validateCreateWebhook,
  createWebhook
);

// GET /api/spaces/:spaceId/webhooks - Lister les webhooks d'un space
router.get(
  '/space/:spaceId/webhooks',
  authMiddleware,
  listWebhooks
);

// GET /api/orgs/:orgId/webhooks - Lister les webhooks de toute l'organisation
router.get(
  '/orgs/:orgId/webhooks',
  authMiddleware,
  listOrgWebhooks
);

// GET /api/webhooks/:webhookId - Obtenir un webhook spécifique
router.get(
  '/webhooks/:webhookId',
  authMiddleware,
  getWebhook
);

// PUT /api/webhooks/:webhookId - Mettre à jour un webhook
router.put(
  '/webhooks/:webhookId',
  authMiddleware,
  validateUpdateWebhook,
  updateWebhook
);

// DELETE /api/webhooks/:webhookId - Supprimer un webhook
router.delete(
  '/webhooks/:webhookId',
  authMiddleware,
  deleteWebhook
);

// POST /api/webhooks/:webhookId/regenerate - Régénérer le token
router.post(
  '/webhooks/:webhookId/regenerate',
  authMiddleware,
  regenerateWebhookToken
);

// GET /api/webhooks/:webhookId/stats - Statistiques d'un webhook
router.get(
  '/webhooks/:webhookId/stats',
  authMiddleware,
  getWebhookStats
);

// POST /api/webhooks/:webhookId/test - Tester un webhook
router.post(
  '/webhooks/:webhookId/test',
  authMiddleware,
  testWebhook
);

// ============================================
// Middleware d'erreur pour les routes de gestion
// ============================================

// Gérer les erreurs 404 pour les routes de gestion webhook
router.use((req, res, next) => {
  const isWebhookManagementRoute = 
    req.path.includes('/space/') && req.path.includes('/webhooks') ||
    req.path.match(/^\/webhooks\/(?!.*\/.*$)/); // /webhooks/:id sans sous-chemin
  
  if (isWebhookManagementRoute) {
    res.status(404).json({
      success: false,
      error: 'Not found',
      message: 'Webhook management endpoint not found'
    });
    return;
  }
  next();
});

export default router;
