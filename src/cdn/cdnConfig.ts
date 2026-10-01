import { createPrivateKey, type KeyObject } from 'crypto';
import { readFileSync } from 'fs';

/**
 * Configuration du CDN (synco_cdn), lue une seule fois au démarrage.
 *
 * Tous les fichiers passent par le CDN : sans configuration complète,
 * l'API refuse de démarrer plutôt que de servir un module Fichiers cassé.
 *
 * | Variable                      | Exemple                                  |
 * |-------------------------------|------------------------------------------|
 * | CDN_URL                       | https://cdn.synco.one                    |
 * | CDN_INTERNAL_URL              | http://127.0.0.1:9101                    |
 * | CDN_INTERNAL_SECRET(_FILE)    | 64 caractères hex (secret partagé HMAC)  |
 * | CDN_TICKET_KID                | 2026-10                                  |
 * | CDN_TICKET_PRIVATE_KEY(_FILE) | PEM Ed25519 (PKCS#8)                     |
 * | CDN_CALLBACK_LISTEN           | 172.17.0.1:9002 (écouteur des rappels)   |
 * | CDN_MAX_FILE_BYTES            | 10737418240 (≤ limits.max_file_bytes du CDN) |
 * | FM_DATA_DIR                   | répertoire des blobs, partagé avec le CDN |
 */

export interface CdnConfig {
    /** URL publique du CDN, renvoyée aux clients. */
    publicUrl: string;
    /** Écouteur interne du CDN (révocations, annulations). */
    internalUrl: string;
    /** Secret HMAC partagé, dans les deux sens. */
    internalSecret: Buffer;
    ticketKid: string;
    ticketKey: KeyObject;
    callbackHost: string;
    callbackPort: number;
    maxFileBytes: number;
    storageDir: string;
}

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 ** 3;
const MIN_SECRET_BYTES = 32;

/** Valeur directe, ou contenu du fichier désigné par `<NOM>_FILE`. */
function readSecret(env: NodeJS.ProcessEnv, name: string): string | undefined {
    const file = env[`${name}_FILE`];
    if (file) return readFileSync(file, 'utf8').trim();
    // Un PEM sur une seule ligne dans un .env porte des « \n » littéraux.
    return env[name]?.replace(/\\n/g, '\n').trim() || undefined;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} doit être défini (cf. .env.example, section CDN)`);
    return value;
}

function parseUrl(name: string, value: string): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new Error(`${name} : URL invalide`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error(`${name} : http(s) attendu`);
    }
    return url.origin;
}

function parseListen(value: string): { host: string; port: number } {
    const match = /^(.+):(\d{1,5})$/.exec(value);
    const port = match ? Number(match[2]) : NaN;
    if (!match || port < 1 || port > 65535) {
        throw new Error('CDN_CALLBACK_LISTEN : hôte:port attendu (ex. 172.17.0.1:9002)');
    }
    // [::1]:9002 → ::1
    return { host: match[1].replace(/^\[(.*)\]$/, '$1'), port };
}

export function loadCdnConfig(env: NodeJS.ProcessEnv = process.env): CdnConfig {
    const secretHex = readSecret(env, 'CDN_INTERNAL_SECRET');
    if (!secretHex) throw new Error('CDN_INTERNAL_SECRET (ou CDN_INTERNAL_SECRET_FILE) doit être défini');
    if (!/^(?:[0-9a-fA-F]{2})+$/.test(secretHex) || secretHex.length / 2 < MIN_SECRET_BYTES) {
        throw new Error(`CDN_INTERNAL_SECRET : au moins ${MIN_SECRET_BYTES} octets en hexadécimal`);
    }

    const pem = readSecret(env, 'CDN_TICKET_PRIVATE_KEY');
    if (!pem) throw new Error('CDN_TICKET_PRIVATE_KEY (ou CDN_TICKET_PRIVATE_KEY_FILE) doit être défini');
    let ticketKey: KeyObject;
    try {
        ticketKey = createPrivateKey(pem);
    } catch {
        throw new Error('CDN_TICKET_PRIVATE_KEY : clé PEM illisible');
    }
    if (ticketKey.asymmetricKeyType !== 'ed25519') {
        throw new Error('CDN_TICKET_PRIVATE_KEY : une clé Ed25519 est requise');
    }

    const ticketKid = required(env, 'CDN_TICKET_KID');
    // Même contrainte que le CDN : le kid est un segment du ticket.
    if (!/^[a-z0-9-]{1,32}$/.test(ticketKid)) {
        throw new Error('CDN_TICKET_KID : 1 à 32 caractères [a-z0-9-]');
    }

    const maxFileBytes = env.CDN_MAX_FILE_BYTES ? Number(env.CDN_MAX_FILE_BYTES) : DEFAULT_MAX_FILE_BYTES;
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) {
        throw new Error('CDN_MAX_FILE_BYTES : entier positif attendu');
    }

    const { host: callbackHost, port: callbackPort } = parseListen(env.CDN_CALLBACK_LISTEN?.trim() || '127.0.0.1:9002');

    return {
        publicUrl: parseUrl('CDN_URL', required(env, 'CDN_URL')),
        internalUrl: parseUrl('CDN_INTERNAL_URL', required(env, 'CDN_INTERNAL_URL')),
        internalSecret: Buffer.from(secretHex, 'hex'),
        ticketKid,
        ticketKey,
        callbackHost,
        callbackPort,
        maxFileBytes,
        storageDir: env.FM_DATA_DIR?.trim() || './storage',
    };
}

let cached: CdnConfig | undefined;

/** Configuration chargée paresseusement (les tests posent l'env avant). */
export function cdnConfig(): CdnConfig {
    cached ??= loadCdnConfig();
    return cached;
}

/** Relit l'environnement (tests : tous les fichiers partagent un processus). */
export function reloadCdnConfig(): CdnConfig {
    cached = loadCdnConfig();
    return cached;
}
