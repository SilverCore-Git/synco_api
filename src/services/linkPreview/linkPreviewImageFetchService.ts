// Récupération SSRF-safe des octets de l'image og:image d'un aperçu de lien —
// même schéma que linkPreviewFetchService.ts (IP épinglée, redirections
// revalidées, taille et délai plafonnés). Servie en proxy par
// routes/linkPreviewImage.ts pour que le navigateur l'affiche via <img src>
// sans que CSP img-src n'ait besoin d'autoriser le domaine externe.
import https from 'https';
import http from 'http';
import { URL } from 'url';
import { validateLinkPreviewUrl } from '@/utils/ssrfGuard.js';

const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 3 * 1024 * 1024; // 3 Mo — largement suffisant pour une image og:image
const FETCH_TIMEOUT_MS = 6_000;
const TOTAL_TIMEOUT_MS = 8_000;

/**
 * Détecte le format d'une image à partir de ses octets de signature,
 * indépendamment de tout en-tête Content-Type déclaré par le serveur
 * distant — seule façon fiable de rejeter un SVG (exécutable, dangereux
 * servi depuis notre propre origine) qu'un serveur pourrait annoncer sous
 * un Content-Type trompeur. Volontairement raster uniquement : aucun format
 * vectoriel/scriptable n'est jamais renvoyé par ce proxy.
 */
function detectImageContentType(buf: Buffer): string | null {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
        return 'image/png';
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return 'image/jpeg';
    }
    if (buf.length >= 6 && buf.toString('ascii', 0, 3) === 'GIF' && /^8[79]a$/.test(buf.toString('ascii', 3, 6))) {
        return 'image/gif';
    }
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        return 'image/webp';
    }
    if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
        const brand = buf.toString('ascii', 8, 12);
        if (brand === 'avif' || brand === 'avis') return 'image/avif';
    }
    return null;
}

export interface LinkPreviewImageResult {
    ok: boolean;
    body?: Buffer;
    contentType?: string;
    error?: string;
}

export async function fetchLinkPreviewImage(urlString: string, redirectsLeft: number = MAX_REDIRECTS): Promise<LinkPreviewImageResult> {
    const check = await validateLinkPreviewUrl(urlString);
    if (!check.safe) return { ok: false, error: check.error || 'Image refusée.' };

    let parsed: URL;
    try {
        parsed = new URL(urlString);
    } catch {
        return { ok: false, error: 'URL invalide.' };
    }

    return new Promise<LinkPreviewImageResult>((resolve) => {
        let settled = false;
        const settle = (result: LinkPreviewImageResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve(result);
        };

        const client = parsed.protocol === 'https:' ? https : http;
        const req = client.request({
            hostname: check.resolvedIp || parsed.hostname,
            servername: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'GET',
            headers: {
                host: parsed.hostname,
                'user-agent': 'Mozilla/5.0 (compatible; SyncoLinkPreview/1.0; +https://synco.app)',
                accept: 'image/*'
            },
            timeout: FETCH_TIMEOUT_MS
        }, (res) => {
            const status = res.statusCode || 0;

            if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                if (redirectsLeft <= 0) {
                    settle({ ok: false, error: 'Trop de redirections.' });
                    return;
                }
                let redirectUrl: string;
                try {
                    redirectUrl = new URL(res.headers.location, parsed).toString();
                } catch {
                    settle({ ok: false, error: 'Redirection invalide.' });
                    return;
                }
                if (settled) return;
                settled = true;
                clearTimeout(deadline);
                resolve(fetchLinkPreviewImage(redirectUrl, redirectsLeft - 1));
                return;
            }

            if (status < 200 || status >= 300) {
                res.resume();
                settle({ ok: false, error: `Le serveur a répondu ${status}.` });
                return;
            }

            // Filtre précoce sur l'en-tête déclaré, pour ne pas télécharger un
            // corps de réponse évidemment non-image — mais jamais l'autorité
            // finale : voir detectImageContentType(), seule source de vérité
            // sur le Content-Type qu'on renverra, pour ne jamais faire
            // confiance au serveur distant sur ce point (une image/svg+xml
            // peut embarquer un <script> exécuté si quelqu'un navigue
            // directement vers cette URL proxyée, servie depuis notre
            // origine — cf. revue de sécurité).
            const declaredContentType = res.headers['content-type'] || '';
            if (!declaredContentType.startsWith('image/')) {
                res.resume();
                settle({ ok: false, error: 'Cette ressource n\'est pas une image.' });
                return;
            }

            const chunks: Buffer[] = [];
            let total = 0;
            let aborted = false;

            res.on('data', (chunk: Buffer) => {
                if (aborted) return;
                total += chunk.length;
                if (total > MAX_BODY_BYTES) {
                    aborted = true;
                    req.destroy();
                    settle({ ok: false, error: 'Image trop volumineuse.' });
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                if (aborted) return;
                const body = Buffer.concat(chunks);
                const contentType = detectImageContentType(body);
                if (!contentType) {
                    settle({ ok: false, error: 'Format d\'image non supporté.' });
                    return;
                }
                settle({ ok: true, body, contentType });
            });
            res.on('error', () => {
                if (!aborted) settle({ ok: false, error: 'Erreur réseau pendant le téléchargement.' });
            });
        });

        const deadline = setTimeout(() => {
            req.destroy();
            settle({ ok: false, error: 'Délai maximal dépassé pour cette image.' });
        }, TOTAL_TIMEOUT_MS);

        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (err) => settle({ ok: false, error: err instanceof Error ? err.message : 'Erreur réseau.' }));
        req.end();
    });
}
