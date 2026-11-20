import { createPrivateKey, createPublicKey, type KeyObject } from 'crypto';
import { readFileSync } from 'fs';

/**
 * Configuration des tickets IA (synco_ai_runtime/docs/plan/02-tickets.md §2, §7), sur le modèle de
 * `src/cdn/cdnConfig.ts`. Clé Ed25519 PROPRE aux tickets IA, distincte de celle du CDN.
 *
 * | Variable                          | Rôle                                                              |
 * |-----------------------------------|-------------------------------------------------------------------|
 * | AI_TICKET_PRIVATE_KEY(_FILE)      | PEM Ed25519 (PKCS#8) qui signe srt1 et sgt1                        |
 * | AI_TICKET_KID                     | kid courant, ^[a-z0-9-]{1,32}$                                     |
 * | AI_TICKET_PREVIOUS_PUBLIC_KEYS    | (rotation) `kid=clé_b64u,…` : anciennes clés encore publiées       |
 * | AI_TICKET_NEXT_PUBLIC_KEYS        | (rotation) `kid=clé_b64u,…` : prochaines clés, publiées d'avance   |
 *
 * Aucune des deux variables principales définie → module runtime DÉSACTIVÉ (`null`) : toutes les
 * routes de la refonte répondent `503 runtime_disabled`. Une configuration partielle ou invalide est
 * une erreur explicite (démarrage refusé), jamais une désactivation silencieuse.
 *
 * Rotation (02 §7) : 1. publier la nouvelle clé dans AI_TICKET_NEXT_PUBLIC_KEYS ; 2. au moins 10 min
 * plus tard, en faire la clé courante et déplacer l'ancienne dans AI_TICKET_PREVIOUS_PUBLIC_KEYS ;
 * 3. retirer l'ancienne après 15 min (durée maximale d'un ticket).
 */

export const AI_TICKET_KID_PATTERN = /^[a-z0-9-]{1,32}$/;

export interface AiRuntimeConfig {
    ticketKid: string;
    ticketKey: KeyObject;
    /** Clés publiées par GET /api/ai/ticket-keys : kid → b64u des 32 octets bruts (courante incluse). */
    publishedKeys: Readonly<Record<string, string>>;
}

function readSecret(env: NodeJS.ProcessEnv, name: string): string | undefined {
    const file = env[`${name}_FILE`]?.trim();
    if (file) return readFileSync(file, 'utf8').trim();
    return env[name]?.replace(/\\n/g, '\n').trim() || undefined;
}

/** b64u des 32 octets bruts d'une clé publique Ed25519. */
export function ed25519PublicKeyB64u(key: KeyObject): string {
    const jwk = createPublicKey(key).export({ format: 'jwk' });
    if (typeof jwk.x !== 'string') throw new Error('clé Ed25519 sans composante x');
    return jwk.x;
}

const B64U_32 = /^[A-Za-z0-9_-]{43}$/;

function parsePublishedList(name: string, value: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!value?.trim()) return out;
    for (const item of value.split(',').map(s => s.trim()).filter(Boolean)) {
        const eq = item.indexOf('=');
        const kid = eq > 0 ? item.slice(0, eq) : '';
        const pub = eq > 0 ? item.slice(eq + 1) : '';
        if (!AI_TICKET_KID_PATTERN.test(kid) || !B64U_32.test(pub) || Buffer.from(pub, 'base64url').toString('base64url') !== pub) {
            throw new Error(`${name} : liste « kid=clé_b64u » attendue (clé publique Ed25519 de 32 octets)`);
        }
        out[kid] = pub;
    }
    return out;
}

