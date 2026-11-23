import { Router, type Request, type Response } from 'express';
import type { KeyObject } from 'node:crypto';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { loadTombstoneHashes, loadTombstoneSigningKey, signTombstoneList } from '@/privacy/tombstoneList.js';

/**
 * GET /api/internal/privacy/tombstones — liste signée des tombstones pour synco_keyguard (R2).
 *
 * Sans JWT : le keyguard n'a pas de compte Synco, et la confiance repose sur la signature Ed25519
 * (le keyguard ne fait pas confiance à synco_api autrement). La réponse ne contient que des
 * empreintes. À exposer seulement au réseau interne (proxy) [À VÉRIFIER au déploiement, lot R9].
 */
export function privacyTombstonesRouter(options: { db: () => Promise<Pick<Db, 'deletedSubject'>>; key: () => KeyObject | null; now?: () => Date }): Router {
    const router = Router();
    router.get('/tombstones', async (_req: Request, res: Response): Promise<void> => {
        try {
            const key = options.key();
            if (!key) {
                res.status(503).json({ error: 'tombstones_signing_key_missing' });
                return;
            }
            const hashes = await loadTombstoneHashes(await options.db());
            if (!hashes) {
                res.status(507).json({ error: 'tombstones_list_too_large' });
                return;
            }
            res.set('Cache-Control', 'no-store');
            res.json(signTombstoneList(hashes, options.now?.() ?? new Date(), key));
        } catch (error) {
            console.error('[privacy/tombstones]', error instanceof Error ? error.message : error);
            res.status(500).json({ error: 'internal_error' });
        }
    });
    return router;
}

let cachedKey: KeyObject | null | undefined;

/** Montage réel : base Prisma, clé lue une fois dans `PRIVACY_TOMBSTONES_SIGNING_KEY`. */
export default privacyTombstonesRouter({
    db: async () => (await import('@/lib/prisma.js')).prisma,
    key: () => {
        if (cachedKey === undefined) {
            try {
                cachedKey = loadTombstoneSigningKey(process.env.PRIVACY_TOMBSTONES_SIGNING_KEY);
            } catch (error) {
                console.error('[privacy/tombstones] clé de signature illisible :', error instanceof Error ? error.message : error);
                cachedKey = null;
            }
        }
        return cachedKey;
    },
});
