import { describe, expect, test } from 'bun:test';
import { inboxFrameSchema, inboxItemId, inboxPayload } from './conversationValidation.js';

/** Un `gcm1:` plausible (nonce + tag = 28 octets minimum, base64 à longueur multiple de 4). */
const gcm = (chars = 44): string => `gcm1:${'A'.repeat(chars)}`;
const confirm = { t: 'confirm' as const, toolCallId: 'call_1', decision: 'accept' as const };

describe('décision confirm authentifiée (L20 SR1)', () => {
    test('la valeur chiffrée est acceptée et déposée telle quelle pour le worker', () => {
        const r = inboxFrameSchema.safeParse({ ...confirm, value: gcm(64) });
        expect(r.success).toBe(true);
        expect(inboxPayload(r.data!)).toEqual({ toolCallId: 'call_1', decision: 'accept', value: gcm(64) });
        expect(inboxItemId(r.data!)).toBe('confirm:call_1');
    });

    test('une valeur en clair ou nulle est refusée ; sans valeur (ancien client) la trame passe, le worker l’ignore', () => {
        expect(inboxFrameSchema.safeParse({ ...confirm, value: '{"v":1,"decision":"accept"}' }).success).toBe(false);
        expect(inboxFrameSchema.safeParse({ ...confirm, value: null }).success).toBe(false);
        const old = inboxFrameSchema.safeParse(confirm);
        expect(old.success).toBe(true);
        expect(inboxPayload(old.data!)).not.toHaveProperty('value');
    });
});
