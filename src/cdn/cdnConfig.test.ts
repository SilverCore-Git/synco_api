import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'crypto';
import { loadCdnConfig } from './cdnConfig.js';

const ed25519Pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

const base = {
    CDN_URL: 'https://cdn.synco.one',
    CDN_INTERNAL_URL: 'http://127.0.0.1:9101',
    CDN_INTERNAL_SECRET: 'ab'.repeat(32),
    CDN_TICKET_KID: '2026-10',
    CDN_TICKET_PRIVATE_KEY: ed25519Pem,
};

describe('configuration CDN', () => {
    test('configuration complète', () => {
        const config = loadCdnConfig({ ...base, CDN_CALLBACK_LISTEN: '172.17.0.1:9002' });
        expect(config.publicUrl).toBe('https://cdn.synco.one');
        expect(config.internalSecret.length).toBe(32);
        expect(config.callbackHost).toBe('172.17.0.1');
        expect(config.callbackPort).toBe(9002);
        expect(config.maxFileBytes).toBe(10 * 1024 ** 3);
    });

    test('PEM sur une ligne avec des \\n littéraux (.env)', () => {
        const config = loadCdnConfig({ ...base, CDN_TICKET_PRIVATE_KEY: ed25519Pem.replace(/\n/g, '\\n') });
        expect(config.ticketKey.asymmetricKeyType).toBe('ed25519');
    });

    test('refus explicites', () => {
        const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
        expect(() => loadCdnConfig({ ...base, CDN_URL: '' })).toThrow('CDN_URL');
        expect(() => loadCdnConfig({ ...base, CDN_INTERNAL_SECRET: 'abcd' })).toThrow('32 octets');
        expect(() => loadCdnConfig({ ...base, CDN_TICKET_PRIVATE_KEY: rsa })).toThrow('Ed25519');
        expect(() => loadCdnConfig({ ...base, CDN_TICKET_KID: 'Bad.Kid' })).toThrow('CDN_TICKET_KID');
        expect(() => loadCdnConfig({ ...base, CDN_CALLBACK_LISTEN: '9002' })).toThrow('CDN_CALLBACK_LISTEN');
        expect(() => loadCdnConfig({ ...base, CDN_URL: 'ftp://x' })).toThrow('http(s)');
    });
});
