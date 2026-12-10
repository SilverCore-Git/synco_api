import { describe, expect, test } from 'bun:test';
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from 'crypto';
import { signClaims as signCdnClaims } from '@/cdn/cdnTickets.js';
import { loadAiRuntimeConfig } from './runtimeConfig.js';
import { canonicalRuntimeUrl, parseEcPublicJwk, runtimeFingerprint } from './runtimeFormats.js';
import {
    AI_TICKET_DOMAINS,
    signAiTicket,
    verifyAiTicket,
    type GatewayTicketClaims,
    type RuntimeTicketClaims,
} from './runtimeTickets.js';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const seedKey = (byte: number) => createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.alloc(32, byte)]), format: 'der', type: 'pkcs8' });

// Exemple de la spécification (docs/plan/02 §9, exemples/exemples.json « tickets ») : graine 0x2b, kid ai-2026-11.
const SPEC_KEY = seedKey(0x2b);
const SPEC_PUB = 'RQigeqlBcH8-stuUyIl6gLLBGXR2tt4hOsJz332GxP8';
const SPEC_SRT_CLAIMS: RuntimeTicketClaims = {
    op: 'connect', sub: '66666666-7777-4888-9999-aaaaaaaaaaaa', org: 'cm3orgexample0000000000001',
    rt: '7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f', conv: '0f0e0d0c-0b0a-4908-8706-050403020100', iat: 1795000290, exp: 1795000590,
};
const SPEC_SRT = 'srt1.ai-2026-11.eyJvcCI6ImNvbm5lY3QiLCJzdWIiOiI2NjY2NjY2Ni03Nzc3LTQ4ODgtOTk5OS1hYWFhYWFhYWFhYWEiLCJvcmciOiJjbTNvcmdleGFtcGxlMDAwMDAwMDAwMDAwMSIsInJ0IjoiN2QzZjJjMWUtOGE0Yi00YzZkLTllMGYtMWEyYjNjNGQ1ZTZmIiwiY29udiI6IjBmMGUwZDBjLTBiMGEtNDkwOC04NzA2LTA1MDQwMzAyMDEwMCIsImlhdCI6MTc5NTAwMDI5MCwiZXhwIjoxNzk1MDAwNTkwfQ.CQVERsruVeM6rlrpaogw9bxwPboOt8sPU1mir3x6yYjoYjPY-z9zCDvAV8uqAkBDrM3Wkjjzasb8pmPWIm89Cw';
const SPEC_SGT_CLAIMS: GatewayTicketClaims = {
    op: 'llm', sub: '66666666-7777-4888-9999-aaaaaaaaaaaa', org: 'cm3orgexample0000000000001',
    gw: 'https://gateway.example.com', iat: 1795000290, exp: 1795000590,
};
const SPEC_SGT = 'sgt1.ai-2026-11.eyJvcCI6ImxsbSIsInN1YiI6IjY2NjY2NjY2LTc3NzctNDg4OC05OTk5LWFhYWFhYWFhYWFhYSIsIm9yZyI6ImNtM29yZ2V4YW1wbGUwMDAwMDAwMDAwMDAxIiwiZ3ciOiJodHRwczovL2dhdGV3YXkuZXhhbXBsZS5jb20iLCJpYXQiOjE3OTUwMDAyOTAsImV4cCI6MTc5NTAwMDU5MH0.zpoFbxbPL4Y14sRgMrQ3696WmLvXt04yvxngaHj44Re9hEU9pj2Ls3gi3tEedjCqCSNEUfhXfWLEY5kstfuqAQ';

