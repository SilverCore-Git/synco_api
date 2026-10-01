import crypto from 'node:crypto';

// Chiffrement au repos des tokens OAuth Google (access + refresh token).
// Clé dédiée, distincte de SYNCO_WEBHOOK_MASTER_KEY : un refresh token Google
// donne accès au compte Google externe de l'utilisateur (calendrier, et selon
// les scopes accordés potentiellement plus) — c'est un secret de nature
// différente d'un token webhook interne à Synco, on ne veut pas qu'une
// compromission de l'un entraîne l'autre.

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const KEY_LENGTH = 32;

const MASTER_KEY = process.env.SYNCO_GOOGLE_OAUTH_MASTER_KEY || '';

// `import.meta.url === file://${process.argv[1]}` breaks once this file is
// bundled with the rest of the app (bun build): every module then shares
// the single bundle's import.meta.url, so the comparison is always true in
// production — it both reprints a throwaway key on every boot AND silently
// disables the fail-fast below for a missing/invalid real key. Comparing
// against this file's own name survives bundling: only `bun run
// src/utils/googleCalendarCrypto.ts` (never the bundled dist/index.js)
// matches it. (cf. src/utils/webhookCrypto.ts, same bug)
const isDirectRun = process.argv[1]?.endsWith('googleCalendarCrypto.ts') ?? false;

if (!isDirectRun && (!MASTER_KEY || MASTER_KEY.length < 44)) {
    throw new Error(
        'SYNCO_GOOGLE_OAUTH_MASTER_KEY must be set (min 44 base64 chars / 32 bytes) — ' +
        'generate with: bun run src/utils/googleCalendarCrypto.ts — see .env.example'
    );
}

export interface EncryptedSecret {
    ciphertext: string;
    iv: string;
    tag: string;
}

export function encryptOAuthSecret(plaintext: string): EncryptedSecret {
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, Buffer.from(MASTER_KEY, 'base64'), iv);

    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]).toString('base64');
    const tag = cipher.getAuthTag().toString('base64');

    // tag et ciphertext concaténés dans un seul champ base64 (ciphertext||tag)
    // pour rester sur le même nombre de colonnes que webhookCrypto.encryptPrivateKey.
    return { ciphertext: `${ciphertext}.${tag}`, iv: iv.toString('base64'), tag };
}

export function decryptOAuthSecret(encrypted: string, iv: string): string {
    const [ciphertext, tag] = encrypted.split('.');
    if (!ciphertext || !tag) {
        throw new Error('Format de secret OAuth chiffré invalide.');
    }

    const decipher = crypto.createDecipheriv(ALGORITHM, Buffer.from(MASTER_KEY, 'base64'), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));

    return Buffer.concat([
        decipher.update(Buffer.from(ciphertext, 'base64')),
        decipher.final()
    ]).toString('utf8');
}

// Secret webhook opaque (jamais transmis par Google) vérifié en constant-time
// sur chaque notification push reçue pour cette connexion.
export function generateWebhookToken(): string {
    return crypto.randomBytes(32).toString('base64url');
}

export function generateMasterKey(): string {
    return crypto.randomBytes(KEY_LENGTH).toString('base64');
}

export async function main() {
    console.log('Clé maître générée (à mettre dans SYNCO_GOOGLE_OAUTH_MASTER_KEY):');
    console.log(generateMasterKey());
}

if (isDirectRun) {
    main().catch(console.error);
}
