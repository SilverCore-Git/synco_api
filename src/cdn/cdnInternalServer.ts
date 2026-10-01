import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { z } from 'zod';
import { cdnConfig } from './cdnConfig.js';
import { abortFromCdn, completeTransfer } from './cdnTransfers.js';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verifyInternal } from './internalAuth.js';

/**
 * Écouteur des rappels de synco_cdn, sur un port à part
 * (CDN_CALLBACK_LISTEN, par défaut 127.0.0.1:9002) :
 *
 *   POST /internal/cdn/uploads/:tid/complete   { tid, fid, size, hash }
 *   POST /internal/cdn/uploads/:tid/abort      {}
 *
 * Séparé de l'API publique : jamais publié par nginx, hors des limiteurs
 * de requêtes et de l'authentification des utilisateurs. Avec le CDN dans
 * Docker, il écoute sur l'adresse du pont (172.17.0.1), que le conteneur
 * joint via host.docker.internal. Chaque requête est signée HMAC
 * (internalAuth.ts) ; la signature est la protection, l'adresse d'écoute
 * une défense en profondeur.
 */

const TID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const completeSchema = z.object({
    tid: z.string().regex(TID),
    fid: z.string().regex(TID),
    size: z.number().int().nonnegative(),
    hash: z.string().regex(/^sha256p:[0-9a-f]{64}$/),
}).strict();

/** Corps brut (octets exacts signés) puis vérification HMAC. */
function verifySignature(req: Request, res: Response, next: NextFunction): void {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const path = req.originalUrl.split('?')[0];
    const ok = verifyInternal(
        cdnConfig().internalSecret,
        req.method,
        path,
        req.header(TIMESTAMP_HEADER),
        req.header(SIGNATURE_HEADER),
        body,
    );
    if (!ok) {
        console.warn(`[CdnCallbacks] signature refusée : ${req.method} ${path} depuis ${req.socket.remoteAddress}`);
        res.status(403).json({ error: 'bad_signature' });
        return;
    }
    next();
}

function parseJson(req: Request): unknown {
    try {
        return JSON.parse((req.body as Buffer).toString('utf8'));
    } catch {
        return undefined;
    }
}

export function createCdnCallbackApp(): express.Express {
    const app = express();
    app.disable('x-powered-by');
    app.use(express.raw({ type: () => true, limit: '16kb' }));
    app.use(verifySignature);

    app.post('/internal/cdn/uploads/:tid/complete', async (req: Request, res: Response) => {
        const tid = String(req.params.tid);
        const parsed = completeSchema.safeParse(parseJson(req));
        if (!TID.test(tid) || !parsed.success || parsed.data.tid !== tid) {
            res.status(400).json({ error: 'bad_request' });
            return;
        }
        try {
            const result = await completeTransfer(tid, parsed.data);
            if (result.status >= 400) {
                console.warn(`[CdnCallbacks] finalisation refusée ${tid} :`, result.body);
            }
            res.status(result.status).json(result.body);
        } catch (error) {
            // 5xx : le CDN réessaie, puis rappelle périodiquement.
            console.error(`[CdnCallbacks] finalisation ${tid} :`, error);
            res.status(500).json({ error: 'internal' });
        }
    });

    app.post('/internal/cdn/uploads/:tid/abort', async (req: Request, res: Response) => {
        const tid = String(req.params.tid);
        if (!TID.test(tid)) {
            res.status(404).end();
            return;
        }
        try {
            res.status((await abortFromCdn(tid)) ? 204 : 404).end();
        } catch (error) {
            console.error(`[CdnCallbacks] annulation ${tid} :`, error);
            res.status(500).json({ error: 'internal' });
        }
    });

    app.use((_req: Request, res: Response) => {
        res.status(404).json({ error: 'not_found' });
    });
    return app;
}

export function startCdnCallbackServer(): Promise<Server> {
    const { callbackHost, callbackPort } = cdnConfig();
    return new Promise((resolve, reject) => {
        const server = createCdnCallbackApp().listen(callbackPort, callbackHost, () => {
            console.log(`[CdnCallbacks] Écoute sur ${callbackHost}:${callbackPort}`);
            resolve(server);
        });
        server.once('error', reject);
        // Rappels courts : pas de connexion lente tolérée.
        server.requestTimeout = 30_000;
        server.headersTimeout = 10_000;
    });
}
