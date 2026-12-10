import { describe, expect, test } from 'bun:test';
import { isAgentNotificationEnabled, parseNotificationPrefs } from './notificationService.js';
import { updateUserSchema } from '../validators/index.js';
import { pushText } from './aiRuntime/conversationDeps.js';

// Catégorie « Agent IA » des préférences de notification (PC25).

const ALL = ['AI_AWAITING_USER', 'AI_AWAITING_CONFIRMATION', 'AI_AWAITING_KEY', 'AI_TURN_DONE', 'AI_FAILED'] as const;
const full = { enabled: true, question: true, plan: true, missingKey: true, done: true, failed: true };

describe('préférences « Agent IA »', () => {
  test('tout est actif par défaut, anciennes préférences comprises', () => {
    for (const raw of [undefined, null, {}, { push: true, email: false }, { agent: 'x' }]) {
      const p = parseNotificationPrefs(raw);
      expect(p.agent).toEqual(full);
      for (const t of ALL) expect(isAgentNotificationEnabled(p, t)).toBe(true);
    }
  });

  test('un interrupteur coupe seulement son cas', () => {
    const p = parseNotificationPrefs({ agent: { done: false } });
    expect(isAgentNotificationEnabled(p, 'AI_TURN_DONE')).toBe(false);
    expect(isAgentNotificationEnabled(p, 'AI_FAILED')).toBe(true);
    expect(isAgentNotificationEnabled(p, 'AI_AWAITING_USER')).toBe(true);
  });

  test('la catégorie coupée bloque les cinq cas, mais pas le retrait du mode autonome', () => {
    const p = parseNotificationPrefs({ agent: { enabled: false } });
    for (const t of ALL) expect(isAgentNotificationEnabled(p, t)).toBe(false);
    expect(isAgentNotificationEnabled(p, 'AI_AUTONOMY_WITHDRAWN')).toBe(true);
  });

  test('chaque cas correspond à un texte de notification connu', () => {
    for (const t of ALL) expect(pushText(t).title).toBe('Synco AI');
  });

  test('le validateur de PATCH /users/me accepte l\'objet agent complet et refuse le reste', () => {
    expect(updateUserSchema.safeParse({ notificationPreferences: { agent: full } }).success).toBe(true);
    expect(updateUserSchema.safeParse({ notificationPreferences: { agent: { enabled: true } } }).success).toBe(false);
    expect(updateUserSchema.safeParse({ notificationPreferences: { agent: { ...full, extra: 1 } } }).success).toBe(false);
  });
});
