import { describe, test, expect } from 'bun:test';
import { missingWebhookPermissions } from './webhookPermissions.js';

/**
 * Le tableau `permissions` d'un webhook n'était appliqué nulle part :
 * `checkWebhookPermission` existait mais n'était montée sur aucune route.
 */

const DEFAULT = ['send_messages'];
const FULL = ['send_messages', 'send_embeds', 'send_attachments'];

describe('permissions exigées par un payload', () => {

  test('du texte avec send_messages passe', () => {
    expect(missingWebhookPermissions({ content: 'salut' }, DEFAULT)).toEqual([]);
  });

  test('du texte sans send_messages est refusé', () => {
    expect(missingWebhookPermissions({ content: 'salut' }, [])).toEqual(['send_messages']);
  });

  test('un embed sans send_embeds est refusé', () => {
    expect(missingWebhookPermissions({ embeds: [{ title: 'build' }] }, DEFAULT))
      .toEqual(['send_embeds']);
  });

  test('une pièce jointe sans send_attachments est refusée', () => {
    expect(missingWebhookPermissions({ attachments: [{ url: 'https://x/y.png' }] }, DEFAULT))
      .toEqual(['send_attachments']);
  });

  test('toutes les permissions manquantes sont remontées d\'un coup', () => {
    expect(missingWebhookPermissions(
      { content: 'a', embeds: [{ title: 'b' }], attachments: [{ url: 'https://x/y.png' }] },
      []
    )).toEqual(['send_messages', 'send_embeds', 'send_attachments']);
  });

  test('un payload complet avec toutes les permissions passe', () => {
    expect(missingWebhookPermissions(
      { content: 'a', embeds: [{ title: 'b' }], attachments: [{ url: 'https://x/y.png' }] },
      FULL
    )).toEqual([]);
  });

  // Un tableau vide n'est pas un usage : il ne doit rien exiger.
  test('des collections vides n\'exigent rien', () => {
    expect(missingWebhookPermissions({ embeds: [], attachments: [] }, [])).toEqual([]);
  });

});