describe('tickets IA : conformité à la spécification', () => {
    test('la clé de démonstration est celle de 02 §7', () => {
        expect(createPublicKey(SPEC_KEY).export({ format: 'jwk' }).x).toBe(SPEC_PUB);
    });

    test('srt1 identique à l\'exemple de 02 §9 (octet près)', () => {
        expect(signAiTicket('srt1', SPEC_SRT_CLAIMS, SPEC_KEY, 'ai-2026-11')).toBe(SPEC_SRT);
    });

    test('sgt1 identique à exemples.json', () => {
        expect(signAiTicket('sgt1', SPEC_SGT_CLAIMS, SPEC_KEY, 'ai-2026-11')).toBe(SPEC_SGT);
    });

    test('la signature couvre le domaine : sans lui, ou avec un autre, elle ne vérifie pas', () => {
        const [p, k, c, s] = SPEC_SRT.split('.') as [string, string, string, string];
        const signed = Buffer.from(`${p}.${k}.${c}`);
        const sig = Buffer.from(s, 'base64url');
        const pub = createPublicKey(SPEC_KEY);
        expect(verify(null, Buffer.concat([Buffer.from(AI_TICKET_DOMAINS.srt1, 'latin1'), signed]), pub, sig)).toBe(true);
        expect(verify(null, signed, pub, sig)).toBe(false);
        expect(verify(null, Buffer.concat([Buffer.from(AI_TICKET_DOMAINS.sgt1, 'latin1'), signed]), pub, sig)).toBe(false);
        expect(verify(null, Buffer.concat([Buffer.from('synco-cdn-ticket\0', 'latin1'), signed]), pub, sig)).toBe(false);
    });

    test('domaines tous distincts (runtime, passerelle, CDN)', () => {
        expect(new Set([AI_TICKET_DOMAINS.srt1, AI_TICKET_DOMAINS.sgt1, 'synco-cdn-ticket\0']).size).toBe(3);
    });
});

describe('vérification de référence (02 §5) : invariants de sécurité', () => {
    const keys = { 'ai-2026-11': SPEC_PUB };
    const runtimeVerifier = { family: 'srt1' as const, runtimeId: SPEC_SRT_CLAIMS.rt, orgId: SPEC_SRT_CLAIMS.org, conv: SPEC_SRT_CLAIMS.conv };
    const now = 1795000300;

    test('ticket valide accepté', () => {
        expect(verifyAiTicket(SPEC_SRT, keys, runtimeVerifier, now)).toEqual({ ok: true, claims: SPEC_SRT_CLAIMS });
    });

    test('un ticket CDN sct1 (même clé, contenu runtime) est refusé par le runtime', () => {
        const cdn = signCdnClaims(SPEC_SRT_CLAIMS as never, SPEC_KEY, 'ai-2026-11');
        expect(cdn.startsWith('sct1.')).toBe(true);
        expect(verifyAiTicket(cdn, keys, runtimeVerifier, now)).toEqual({ ok: false, code: 'ticket_invalid' });
        // Même en réécrivant le préfixe : la signature porte le domaine CDN.
        expect(verifyAiTicket(cdn.replace(/^sct1/, 'srt1'), keys, runtimeVerifier, now)).toEqual({ ok: false, code: 'ticket_invalid' });
    });

    test('un ticket sgt1 réétiqueté srt1 est refusé (domaine de la passerelle)', () => {
        expect(verifyAiTicket(SPEC_SGT.replace(/^sgt1/, 'srt1'), keys, runtimeVerifier, now)).toEqual({ ok: false, code: 'ticket_invalid' });
    });

    test('autre org / autre runtime / autre conversation', () => {
        expect(verifyAiTicket(SPEC_SRT, keys, { ...runtimeVerifier, orgId: 'autre-org' }, now)).toEqual({ ok: false, code: 'ticket_wrong_org' });
        expect(verifyAiTicket(SPEC_SRT, keys, { ...runtimeVerifier, runtimeId: '00000000-0000-4000-8000-000000000000' }, now)).toEqual({ ok: false, code: 'ticket_wrong_audience' });
        expect(verifyAiTicket(SPEC_SRT, keys, { ...runtimeVerifier, conv: 'autre' }, now)).toEqual({ ok: false, code: 'ticket_wrong_conversation' });
    });

    test('entrées hostiles : aucune exception', () => {
        for (const t of ['', '.', 'srt1...', 'srt1.ai-2026-11.!!.??', `srt1.ai-2026-11.${'A'.repeat(3000)}.x`, 'srt1.__proto__.e30.' + 'A'.repeat(86)]) {
            expect(verifyAiTicket(t, keys, runtimeVerifier, now).ok).toBe(false);
        }
    });
});