export function loadAiRuntimeConfig(env: NodeJS.ProcessEnv = process.env): AiRuntimeConfig | null {
    const pem = readSecret(env, 'AI_TICKET_PRIVATE_KEY');
    const kid = env.AI_TICKET_KID?.trim();
    if (!pem && !kid) return null;
    if (!pem) throw new Error('AI_TICKET_PRIVATE_KEY (ou AI_TICKET_PRIVATE_KEY_FILE) doit être défini avec AI_TICKET_KID');
    if (!kid) throw new Error('AI_TICKET_KID doit être défini avec AI_TICKET_PRIVATE_KEY');
    if (!AI_TICKET_KID_PATTERN.test(kid)) throw new Error('AI_TICKET_KID : 1 à 32 caractères [a-z0-9-]');

    let ticketKey: KeyObject;
    try {
        ticketKey = createPrivateKey(pem);
    } catch {
        throw new Error('AI_TICKET_PRIVATE_KEY : clé PEM illisible');
    }
    if (ticketKey.asymmetricKeyType !== 'ed25519') throw new Error('AI_TICKET_PRIVATE_KEY : une clé Ed25519 est requise');

    const previous = parsePublishedList('AI_TICKET_PREVIOUS_PUBLIC_KEYS', env.AI_TICKET_PREVIOUS_PUBLIC_KEYS);
    const next = parsePublishedList('AI_TICKET_NEXT_PUBLIC_KEYS', env.AI_TICKET_NEXT_PUBLIC_KEYS);
    for (const [k, v] of Object.entries(previous)) {
        if (next[k] !== undefined && next[k] !== v) throw new Error(`AI_TICKET_*_PUBLIC_KEYS : le kid « ${k} » désigne deux clés différentes`);
    }
    const current = ed25519PublicKeyB64u(ticketKey);
    // Clé propre aux tickets IA (02 §2) : jamais la clé des tickets CDN, même avec des domaines distincts.
    const cdnPem = readSecret(env, 'CDN_TICKET_PRIVATE_KEY');
    if (cdnPem) {
        let cdnPublic: string | null = null;
        try {
            cdnPublic = ed25519PublicKeyB64u(createPrivateKey(cdnPem));
        } catch {
            cdnPublic = null; // clé CDN illisible : signalée par cdnConfig, pas ici
        }
        if (cdnPublic && (cdnPublic === current || Object.values({ ...previous, ...next }).includes(cdnPublic))) {
            throw new Error('AI_TICKET_PRIVATE_KEY : doit être distincte de CDN_TICKET_PRIVATE_KEY');
        }
    }
    for (const [k, v] of Object.entries({ ...previous, ...next })) {
        if (k === kid && v !== current) throw new Error(`AI_TICKET_*_PUBLIC_KEYS : le kid courant « ${kid} » désigne une autre clé`);
    }
    return { ticketKid: kid, ticketKey, publishedKeys: Object.freeze({ ...previous, ...next, [kid]: current }) };
}

let cached: AiRuntimeConfig | null | undefined;

/** Configuration chargée paresseusement ; `null` = module runtime désactivé. */
export function aiRuntimeConfig(): AiRuntimeConfig | null {
    if (cached === undefined) cached = loadAiRuntimeConfig();
    return cached;
}

/** Relit l'environnement (tests : tous les fichiers partagent un processus). */
export function reloadAiRuntimeConfig(env: NodeJS.ProcessEnv = process.env): AiRuntimeConfig | null {
    cached = loadAiRuntimeConfig(env);
    return cached;
}

export const isAiRuntimeEnabled = (): boolean => aiRuntimeConfig() !== null;

/**
 * Développement seulement (00 §6 Q12 = A, L03c) : `AI_RUNTIME_ALLOW_DEV_HTTP_URL=true` laisse l'API
 * accepter un certificat dont l'URL est `http://localhost:<port>` ou `http://127.0.0.1:<port>`
 * (`UrlPolicy::DevelopmentHttp` de la crate). Désactivé par défaut, et actif SEULEMENT si
 * `NODE_ENV=development` strictement (convention du dépôt : index.ts, pinSecurityService.ts) ; toute
 * autre valeur, absence comprise, l'ignore. Les clients ne l'acceptent que si leur propre build le permet.
 */
export function isRuntimeDevHttpUrlAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.AI_RUNTIME_ALLOW_DEV_HTTP_URL?.trim() === 'true' && env.NODE_ENV === 'development';
}
