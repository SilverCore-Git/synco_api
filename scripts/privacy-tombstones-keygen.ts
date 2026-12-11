/**
 * Génère la paire Ed25519 de la liste signée des tombstones (R2).
 *
 *   bun run privacy:tombstones-keygen
 *
 * Affiche la clé privée (à mettre dans PRIVACY_TOMBSTONES_SIGNING_KEY de synco_api, jamais
 * committée) et la clé publique (KEYGUARD_TOMBSTONES_PUBLIC_KEY de synco_keyguard).
 */

import { generateKeyPairSync } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
console.log(`PRIVACY_TOMBSTONES_SIGNING_KEY=${privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')}`);
console.log(`KEYGUARD_TOMBSTONES_PUBLIC_KEY=${publicKey.export({ format: 'der', type: 'spki' }).toString('base64')}`);
