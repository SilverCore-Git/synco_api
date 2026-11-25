import { Router } from 'express';

/**
 * GET /api/app/min-version — version minimale de l'app (PC107, 12-plan-action §4.3).
 *
 * Publique et en lecture seule (aucune donnée d'utilisateur) : l'app l'interroge avant même
 * d'être connectée. Une app plus ancienne affiche un bandeau « mettez à jour » non bloquant.
 * La valeur vient de APP_MIN_VERSION ; absente ou invalide, le défaut sûr est « 0.0.0 »
 * (aucune app n'est jugée trop ancienne, donc aucun bandeau).
 */

export const DEFAULT_APP_MIN_VERSION = '0.0.0';

const SEMVER = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Version « x.y.z » normalisée (sans « v », sans suffixe), ou le défaut sûr si la valeur est illisible. */
export function parseAppMinVersion(raw: string | undefined): string {
    const m = SEMVER.exec((raw ?? '').trim());
    return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}` : DEFAULT_APP_MIN_VERSION;
}

export function createAppMinVersionRouter(read: () => string | undefined = () => process.env.APP_MIN_VERSION): Router {
    const router = Router();
    router.get('/min-version', (_req, res) => {
        res.set('Cache-Control', 'public, max-age=300');
        res.json({ minVersion: parseAppMinVersion(read()) });
    });
    return router;
}

export default createAppMinVersionRouter();
