import { describe, expect, test } from 'bun:test';
import { PQ_SEALED_KEY_LENGTH } from './sealFormat.js';
import { memoryKeyBodySchema } from '@/services/ai/memory/memoryContract.js';
import { whiteboardKeyBodySchema } from '@/services/whiteboards/whiteboardContract.js';
import { recipientInputSchema } from '@/services/shareLinks/schemas.js';

/** Un compte v5 scelle ses clés en `pq1` et signe en ML-DSA-87 : les contrats de l'API doivent accepter les deux générations. */
const b64 = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64');
const pq1 = (plain: number) => `pq1:${b64(1_568 + 12 + plain + 16)}`;
const rsa = b64(512);
const ecdsa = b64(64), mldsa = b64(4_627);

const memory = (encryptedKey: string, signature: string) => memoryKeyBodySchema.safeParse({ mkVersion: 1, encryptedKey, commitment: b64(32), signature }).success;
const board = (encryptedKey: string) => whiteboardKeyBodySchema.safeParse({ wkVersion: 1, encryptedKey }).success;
const recipient = (wrappedSecret: string) => recipientInputSchema.safeParse({ userId: 'u', wrappedSecret, keyFingerprint: 'a'.repeat(64) }).success;

describe('clés scellées des comptes v4 et v5', () => {
  test('longueur d\'un scellé pq1 d\'une clé de 32 octets', () => expect(pq1(32).length).toBe(PQ_SEALED_KEY_LENGTH));

  test('clé de mémoire : RSA + ECDSA, ou pq1 + ML-DSA-87', () => {
    expect(memory(rsa, ecdsa)).toBe(true);
    expect(memory(pq1(32), mldsa)).toBe(true);
  });

  test('clé de mémoire : taille de scellé ou de signature inattendue refusée', () => {
    expect(memory(pq1(16), mldsa)).toBe(false);
    expect(memory(pq1(64), mldsa)).toBe(false);
    expect(memory(`pq2:${b64(1_628)}`, mldsa)).toBe(false);
    expect(memory(pq1(32), b64(2_420))).toBe(false);
    expect(memory(pq1(32), `${mldsa.slice(0, -4)}!!!!`)).toBe(false);
  });

  test('clé de tableau blanc : RSA ou pq1', () => {
    expect(board(rsa)).toBe(true);
    expect(board(pq1(32))).toBe(true);
    expect(board(pq1(0))).toBe(false);
    expect(board(b64(1_628))).toBe(false);
  });

  test('destinataire d\'un lien : RSA ou pq1, avec ou sans mot de passe', () => {
    for (const v of [rsa, pq1(32), pq1(64)]) expect(recipient(v)).toBe(true);
    expect(recipient(pq1(2_000))).toBe(false);
  });
});
