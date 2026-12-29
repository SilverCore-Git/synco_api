import { describe, expect, test } from 'bun:test';
import parsePrismaOrg from './parsePrismaOrg.js';

describe('limite de membres (PC30) — exposée au front', () => {
    test('la limite et les invitations en attente sont exposées avec les infos de l’org', () => {
        const org = parsePrismaOrg({ id: 'o', name: 'O', ownerId: 'u', members: [], homeThreads: [], pendingInviteCount: 4 });
        expect(org.config?.memberLimit).toBe(1000);
        expect(org.stats.pendingInviteCount).toBe(4);
        expect(org.stats.memberCount).toBe(0);
        expect(parsePrismaOrg({ id: 'o', name: 'O', ownerId: 'u', members: [], homeThreads: [] }).stats.pendingInviteCount).toBeNull();
        expect(parsePrismaOrg({ id: 'o', name: 'O', ownerId: 'u', members: [], homeThreads: [], pendingInviteCount: null }).stats.pendingInviteCount).toBeNull();
        expect(parsePrismaOrg({ id: 'o', name: 'O', ownerId: 'u', members: [], homeThreads: [], pendingInviteCount: 0 }).stats.pendingInviteCount).toBe(0);
    });
});

describe('annuaire des membres', () => {
    test('clés publiques de chiffrement et de signature servies, jamais les privées', () => {
        const user = { id: 'u', publicKey: 'pk', publicSignKey: 'psk', encryptedPrivateKey: 'x', encryptedSignPrivateKey: 'y', pinSalt: 'z', keyIv: 'i' };
        const [m] = parsePrismaOrg({ id: 'o', name: 'O', ownerId: 'u', members: [{ id: 'm', userId: 'u', user }], homeThreads: [] }).members!;
        expect(m!.user).toMatchObject({ publicKey: 'pk', publicSignKey: 'psk' });
        for (const k of ['encryptedPrivateKey', 'encryptedSignPrivateKey', 'pinSalt', 'keyIv']) expect(m!.user).not.toHaveProperty(k);
    });
});
