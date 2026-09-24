import { describe, test, expect } from 'bun:test';
import { isWebhookReceptionPath } from '@/utils/webhookRouting.js';
import {
  createSignature,
  parseSignature,
  verifySignature,
  generateSecret
} from '@/utils/webhookSecurity.js';

/**
 * Deux régressions qui rendaient la fonctionnalité webhook inutilisable de
 * bout en bout, sans erreur visible côté serveur.
 */

describe('aiguillage /api/webhooks — réception vs gestion', () => {

  // Le routeur de réception se termine par un 404 attrape-tout : toute
  // requête de gestion qui lui parvient répond « Webhook endpoint not found ».
  test.each([
    ['/cmf0abc123', 'GET/PUT/DELETE sur un webhook'],
    ['/cmf0abc123/test', 'envoi d\'un message de test'],
    ['/cmf0abc123/regenerate', 'régénération du jeton'],
    ['/cmf0abc123/stats', 'statistiques'],
    ['/cmf0abc123/messages', 'historique des messages'],
    ['/cmf0abc123/audit-logs', 'journal d\'audit'],
    ['/', 'racine']
  ])('%s reste au routeur de gestion (%s)', (path) => {
    expect(isWebhookReceptionPath(path)).toBe(false);
  });

  test.each([
    ['/cmf0abc123/aBcDeF0123456789aBcDeF01'],
    ['/cmf0abc123/aBcDeF0123456789aBcDeF01/github']
  ])('%s part au routeur de réception', (path) => {
    expect(isWebhookReceptionPath(path)).toBe(true);
  });

});

describe('signature HMAC', () => {

  const secret = generateSecret();
  const timestamp = Date.now().toString();
  const body = JSON.stringify({ content: 'bonjour' });

  // `verifySignature` recevait le condensé seul mais le comparait à l'en-tête
  // complet : longueurs différentes, `timingSafeEqual` levait, l'exception
  // était avalée et toute signature valide était rejetée.
  test('une signature légitime est acceptée', () => {
    const parsed = parseSignature(createSignature(timestamp, body, secret));
    expect(parsed).not.toBeNull();
    expect(verifySignature(parsed!.signature, parsed!.timestamp, body, secret)).toBe(true);
  });

  test('un corps modifié est rejeté', () => {
    const parsed = parseSignature(createSignature(timestamp, body, secret))!;
    const tampered = JSON.stringify({ content: 'bonsoir' });
    expect(verifySignature(parsed.signature, parsed.timestamp, tampered, secret)).toBe(false);
  });

  test('un mauvais secret est rejeté', () => {
    const parsed = parseSignature(createSignature(timestamp, body, secret))!;
    expect(verifySignature(parsed.signature, parsed.timestamp, body, generateSecret())).toBe(false);
  });

  test('une signature de longueur invalide est rejetée sans lever', () => {
    expect(verifySignature('deadbeef', timestamp, body, secret)).toBe(false);
  });

  test("l'en-tête complet n'est pas accepté à la place du condensé", () => {
    const header = createSignature(timestamp, body, secret);
    expect(verifySignature(header, timestamp, body, secret)).toBe(false);
  });

});
