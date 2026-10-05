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
// `timeout` sur http.request est un délai d'INACTIVITÉ de socket : un
// serveur qui envoie un octet toutes les 14s n'est jamais coupé, et le
// plafond de taille laisse ~70 000 octets × 14s, soit des semaines pour une
// seule requête (audit QI9). Un délai TOTAL, indépendant de l'activité,
// borne réellement la durée de chaque fetch.
const TOTAL_TIMEOUT_MS = 30_000;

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
        let settled = false;
        const settle = (result: IcsFetchResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve(result);
        };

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
                // Revalidation SSRF complète sur la cible de redirection — une
                // URL initiale sûre peut rediriger vers une adresse interne.
                // Le délai total de CETTE tentative s'arrête ici ; le fetch
                // suivi applique le sien, pour MAX_REDIRECTS tentatives.
                if (settled) return;
                settled = true;
                clearTimeout(deadline);
                resolve(fetchIcsText(redirectUrl, redirectsLeft - 1));
                return;
            }

            if (status < 200 || status >= 300) {
                res.resume();
                settle({ ok: false, error: `Le serveur a répondu ${status}.` });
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
                    settle({ ok: false, error: 'Le flux ICS dépasse la taille maximale autorisée.' });
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                if (aborted) return;
                settle({ ok: true, text: Buffer.concat(chunks).toString('utf-8') });
            });
            res.on('error', () => {
                if (!aborted) settle({ ok: false, error: 'Erreur réseau pendant le téléchargement.' });
            });
        });

        // Délai total, indépendant de toute activité socket (cf. commentaire
        // sur TOTAL_TIMEOUT_MS) : un flux qui envoie un octet de temps en
        // temps ne déclenche jamais `timeout` mais est coupé ici.
        const deadline = setTimeout(() => {
            req.destroy();
            settle({ ok: false, error: 'Délai maximal dépassé pour ce flux ICS.' });
        }, TOTAL_TIMEOUT_MS);

        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (err) => settle({ ok: false, error: err instanceof Error ? err.message : 'Erreur réseau.' }));
        req.end();
    });
}
