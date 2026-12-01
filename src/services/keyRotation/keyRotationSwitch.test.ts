import { describe, expect, mock, test } from 'bun:test';

/** Interrupteur serveur (PC115, I4) : coupé, aucun bail n'est pris, rotation manuelle comprise — sans toucher la base. */
mock.module('@/lib/prisma.js', () => ({
    prisma: new Proxy({}, { get: () => { throw new Error('aucune lecture de base interrupteur coupé'); } }),
}));
mock.module('@/websocket/ws.js', () => ({ io: { to: () => ({ emit: () => {} }) } }));
mock.module('@/utils/access.js', () => ({
    requireThreadAccess: async () => { throw new Error('ne doit pas être appelé interrupteur coupé'); },
    requireSpaceAccess: async () => { throw new Error('ne doit pas être appelé interrupteur coupé'); },
}));

describe('claimRotation, interrupteur coupé', () => {
    test('404 no_rotation avant tout accès, manuelle comprise', async () => {
        const previous = process.env.E2EE_KEY_ROTATION;
        delete process.env.E2EE_KEY_ROTATION;
        try {
            const { claimRotation } = await import('./keyRotationService.js');
            expect(await claimRotation('u', 'thread', 't', true)).toEqual({ ok: false, status: 404, error: 'no_rotation' });
            expect(await claimRotation('u', 'space', 's', false)).toEqual({ ok: false, status: 404, error: 'no_rotation' });
        } finally {
            if (previous !== undefined) process.env.E2EE_KEY_ROTATION = previous;
        }
    });
});
