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
