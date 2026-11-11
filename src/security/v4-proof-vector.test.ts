import { describe, expect, test } from 'bun:test';
import { actionProofMessage, stableStringify } from '@/services/e2eeV4Service.js';

// Même vecteur que synco_app (assets/utils/e2eeV4.identity.test.ts) : toute divergence entre le
// client et le serveur rendrait toutes les preuves invalides (audit V4A1).
describe('preuve de possession de l\'identité — vecteur partagé avec synco_app', () => {
  test('JSON stable et message', async () => {
    expect(stableStringify({ b: [2, { d: 1, c: undefined, a: 'x' }], a: null, proof: 'p' })).toBe('{"a":null,"b":[2,{"a":"x","d":1}],"proof":"p"}');
    expect(await actionProofMessage('u1', 'rotate', 'SEALED', { z: 1, a: [1, 2], proof: 'ignored' }))
      .toBe('synco-e4-proof|u1|rotate|2OKD2VnXWQNiCehoyksY+wMGu+nwTBNSZ+ARMa2lZsw=|YDtxW4uHng0daBbeos3jsiQvIUkytfn+YGxT46AdEEI=');
  });
});
