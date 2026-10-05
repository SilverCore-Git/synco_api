import { Router } from 'express';
import { receiveWebhook } from '@/controllers/webhooks.js';
import { webhookIPLimiter, createCustomWebhookLimiter, unknownWebhookIpLimiter } from '@/middleware/webhookRateLimiter.js';
import { webhookAuth } from '@/middleware/webhookAuth.js';
import { webhookValidation } from '@/middleware/webhookValidation.js';
import { extractRawBody } from '@/utils/webhookSecurity.js';
import { webhookLimiter } from '@/middleware/webhookRateLimiter.js';

const router = Router();

// Dedicated, tighter limit for requests that never resolve to a real
// webhook — without it, a sustained stream of random/invalid webhookIds
// under the general IP limit can grow WebhookAuditLog unbounded (M7).
const unknownWebhookLimiter = createCustomWebhookLimiter(50, 60 * 1000);

// ============================================
// Route de réception des messages webhook (PUBLIC - sans JWT auth)
// Cette route doit être montée AVANT le middleware authMiddleware global
// ============================================

// Middleware pour tagger les requêtes GitHub
const tagGithubWebhook = (req: any, _res: any, next: any) => {
  req.isGithubWebhook = true;
  next();
};

// POST /api/webhooks/:webhookId/:token - Recevoir un message via webhook
// Middlewares appliqués dans l'ordre:
// 1. webhookIPLimiter - Limite par IP (1000/min)
// 2. extractRawBody - Extraire le body brut pour la vérification HMAC
// 3. webhookAuth - Authentification via token URL + signature HMAC
// 4. webhookLimiter - Limite par webhook (100/min), APRÈS l'authentification
//    (audit QI13) : avant ce déplacement, quiconque connaissait l'id d'un
//    webhook (visible dans son URL, dans Message.webhookId diffusé au salon)
//    pouvait épuiser son quota de 100 req/min sans le token, faisant échouer
//    les appels légitimes de l'intégration (429).
// 5. webhookValidation - Validation du payload avec Zod
// 6. receiveWebhook - Contrôleur de traitement du message
router.post(
  '/:webhookId/:token',
  webhookIPLimiter,
  unknownWebhookIpLimiter,
  unknownWebhookLimiter,
  extractRawBody(),
  webhookAuth,
  webhookLimiter,
  webhookValidation,
  receiveWebhook
);

router.post(
  '/:webhookId/:token/github',
  webhookIPLimiter,
  unknownWebhookIpLimiter,
  unknownWebhookLimiter,
  extractRawBody(),
  webhookAuth,
  webhookLimiter,
  tagGithubWebhook,
  webhookValidation,
  receiveWebhook
);

// Middleware pour gérer les méthodes non autorisées sur cette route
router.all(['/:webhookId/:token', '/:webhookId/:token/github'], (_req, res) => {
  res.status(405).json({
    success: false,
    error: 'Method not allowed',
    message: 'Only POST method is allowed for webhook reception'
  });
});

// 404 pour les autres routes sous /api/webhooks
router.use((_req, res) => {
  res.status(404).json({
    success: false,
    error: 'Not found',
    message: 'Webhook endpoint not found'
  });
});

export default router;
