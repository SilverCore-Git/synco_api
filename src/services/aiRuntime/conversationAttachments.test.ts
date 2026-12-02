import { describe, expect, test } from 'bun:test';
import { MAX_ATTACHMENTS_CHARS, encryptedStoredMessageSchema, inboxFrameSchema, inboxPayload } from './conversationValidation.js';

/** Un `gcm1:` plausible (nonce + tag = 28 octets minimum, base64 à longueur multiple de 4). */
const gcm = (chars = 44): string => `gcm1:${'A'.repeat(chars)}`;
const message = { t: 'message' as const, id: 'm1', content: gcm(), createdAt: '2026-12-02T10:00:00.000Z' };

describe('pièces jointes de message (15 §3.2, §3.6)', () => {
    test('un message sans attachments reste valide (ancien client)', () => {
        const r = inboxFrameSchema.safeParse(message);
        expect(r.success).toBe(true);
        expect(inboxPayload(r.data!)).not.toHaveProperty('attachments');
    });

    test('attachments gcm1 accepté et déposé tel quel dans la boîte', () => {
        const r = inboxFrameSchema.safeParse({ ...message, attachments: gcm(80) });
        expect(r.success).toBe(true);
        expect(inboxPayload(r.data!).attachments).toBe(gcm(80));
    });

    test('attachments en clair, nul ou trop gros : refusé (jamais de clair dans une conversation chiffrée)', () => {
        expect(inboxFrameSchema.safeParse({ ...message, attachments: '{"v":1,"dmExcerpt":{}}' }).success).toBe(false);
        expect(inboxFrameSchema.safeParse({ ...message, attachments: null }).success).toBe(false);
        expect(inboxFrameSchema.safeParse({ ...message, attachments: gcm(MAX_ATTACHMENTS_CHARS) }).success).toBe(false);
        expect(inboxFrameSchema.safeParse({ ...message, attachments: gcm(MAX_ATTACHMENTS_CHARS - 5 - ((MAX_ATTACHMENTS_CHARS - 5) % 4)) }).success).toBe(true);
    });

    test("seul un message de l'utilisateur porte attachments dans l'historique (PUT transcript)", () => {
        const base = { id: 'm1', content: gcm(), createdAt: '2026-12-02T10:00:00.000Z', attachments: gcm(80) };
        expect(encryptedStoredMessageSchema.safeParse({ ...base, role: 'user' }).success).toBe(true);
        expect(encryptedStoredMessageSchema.safeParse({ ...base, role: 'assistant' }).success).toBe(false);
        expect(encryptedStoredMessageSchema.safeParse({ ...base, role: 'tool' }).success).toBe(false);
        expect(encryptedStoredMessageSchema.safeParse({ ...base, role: 'user', attachments: 'clair' }).success).toBe(false);
        // Un champ inconnu reste refusé (le schéma est strict).
        expect(encryptedStoredMessageSchema.safeParse({ ...base, role: 'user', extra: 1 }).success).toBe(false);
    });
});
