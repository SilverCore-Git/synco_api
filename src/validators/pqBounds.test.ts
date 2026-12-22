import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createThreadSchema, publicSignKeyField, signatureB64, updateUserSignKeySchema, v4DeviceSchema, v4RotateIdentitySchema } from './index.js';
import { mandateSignatureSchema } from '../services/aiRuntime/conversationValidation.js';

/**
 * E2EE v5 (inventaire §4.3) : les bornes acceptent une signature ML-DSA-87 (6 172 caractères en
 * base64) et une clé publique ML-DSA-87 (AKP), et continuent de refuser au-delà.
 */

const vectors = JSON.parse(readFileSync(join(new URL('.', import.meta.url).pathname, '../../tests/vectors/synco-e2ee/pq-v5.json'), 'utf8'));
const MLDSA87_PUB: string = vectors.keys.mlDsa87PublicKey;
const MLDSA87_SIG = Buffer.from(vectors.signatures.find((s: { alg: string }) => s.alg === 'ML-DSA-87').signatureHex, 'hex').toString('base64');

describe('bornes v5', () => {
  test('signature ML-DSA-87 : 6 172 caractères, acceptée ; au-delà de 6 200, refusée', () => {
    expect(MLDSA87_SIG.length).toBe(6172);
    expect(signatureB64.safeParse(MLDSA87_SIG).success).toBe(true);
    expect(signatureB64.safeParse('A'.repeat(6201)).success).toBe(false);
    expect(mandateSignatureSchema.safeParse(MLDSA87_SIG).success).toBe(true);
  });

  test('clé publique ML-DSA-87 acceptée', () => {
    expect(MLDSA87_PUB.length).toBeGreaterThan(3400);
    expect(publicSignKeyField.safeParse(MLDSA87_PUB).success).toBe(true);
    expect(updateUserSignKeySchema.safeParse({ publicSignKey: MLDSA87_PUB }).success).toBe(true);
  });

  test('certificat d\'appareil et transition d\'identité en ML-DSA-87', () => {
    const device = { id: crypto.randomUUID(), name: 'PC', platform: 'web', publicKey: '{"kty":"EC","crv":"P-256","x":"' + 'a'.repeat(43) + '","y":"' + 'b'.repeat(43) + '"}', certificate: MLDSA87_SIG, envelope: 'e'.repeat(40) };
    expect(v4DeviceSchema.safeParse(device).success).toBe(true);
    const parsed = v4RotateIdentitySchema.shape.transition.safeParse({ seq: 0, publicKey: '{"kty":"RSA"}', publicSignKey: MLDSA87_PUB, signature: MLDSA87_SIG });
    expect(parsed.success).toBe(true);
  });

  test('enveloppe FC4 de création de salon signée en ML-DSA-87', () => {
    expect(createThreadSchema.shape.signature.safeParse(MLDSA87_SIG).success).toBe(true);
  });
});
