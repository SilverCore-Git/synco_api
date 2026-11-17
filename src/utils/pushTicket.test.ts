import { describe, expect, test } from 'bun:test';
import { signPushTicket, verifyPushTicket } from './pushTicket.js';

describe('pushTicket', () => {
  test('valide pour son usage et sa cible', () => {
    const t = signPushTicket('read', 'u1:n1');
    expect(verifyPushTicket(t, 'read', 'u1:n1')).toBe(true);
  });

  test('refusé pour une autre cible ou un autre usage', () => {
    const t = signPushTicket('read', 'u1:n1');
    expect(verifyPushTicket(t, 'read', 'u1:n2')).toBe(false);
    expect(verifyPushTicket(t, 'read', 'u2:n1')).toBe(false);
    expect(verifyPushTicket(t, 'avatar', 'u1:n1')).toBe(false);
  });

  test('refusé une fois expiré', () => {
    const now = Date.now();
    const t = signPushTicket('avatar', 'u1', now);
    expect(verifyPushTicket(t, 'avatar', 'u1', now + 23 * 3600_000)).toBe(true);
    expect(verifyPushTicket(t, 'avatar', 'u1', now + 25 * 3600_000)).toBe(false);
  });

  test('refusé si falsifié ou absent', () => {
    const [payload, sig] = signPushTicket('avatar', 'u1').split('.');
    const forged = Buffer.from(JSON.stringify({ p: 'avatar', t: 'u2', exp: 9e9 })).toString('base64url');
    expect(verifyPushTicket(`${forged}.${sig}`, 'avatar', 'u2')).toBe(false);
    expect(verifyPushTicket(`${payload}.x${sig.slice(1)}`, 'avatar', 'u1')).toBe(false);
    expect(verifyPushTicket(undefined, 'avatar', 'u1')).toBe(false);
    expect(verifyPushTicket(42, 'avatar', 'u1')).toBe(false);
  });
});
