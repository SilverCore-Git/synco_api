import { describe, test, expect } from 'bun:test';
import { webhookPayloadSchema } from './webhookValidation.js';

/**
 * Un client qui sérialise ses champs absents en `null` — c'est le cas de la
 * plupart des générateurs JSON, et c'était celui de notre propre formulaire
 * de test pour un webhook sans photo — était rejeté par la validation.
 */

describe('payload webhook : tolérance au null', () => {

  test('avatar_url à null est accepté et ramené à undefined', () => {
    const parsed = webhookPayloadSchema.parse({ content: 'salut', avatar_url: null });

    expect(parsed.content).toBe('salut');
    expect(parsed.avatar_url).toBeUndefined();
  });

  test('tous les champs optionnels à null sont acceptés', () => {
    const parsed = webhookPayloadSchema.parse({
      content: null,
      embeds: null,
      mentions: null,
      attachments: null,
      username: null,
      avatar_url: null,
      encrypted: null,
      nonce: null,
      tag: null,
      senderPublicKey: null,
      salt: null,
      ephemeral: null
    });

    // Les booléens gardent leur défaut plutôt que de devenir undefined.
    expect(parsed.encrypted).toBe(false);
    expect(parsed.ephemeral).toBe(false);
    expect(parsed.content).toBeUndefined();
    expect(parsed.username).toBeUndefined();
  });

  test('une valeur du mauvais type reste refusée', () => {
    expect(() => webhookPayloadSchema.parse({ avatar_url: 42 })).toThrow();
    expect(() => webhookPayloadSchema.parse({ avatar_url: 'pas-une-url' })).toThrow();
  });

  test('une valeur légitime traverse intacte', () => {
    const parsed = webhookPayloadSchema.parse({
      content: 'déploiement terminé',
      username: 'CI',
      avatar_url: 'https://exemple.fr/bot.png'
    });

    expect(parsed.username).toBe('CI');
    expect(parsed.avatar_url).toBe('https://exemple.fr/bot.png');
  });

});
