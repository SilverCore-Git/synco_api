import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { MKC1_DOMAIN, messageKeyId, mkc1Bytes, verifyMkc1 } from '../../../src/utils/messageKeyCert.js';
import { pqVerify } from '../../../src/utils/pqSig.js';

/**
 * E2EE v5 (P1) : certificats mkc1 et signatures m4/d4 de msg-v5.json (produit par synco_app,
 * scripts/e2ee-vectors/generate-msg-v5.ts), rejoués par l'API. L'API ne déchiffre aucun message :
 * elle vérifie les certificats et, pour les cas valides, la signature des octets signés.
 */

const HERE = new URL('.', import.meta.url).pathname;
const v = JSON.parse(readFileSync(join(HERE, 'msg-v5.json'), 'utf8'));
const appCopy = [process.env.SYNCO_APP_VECTORS_DIR, join(HERE, '../../../../synco_app/scripts/e2ee-vectors')]
  .find((d): d is string => !!d && existsSync(join(d, 'msg-v5.json')));

describe('msg-v5.json', () => {
  test(`copie de synco_app${appCopy ? '' : ' (app absente : non comparé)'}`, () => {
    if (!appCopy) return;
    expect(readFileSync(join(HERE, 'msg-v5.json'), 'utf8')).toBe(readFileSync(join(appCopy, 'msg-v5.json'), 'utf8'));
  });

  test('mkid', () => {
    expect(messageKeyId(v.keys.messageKeyPublicKey)).toBe(v.keys.mkid);
    expect(() => messageKeyId(v.keys.identityPublicKey)).toThrow();
  });

  test('domaine', () => expect(v.domains.certificate).toBe(MKC1_DOMAIN));

  for (const c of v.certificates) {
    test(`certificat : ${c.name}`, () => {
      if (c.signedText) expect(new TextDecoder().decode(mkc1Bytes(c.cert))).toBe(c.signedText);
      const pk = c.verifyWith === 'identity' ? v.keys.identityPublicKey : v.keys.otherIdentityPublicKey;
      expect(verifyMkc1(c.cert, pk)).toBe(c.expect);
    });
  }

  for (const c of v.messages.filter((m: { expect: string }) => m.expect === 'verified')) {
    test(`signature de message : ${c.name}`, () => {
      const parts = c.field.split('.');
      const sig = new Uint8Array(Buffer.from(parts[c.kind === 'm4' ? 4 : 5], 'base64'));
      const signed = new TextEncoder().encode(c.signedText);
      expect(pqVerify(v.keys.messageKeyPublicKey, sig, signed, v.domains.message, 'ML-DSA-44')).toBe(true);
      expect(pqVerify(v.keys.messageKeyPublicKey, sig, signed, MKC1_DOMAIN, 'ML-DSA-44')).toBe(false);
    });
  }
});
