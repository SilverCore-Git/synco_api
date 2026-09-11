import { Router } from 'express';
import { safeEquals } from '../utils/safeCompare.js';
import { syncAllRepoConnections } from '../scripts/sync-repos.js';

const router = Router();

// ============================================
// Endpoint interne de déclenchement de synchronisation (module Repos)
//
// Protégé par un secret partagé (REPOS_SYNC_SECRET), PAS un JWT utilisateur
// — destiné à être appelé par un cron/systemd-timer/k8s CronJob externe.
// Monté AVANT authMiddleware global, comme webhookReceptionRouter.
//
// Tourne dans le process serveur vivant (contrairement à un script `node`
// séparé) afin d'avoir accès au singleton websocket `io` pour notifier les
// clients en temps réel des résultats du sync (voir sync-repos.ts).
// ============================================

router.post('/sync-all', (req, res) => {
  const secret = process.env.REPOS_SYNC_SECRET;
  if (!secret) {
    console.error('[repos/internal/sync-all] REPOS_SYNC_SECRET non configuré — requête refusée.');
    res.status(503).json({ success: false, error: 'Repos sync not configured' });
    return;
  }

  const provided = req.get('x-repos-sync-secret') || '';
  if (!safeEquals(provided, secret)) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return;
  }

  // Fire-and-forget : répond immédiatement, la synchronisation tourne en
  // arrière-plan et notifie via websocket (cf. sync-repos.ts).
  res.status(202).json({ success: true, message: 'Repos sync started' });
  syncAllRepoConnections().catch(err => {
    console.error('[repos/internal/sync-all] Échec de syncAllRepoConnections :', err);
  });
});

router.use((_req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

export default router;
