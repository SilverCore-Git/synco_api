import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { gcm1PlainLength, memoryEntryAad, memoryEntryBodySchema, memoryKeyBodySchema } from './memoryContract.js';
import { memoryEnvelopeBytes, verifyMemoryEnvelope } from './memoryEnvelope.js';

/**
 * Rejeu de `memory-envelope.json` (L17-spec) côté API : l'API ne connaît pas MK, donc elle rejoue ce qu'elle PEUT contrôler
 * (octets signés, signature, forme, AAD, longueur du clair) ; le déchiffrement des souvenirs est rejoué avec WebCrypto.
 */
interface EnvelopeCase { name: string; ctx: string; version: number; commitment: string; signature: string; signKey: string; expect: string }
interface EntryCase { name: string; keyHex: string; orgId: string; userId: string; entryId: string; fieldName: string; value: string; expect: string; plaintext?: string }
const vectors = JSON.parse(readFileSync(new URL('./vectors/memory-envelope.json', import.meta.url), 'utf8')) as {
    keys: { userId: string; orgId: string; ownerSignKey: string };
    memoryKey: { ctx: string; bytes: string; commitment: string; signature: string };
    envelopeCases: EnvelopeCase[];
    entry: { value: string; plainCanonical: string };
    entryCases: EntryCase[];
};
const { userId, orgId, ownerSignKey } = vectors.keys;