describe('configuration AI_TICKET_*', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

    test('absente → module désactivé', () => {
        expect(loadAiRuntimeConfig({})).toBeNull();
    });

    test('valide → clé courante publiée avec les clés de rotation', () => {
        const config = loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: pem, AI_TICKET_KID: 'ai-2026-11', AI_TICKET_PREVIOUS_PUBLIC_KEYS: `ai-2026-10=${SPEC_PUB}` });
        expect(config?.ticketKid).toBe('ai-2026-11');
        expect(Object.keys(config!.publishedKeys).sort()).toEqual(['ai-2026-10', 'ai-2026-11']);
        expect(config!.publishedKeys['ai-2026-10']).toBe(SPEC_PUB);
    });

    test('partielle ou invalide → erreur explicite', () => {
        expect(() => loadAiRuntimeConfig({ AI_TICKET_KID: 'x' })).toThrow();
        expect(() => loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: pem })).toThrow();
        expect(() => loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: pem, AI_TICKET_KID: 'Majuscule' })).toThrow();
        expect(() => loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: 'pas un pem', AI_TICKET_KID: 'k' })).toThrow();
        const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
        expect(() => loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: ec, AI_TICKET_KID: 'k' })).toThrow();
        expect(() => loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: pem, AI_TICKET_KID: 'k', AI_TICKET_NEXT_PUBLIC_KEYS: 'k2=court' })).toThrow();
        expect(() => loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: pem, AI_TICKET_KID: 'k', AI_TICKET_NEXT_PUBLIC_KEYS: `k=${SPEC_PUB}` })).toThrow();
        // Relecture M6 : même kid, deux clés ; clé IA = clé CDN.
        const otherPub = createPublicKey(generateKeyPairSync('ed25519').privateKey).export({ format: 'jwk' }).x as string;
        expect(() => loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: pem, AI_TICKET_KID: 'k', AI_TICKET_PREVIOUS_PUBLIC_KEYS: `old=${SPEC_PUB}`, AI_TICKET_NEXT_PUBLIC_KEYS: `old=${otherPub}` })).toThrow('deux clés');
        expect(() => loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: pem, AI_TICKET_KID: 'k', CDN_TICKET_PRIVATE_KEY: pem })).toThrow('CDN_TICKET_PRIVATE_KEY');
        const cdnPem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
        expect(loadAiRuntimeConfig({ AI_TICKET_PRIVATE_KEY: pem, AI_TICKET_KID: 'k', CDN_TICKET_PRIVATE_KEY: cdnPem })?.ticketKid).toBe('k');
    });
});

describe('formats du runtime (01 §1-§3)', () => {
    // exemples/exemples.json « runtimeKeys ».
    const kex = { crv: 'P-256', kty: 'EC', x: '1lqTl3yqPRsIGFL_V6eeRl8WYFdzBLrq1QXdOkhYnPM', y: 'UBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoU' };
    const csk = { crv: 'P-256', kty: 'EC', x: 'UadYCDOJjqGxg8vXNQpAmQeMbvHB4Y6XDNdoMDXyXn0', y: 'ARBSJxKwtafP8IFoVIaYSpTmgx7axG5zYPqdg0p6gaE' };

    test('empreinte identique à l\'exemple de 01 §2.1', () => {
        expect(runtimeFingerprint('7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f', '0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc', parseEcPublicJwk(kex)!, parseEcPublicJwk(csk)!))
            .toBe('f605b872881487a9b37f903d997ff879b94c5718856a5e729587b0e39f8faf2b');
    });

    test('JWK : champs en plus, autre courbe ou point hors courbe refusés', () => {
        expect(parseEcPublicJwk({ ...kex, d: 'x' })).toBeNull();
        expect(parseEcPublicJwk({ ...kex, crv: 'P-384' })).toBeNull();
        expect(parseEcPublicJwk({ ...kex, y: kex.x })).toBeNull();
        expect(parseEcPublicJwk({ y: kex.y, x: kex.x, kty: 'EC', crv: 'P-256' })).toEqual(kex as never);
    });

    test('URL canonique', () => {
        expect(canonicalRuntimeUrl('HTTPS://Runtime.Example.com:443/')).toBe('https://runtime.example.com');
        expect(canonicalRuntimeUrl('https://runtime.example.com/rt/')).toBe('https://runtime.example.com/rt');
        for (const bad of ['http://runtime.example.com', 'https://u:p@runtime.example.com', 'https://runtime.example.com/?a=1',
            'https://runtime.example.com/#f', 'https://runtime.example.com/a|b', 'https://runtime.example.com/a%20b', `https://r.example.com/${'a'.repeat(260)}`]) {
            expect(canonicalRuntimeUrl(bad)).toBeNull();
        }
    });
});
