import { describe, expect, test } from 'bun:test';
import { createPrivateKey, createPublicKey, verify } from 'crypto';
import vectors from './testdata/cdn-ticket-vectors.json' with { type: 'json' };
import { downloadTicketTtl, DOWNLOAD_TICKET_TTL_SECS, isValidGeometry, MAX_PARTS, MIN_PART_SIZE, signClaims, type DownloadClaims, type UploadClaims } from './cdnTickets.js';

/**
 * Vecteurs partagés avec synco_cdn (copie de synco_cdn/tests/vectors/tickets.json,
 * générés par generate.mjs avec la graine 0x2a). Ed25519 étant déterministe,
 * signer le même contenu avec la même clé doit redonner exactement le même
 * ticket : c'est la garantie que le CDN acceptera ceux de l'API.
 */

const SEED = Buffer.alloc(32, 0x2a);
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, SEED]), format: 'der', type: 'pkcs8' });
const KID = 'vec-1';

const decodeClaims = (token: string) => JSON.parse(Buffer.from(token.split('.')[2], 'base64url').toString('utf8'));

describe('tickets CDN', () => {
    test('la clé de test est celle des vecteurs', () => {
        expect(createPublicKey(key).export({ format: 'jwk' }).x).toBe(vectors.public_keys[KID]);
    });

    const valid = vectors.cases.filter((c) => c.expect === 'ok');

    test.each(valid.map((c) => [c.name, c.token]))('%s : signature identique au vecteur', (_name, token) => {
        const claims = decodeClaims(token) as UploadClaims | DownloadClaims;
        expect(signClaims(claims, key, KID)).toBe(token);
    });

    test('la signature couvre le préfixe de domaine', () => {
        const token = signClaims(decodeClaims(valid[0].token), key, KID);
        const [prefix, kid, payload, signature] = token.split('.');
        const publicKey = createPublicKey(key);
        const signed = Buffer.from(`${prefix}.${kid}.${payload}`);
        expect(verify(null, Buffer.concat([Buffer.from('synco-cdn-ticket\0', 'latin1'), signed]), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
        expect(verify(null, signed, publicKey, Buffer.from(signature, 'base64url'))).toBe(false);
    });

    test('durée d\'un ticket de téléchargement : 15 min par défaut, plus courte sur demande, jamais plus longue', () => {
        expect(downloadTicketTtl()).toBe(DOWNLOAD_TICKET_TTL_SECS);
        expect(downloadTicketTtl(60)).toBe(60);
        expect(downloadTicketTtl(DOWNLOAD_TICKET_TTL_SECS + 1)).toBe(DOWNLOAD_TICKET_TTL_SECS);
        expect(downloadTicketTtl(0)).toBe(1);
        expect(downloadTicketTtl(Number.NaN)).toBe(DOWNLOAD_TICKET_TTL_SECS);
    });

    test('géométrie : mêmes bornes que le CDN', () => {
        const max = vectors.policy.max_file_bytes;
        expect(isValidGeometry(1_073_741_840, 4_194_320, max)).toBe(true);
        expect(isValidGeometry(0, MIN_PART_SIZE, max)).toBe(true);
        expect(isValidGeometry(1000, 1024, max)).toBe(false); // part trop petite
        expect(isValidGeometry(11 * 1024 ** 3, 4_194_320, max)).toBe(false); // fichier trop gros
        expect(isValidGeometry(MIN_PART_SIZE * (MAX_PARTS + 1), MIN_PART_SIZE, Number.MAX_SAFE_INTEGER)).toBe(false);
        expect(isValidGeometry(-1, MIN_PART_SIZE, max)).toBe(false);
        expect(isValidGeometry(1.5, MIN_PART_SIZE, max)).toBe(false);
    });
});
