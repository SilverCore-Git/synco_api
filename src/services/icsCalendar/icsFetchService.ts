// Récupération SSRF-safe du texte brut d'un flux ICS — utilisé à la fois à la
// souscription (POST .../ics/url) et à chaque resync périodique
// (icsCalendarSync.ts). Ne délègue jamais la résolution réseau à node-ical :
// on récupère le texte nous-mêmes (IP épinglée, redirections revalidées,
// taille plafonnée) puis on le passe à `ical.sync.parseICS`, qui ne fait
// plus que du parsing en mémoire.
import https from 'https';
import http from 'http';
import { URL } from 'url';
import { validateExternalCalendarUrl } from '@/utils/ssrfGuard.js';

const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 Mo — largement suffisant pour un flux ICS
const FETCH_TIMEOUT_MS = 15_000;

export interface IcsFetchResult {
    ok: boolean;
    text?: string;
    error?: string;
}

export async function fetchIcsText(urlString: string, redirectsLeft: number = MAX_REDIRECTS): Promise<IcsFetchResult> {
    const check = await validateExternalCalendarUrl(urlString);
    if (!check.safe) return { ok: false, error: check.error || 'URL de calendrier refusée.' };

    let parsed: URL;
    try {
        parsed = new URL(urlString);
    } catch {
        return { ok: false, error: 'URL invalide.' };
    }

    return new Promise<IcsFetchResult>((resolve) => {
        const client = parsed.protocol === 'https:' ? https : http;
        const req = client.request({
            // Épingle la connexion sur l'IP déjà validée par validateExternalCalendarUrl
            // — sans ça, une résolution DNS distincte à cet instant pourrait
            // rebinder vers une adresse privée entre le check et la requête (TOCTOU).
            hostname: check.resolvedIp || parsed.hostname,
            servername: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'GET',
            headers: {
                host: parsed.hostname,
                'user-agent': 'Synco-Agenda/1.0 (+ics-sync)',
                accept: 'text/calendar, text/plain, */*'
            },
            timeout: FETCH_TIMEOUT_MS
        }, (res) => {
            const status = res.statusCode || 0;

            if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                if (redirectsLeft <= 0) {
                    resolve({ ok: false, error: 'Trop de redirections.' });
                    return;
                }
                let redirectUrl: string;
                try {
                    redirectUrl = new URL(res.headers.location, parsed).toString();
                } catch {
                    resolve({ ok: false, error: 'Redirection invalide.' });
                    return;
                }
                // Revalidation SSRF complète sur la cible de redirection — une
                // URL initiale sûre peut rediriger vers une adresse interne.
                resolve(fetchIcsText(redirectUrl, redirectsLeft - 1));
                return;
            }

            if (status < 200 || status >= 300) {
                res.resume();
                resolve({ ok: false, error: `Le serveur a répondu ${status}.` });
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
                    resolve({ ok: false, error: 'Le flux ICS dépasse la taille maximale autorisée.' });
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                if (aborted) return;
                resolve({ ok: true, text: Buffer.concat(chunks).toString('utf-8') });
            });
            res.on('error', () => {
                if (!aborted) resolve({ ok: false, error: 'Erreur réseau pendant le téléchargement.' });
            });
        });

        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (err) => resolve({ ok: false, error: err instanceof Error ? err.message : 'Erreur réseau.' }));
        req.end();
    });
}
