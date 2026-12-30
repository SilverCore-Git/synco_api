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
        expect(m!.user).toMatchObject({ publicKey: 'pk', signIdentity: { publicSignKey: 'psk' } });
        // `publicSignKey` : lu par les anciennes applications, qui masqueraient les messages d'avant une réinitialisation.
        for (const k of ['publicSignKey', 'encryptedPrivateKey', 'encryptedSignPrivateKey', 'pinSalt', 'keyIv']) expect(m!.user).not.toHaveProperty(k);
    });

    test("date de l'identité : appareil le plus ancien, null sans appareil, absente si inconnue", () => {
        const since = (user: object) => (parsePrismaOrg({ id: 'o', name: 'O', ownerId: 'u', members: [{ id: 'm', userId: 'u', user: { id: 'u', publicSignKey: 'psk', ...user } }], homeThreads: [] }).members![0]!.user as any).signIdentity.since;
        const d = new Date('2026-01-02');
        expect(since({ devices: [{ createdAt: d }] })).toEqual(d);
        expect(since({ devices: [] })).toBeNull();
        expect(since({})).toBeUndefined();
    });
});