describe('enveloppe de MK (FC4, aimem:<org>:<utilisateur>)', () => {
  test('les octets signés sont ceux du vecteur', () => {
    expect(memoryEnvelopeBytes(orgId, userId, 1, vectors.memoryKey.commitment)).toBe(vectors.memoryKey.bytes);
  });

  test('la signature du vecteur se vérifie avec la clé de l\'utilisateur', async () => {
    expect(await verifyMemoryEnvelope({ publicSignKey: ownerSignKey, orgId, userId, mkVersion: 1, commitment: vectors.memoryKey.commitment, signature: vectors.memoryKey.signature })).toBe(true);
  });

  test('copiée vers une autre org, un autre utilisateur ou une autre version : refusée (la signature ne couvre pas ce contexte)', async () => {
    const base = { publicSignKey: ownerSignKey, commitment: vectors.memoryKey.commitment, signature: vectors.memoryKey.signature };
    expect(await verifyMemoryEnvelope({ ...base, orgId: 'cm3orgexample0000000000002', userId, mkVersion: 1 })).toBe(false);
    expect(await verifyMemoryEnvelope({ ...base, orgId, userId: '11111111-2222-4333-8444-555555555555', mkVersion: 1 })).toBe(false);
    expect(await verifyMemoryEnvelope({ ...base, orgId, userId, mkVersion: 2 })).toBe(false);
  });

  test('signée par un autre membre : refusée', async () => {
    const other = vectors.envelopeCases.find((c) => c.expect === 'bad-signature')!;
    expect(await verifyMemoryEnvelope({ publicSignKey: other.signKey, orgId, userId, mkVersion: 1, commitment: other.commitment, signature: other.signature })).toBe(false);
  });

  test('la clé de signature illisible ou la signature tronquée : refus sans exception', async () => {
    expect(await verifyMemoryEnvelope({ publicSignKey: 'pas du json', orgId, userId, mkVersion: 1, commitment: vectors.memoryKey.commitment, signature: vectors.memoryKey.signature })).toBe(false);
    expect(await verifyMemoryEnvelope({ publicSignKey: ownerSignKey, orgId, userId, mkVersion: 1, commitment: vectors.memoryKey.commitment, signature: 'AAAA' })).toBe(false);
  });

  test('un contexte de conversation (aiconv) ne vaut jamais enveloppe de mémoire', async () => {
    const aiconv = vectors.envelopeCases.find((c) => c.ctx.startsWith('aiconv:'))!;
    expect(aiconv.expect).toBe('commitment-mismatch');
    // Les octets que l'API reconstruit commencent toujours par aimem: : une signature produite pour aiconv: n'est pas valable.
    expect(memoryEnvelopeBytes(orgId, userId, 1, aiconv.commitment).includes('aiconv')).toBe(false);
  });

  test('le corps de POST /key est borné : engagement 32 octets, signature 64 octets', () => {
    const ok = { mkVersion: 1, encryptedKey: 'A'.repeat(344), commitment: vectors.memoryKey.commitment, signature: vectors.memoryKey.signature };
    expect(memoryKeyBodySchema.safeParse(ok).success).toBe(true);
    expect(memoryKeyBodySchema.safeParse({ ...ok, commitment: 'AAAA' }).success).toBe(false);
    expect(memoryKeyBodySchema.safeParse({ ...ok, signature: 'AAAA' }).success).toBe(false);
    expect(memoryKeyBodySchema.safeParse({ ...ok, mkVersion: 0 }).success).toBe(false);
    expect(memoryKeyBodySchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
});

async function open(c: EntryCase): Promise<string | null> {
  if (!c.value.startsWith('gcm1:')) return null;
  try {
    const raw = Uint8Array.from(Buffer.from(c.value.slice(5), 'base64'));
    const key = await crypto.subtle.importKey('raw', Buffer.from(c.keyHex, 'hex'), 'AES-GCM', false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: new TextEncoder().encode(memoryEntryAad(c.orgId, c.userId, c.entryId, c.fieldName)) }, key, raw.slice(12));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

describe('souvenirs gcm1 sous MK (AAD aimem:<org>:<utilisateur>:<entrée>:memory)', () => {
  for (const c of vectors.entryCases) {
    test(c.name, async () => {
      const plain = await open(c);
      if (c.expect === 'ok') expect(plain).toBe(c.plaintext!);
      else expect(plain).toBeNull();
    });
  }

  test('la longueur déclarée est celle du clair : gcm1PlainLength lit le chiffré', () => {
    expect(gcm1PlainLength(vectors.entry.value)).toBe(Buffer.byteLength(vectors.entry.plainCanonical, 'utf8'));
  });

  test('le corps de PUT /entries/:id accepte le vecteur et refuse une longueur qui ne correspond pas', () => {
    const length = Buffer.byteLength(vectors.entry.plainCanonical, 'utf8');
    expect(memoryEntryBodySchema.safeParse({ mkVersion: 1, content: vectors.entry.value, length }).success).toBe(true);
    expect(memoryEntryBodySchema.safeParse({ mkVersion: 1, content: vectors.entry.value, length: length + 1 }).success).toBe(false);
    expect(memoryEntryBodySchema.safeParse({ mkVersion: 1, content: vectors.entry.value.replace('gcm1:', 'xxxx:'), length }).success).toBe(false);
    expect(memoryEntryBodySchema.safeParse({ mkVersion: 1, content: `gcm1:${'A'.repeat(4000)}`, length: 3000 }).success).toBe(false);
  });
});

describe('enveloppe de MK signée par une identité v5 (ML-DSA-87, D29)', () => {
  test('domaine synco-e5-key-envelope exigé', async () => {
    const { ml_dsa87 } = await import('@noble/post-quantum/ml-dsa.js');
    const pair = ml_dsa87.keygen(new Uint8Array(32).fill(3));
    const publicSignKey = JSON.stringify({ alg: 'ML-DSA-87', kty: 'AKP', pub: Buffer.from(pair.publicKey).toString('base64url') });
    const message = new TextEncoder().encode(memoryEnvelopeBytes(orgId, userId, 1, vectors.memoryKey.commitment));
    const sign = (domain: string) => Buffer.from(ml_dsa87.sign(message, pair.secretKey, { context: new TextEncoder().encode(domain) })).toString('base64');
    const base = { publicSignKey, orgId, userId, mkVersion: 1, commitment: vectors.memoryKey.commitment };
    expect(await verifyMemoryEnvelope({ ...base, signature: sign('synco-e5-key-envelope') })).toBe(true);
    expect(await verifyMemoryEnvelope({ ...base, signature: sign('synco-e5-action-proof') })).toBe(false);
    expect(await verifyMemoryEnvelope({ ...base, mkVersion: 2, signature: sign('synco-e5-key-envelope') })).toBe(false);
  });
});
