import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { verifyPredecessorList } from '@/services/e2eeV4Service.js';

// Vecteurs produits par synco_app (tests/vectors/identity-predecessors.json) : mêmes octets signés des deux côtés.
interface Vector { name: string; userId: string; publicSignKey: string; keys: string[]; transitions: Array<{ oldPublicSignKey: string; predecessorsSignature?: string }> }
const vectors = JSON.parse(readFileSync(new URL('../../tests/vectors/synco-e2ee/identity-predecessors.json', import.meta.url), 'utf8')) as { accepted: Vector[]; refused: Vector[] };
const check = (v: Vector) => {
  const row = v.transitions[v.transitions.length - 1]!;
  return verifyPredecessorList(v.userId, v.publicSignKey, { keys: v.keys, signature: row.predecessorsSignature! }, v.transitions.map((t) => t.oldPublicSignKey));
};

describe('anciennes clés reconnues — vecteurs partagés avec synco_app', () => {
  for (const v of vectors.accepted) test(v.name, async () => { expect(await check(v)).toBe(true); });
  for (const v of vectors.refused) test(`refus : ${v.name}`, async () => { expect(await check(v)).toBe(false); });
});
