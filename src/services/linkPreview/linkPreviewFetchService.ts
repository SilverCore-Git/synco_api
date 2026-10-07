// Récupération SSRF-safe du <head> d'une page pour en extraire les balises
// Open Graph — même schéma que icsFetchService.ts (IP épinglée, redirections
// revalidées, taille et délai plafonnés) : un lien collé dans un message est
// une URL tierce arbitraire, donc tout aussi sensible côté SSRF qu'un flux ICS.
import https from 'https';
import http from 'http';
import { URL } from 'url';
import { validateLinkPreviewUrl } from '@/utils/ssrfGuard.js';
import { extractOpenGraphTags, type LinkPreviewData } from './openGraphParser.js';

const MAX_REDIRECTS = 3;
// Les balises OG sont dans <head>, donc tôt dans le document : pas besoin de
// lire la page entière, et ça borne le risque d'une réponse volontairement énorme.
const MAX_BODY_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 6_000;
// Délai TOTAL indépendant de l'activité socket — cf. commentaire équivalent
// dans icsFetchService.ts (un flux qui "goutte" ne déclenche jamais `timeout`).
const TOTAL_TIMEOUT_MS = 8_000;

export interface LinkPreviewFetchResult {
    ok: boolean;
    preview?: LinkPreviewData;
    error?: string;
}

export async function fetchLinkPreview(urlString: string, redirectsLeft: number = MAX_REDIRECTS): Promise<LinkPreviewFetchResult> {
    const check = await validateLinkPreviewUrl(urlString);
    if (!check.safe) return { ok: false, error: check.error || 'Lien refusé.' };

    let parsed: URL;
    try {
        parsed = new URL(urlString);
    } catch {
        return { ok: false, error: 'URL invalide.' };
    }

    return new Promise<LinkPreviewFetchResult>((resolve) => {
        let settled = false;
        const settle = (result: LinkPreviewFetchResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve(result);
        };

        const client = parsed.protocol === 'https:' ? https : http;
        const req = client.request({
            // Épingle la connexion sur l'IP déjà validée par validateLinkPreviewUrl
            // — sinon une résolution DNS distincte à cet instant pourrait rebinder
            // vers une adresse privée entre le check et la requête (TOCTOU).
            hostname: check.resolvedIp || parsed.hostname,
            servername: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'GET',
            headers: {
                host: parsed.hostname,
                'user-agent': 'Mozilla/5.0 (compatible; SyncoLinkPreview/1.0; +https://synco.app)',
                accept: 'text/html,application/xhtml+xml'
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
                // Revalidation SSRF complète sur la cible de redirection — une URL
                // initiale sûre peut rediriger vers une adresse interne.
                if (settled) return;
                settled = true;
                clearTimeout(deadline);
                resolve(fetchLinkPreview(redirectUrl, redirectsLeft - 1));
                return;
            }

            if (status < 200 || status >= 300) {
                res.resume();
                settle({ ok: false, error: `Le serveur a répondu ${status}.` });
                return;
            }

            const contentType = res.headers['content-type'] || '';
            if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
                res.resume();
                settle({ ok: false, error: 'Ce lien ne pointe pas vers une page HTML.' });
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
                    // On a déjà de quoi parser (les balises OG sont en tête de
                    // document) : on tente l'extraction sur ce qu'on a reçu plutôt
                    // que d'échouer bêtement sur une page légitime mais volumineuse.
                    settle({ ok: true, preview: extractOpenGraphTags(Buffer.concat(chunks).toString('utf-8'), parsed.toString()) });
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                if (aborted) return;
                settle({ ok: true, preview: extractOpenGraphTags(Buffer.concat(chunks).toString('utf-8'), parsed.toString()) });
            });
            res.on('error', () => {
                if (!aborted) settle({ ok: false, error: 'Erreur réseau pendant le téléchargement.' });
            });
        });

        const deadline = setTimeout(() => {
            req.destroy();
            settle({ ok: false, error: 'Délai maximal dépassé pour cette page.' });
        }, TOTAL_TIMEOUT_MS);

        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (err) => settle({ ok: false, error: err instanceof Error ? err.message : 'Erreur réseau.' }));
        req.end();
    });
}
