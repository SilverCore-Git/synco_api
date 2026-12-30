import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { IDENTITY_DOMAINS, canonicalDeviceKey, canonicalEncryptionKey, canonicalIdentitySignKey, verifyIdentitySignature } from './identitySig.js';

const vectors = JSON.parse(readFileSync(join(new URL('.', import.meta.url).pathname, '../../tests/vectors/synco-e2ee/pq-v5.json'), 'utf8'));
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const enc = new TextEncoder();

const dsa = ml_dsa87.keygen(new Uint8Array(32).fill(7));
const DSA_PUB = JSON.stringify({ alg: 'ML-DSA-87', kty: 'AKP', pub: b64u(dsa.publicKey) });
const KEM_PUB = JSON.stringify({ alg: 'ML-KEM-1024', kty: 'AKP', pub: b64u(ml_kem1024.keygen(new Uint8Array(64).fill(8)).publicKey) });

describe('canonisation', () => {
  test('les formes canoniques des vecteurs croisés', () => {
    for (const c of vectors.canonicalKeys) {
      const got = c.kind === 'encryption' ? canonicalEncryptionKey(c.input) : canonicalIdentitySignKey(c.input);
      // Écarts voulus avec pqSig : une clé ML-DSA-44 n'est pas une clé d'identité (refusée ici), et
      // une clé EC P-256 est une identité v4 (acceptée ici, refusée par pqSig).
      if (c.input.includes('"EC"')) expect(got?.generation).toBe('v4');
      else if (c.expect === 'ok' && !c.input.includes('ML-DSA-44')) expect(got?.canonical).toBe(c.canonical);
      else expect(got).toBeNull();
    }
  });

  test('générations', () => {
    expect(canonicalEncryptionKey('{"n":"abc","e":"AQAB","kty":"RSA"}')).toEqual({ canonical: '{"e":"AQAB","kty":"RSA","n":"abc"}', generation: 'v4' });
    expect(canonicalEncryptionKey(KEM_PUB)?.generation).toBe('v5');
    expect(canonicalIdentitySignKey('{"kty":"EC","crv":"P-256","x":"a","y":"b"}')).toEqual({ canonical: '{"crv":"P-256","kty":"EC","x":"a","y":"b"}', generation: 'v4' });
    expect(canonicalIdentitySignKey(DSA_PUB)?.generation).toBe('v5');
  });

  test('clé d\'appareil : ordre historique pour EC, ML-KEM canonique ; ML-DSA refusée', () => {
    expect(canonicalDeviceKey('{"crv":"P-256","kty":"EC","x":"a","y":"b"}')?.canonical).toBe('{"kty":"EC","crv":"P-256","x":"a","y":"b"}');
    const { pub, kty, alg } = JSON.parse(KEM_PUB);
    expect(canonicalDeviceKey(JSON.stringify({ pub, kty, alg }))?.canonical).toBe(KEM_PUB);
    expect(canonicalDeviceKey(DSA_PUB)).toBeNull();
    expect(canonicalDeviceKey(JSON.stringify({ alg, kty, pub, priv: 'x' }))).toBeNull();
  });
});

describe('verifyIdentitySignature', () => {
  const msg = enc.encode('synco-e4-device-cert|u|d|web|{}');
  const sign = (domain: string) => Buffer.from(ml_dsa87.sign(msg, dsa.secretKey, { context: enc.encode(domain) })).toString('base64');

  test('ML-DSA-87 : domaine de la famille exigé', async () => {
    expect(await verifyIdentitySignature(DSA_PUB, sign(IDENTITY_DOMAINS.deviceCert), msg, 'deviceCert')).toBe(true);
    expect(await verifyIdentitySignature(DSA_PUB, sign(IDENTITY_DOMAINS.actionProof), msg, 'deviceCert')).toBe(false);
    expect(await verifyIdentitySignature(DSA_PUB, sign(IDENTITY_DOMAINS.deviceCert), enc.encode('autre'), 'deviceCert')).toBe(false);
  });

  test('ML-DSA-87 : base64 non canonique refusé', async () => {
    const sig = sign(IDENTITY_DOMAINS.deviceCert);
    expect(await verifyIdentitySignature(DSA_PUB, sig + '\n', msg, 'deviceCert')).toBe(false);
  });

  test('ECDSA P-256 : inchangé', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.publicKey));
    const sig = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, msg)).toString('base64');
    expect(await verifyIdentitySignature(pub, sig, msg, 'deviceCert')).toBe(true);
    expect(await verifyIdentitySignature(pub, sig, enc.encode('autre'), 'deviceCert')).toBe(false);
  });

  test('clé inexploitable : false', async () => {
    expect(await verifyIdentitySignature('{"kty":"RSA"}', 'AAAA', msg, 'deviceCert')).toBe(false);
    expect(await verifyIdentitySignature(KEM_PUB, 'AAAA', msg, 'deviceCert')).toBe(false);
    expect(await verifyIdentitySignature(DSA_PUB, '', msg, 'deviceCert')).toBe(false);
  });
});
