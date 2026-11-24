import { Router, type Request, type Response } from 'express';
import { createHash, timingSafeEqual, type KeyObject } from 'node:crypto';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { loadTombstoneHashes, loadTombstoneSigningKey, signTombstoneList, type SignedTombstoneList } from '@/privacy/tombstoneList.js';

/**
 * GET /api/internal/privacy/tombstones — liste signée des tombstones pour synco_keyguard (R2).
 *
 * Sans JWT : le keyguard n'a pas de compte Synco. Accès protégé par un secret partagé
 * (`Authorization: Bearer <PRIVACY_TOMBSTONES_TOKEN>`, comparé en temps constant ; sans secret
 * configuré, la route répond 503) ; l'authenticité de la liste repose sur la signature Ed25519 (le
 * keyguard ne fait pas confiance à synco_api autrement). La réponse ne contient que des
 * empreintes. La liste signée est gardée 5 minutes (le keyguard accepte jusqu'à 15 minutes d'âge).
 * À exposer seulement au réseau interne (proxy) [À VÉRIFIER au déploiement, lot R9].
 */
export const TOMBSTONE_CACHE_MS = 5 * 60_000;

/** Compare en temps constant (empreintes SHA-256 de même longueur) ; faux si l'en-tête est absent ou mal formé. */
export function bearerMatches(header: string | undefined, expected: string): boolean {
    const match = /^Bearer (.+)$/.exec(header ?? '');
    if (!match) return false;
    const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
    return timingSafeEqual(digest(match[1]!), digest(expected));
}

export function privacyTombstonesRouter(options: {
    db: () => Promise<Pick<Db, 'deletedSubject'>>;
    key: () => KeyObject | null;
    token: () => string | null;
    now?: () => Date;
}): Router {
    const router = Router();
    let cached: { list: SignedTombstoneList; at: number } | null = null;
    router.get('/tombstones', async (req: Request, res: Response): Promise<void> => {
        try {
            const token = options.token();
            if (!token) {
                res.status(503).json({ error: 'tombstones_token_missing' });
                return;
            }
            if (!bearerMatches(req.header('authorization'), token)) {
                res.status(401).json({ error: 'unauthorized' });
                return;
            }
            const nowDate = options.now?.() ?? new Date();
            if (cached && nowDate.getTime() - cached.at < TOMBSTONE_CACHE_MS && nowDate.getTime() >= cached.at) {
                res.set('Cache-Control', 'no-store');
                res.json(cached.list);
                return;
            }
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
            const list = signTombstoneList(hashes, nowDate, key);
            cached = { list, at: nowDate.getTime() };
            res.set('Cache-Control', 'no-store');
            res.json(list);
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
    token: () => process.env.PRIVACY_TOMBSTONES_TOKEN?.trim() || null,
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
