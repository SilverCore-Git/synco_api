import { describe, expect, test } from 'bun:test';
import { threadAccessReply, type HeldThreadKey } from './threadAccess.js';

const held = (version: number): HeldThreadKey => ({
    encryptedKey: `K${version}-scellée`, version, creatorId: 'u1', commitment: 'c', signature: 's', envelopeResetAt: null, envelopeDelegationId: null,
});

describe('get-thread-access : un ancien client ne reçoit jamais K_n comme version 1 (14 §10)', () => {
    test('salon jamais renouvelé : ancien client (sans v) et client à jour servis, sans changement pour l\'ancien', () => {
        const old = threadAccessReply(held(1), undefined);
        expect(old).toMatchObject({ encryptedKey: 'K1-scellée', creatorId: 'u1', commitment: 'c', signature: 's' });
        expect('version' in old).toBe(false);
        expect(threadAccessReply(held(1), 2)).toMatchObject({ encryptedKey: 'K1-scellée', version: 1 });
    });

    test('salon renouvelé : sans v: 2 (ou v autre), updateRequired et JAMAIS la clé', () => {
        for (const v of [undefined, null, 1, 3, '2', true]) {
            const r = threadAccessReply(held(2), v);
            expect(r).toMatchObject({ updateRequired: true });
            expect(JSON.stringify(r)).not.toContain('K2-scellée');
            expect('encryptedKey' in r).toBe(false);
        }
    });

    test('salon renouvelé, client à jour : la clé et sa version', () => {
        expect(threadAccessReply(held(3), 2)).toMatchObject({ encryptedKey: 'K3-scellée', version: 3, creatorId: 'u1' });
    });

    test('enveloppe rt1 réinitialisée et délégation : transmises comme avant', () => {
        const r = threadAccessReply({ ...held(1), envelopeResetAt: new Date('2026-11-30T10:00:00Z'), envelopeDelegationId: 'd1' }, 2);
        expect(r).toMatchObject({ envelopeResetAt: '2026-11-30T10:00:00.000Z', envelopeDelegationId: 'd1' });
    });
});
