import type { FakeDb } from './conversationTestkit.js';

/**
 * Jeu de données de test de L03 (pas un fichier de test). Deux orgs, deux runtimes, des salons
 * d'org, d'espace, privés, et des clés détenues ou non.
 *
 *   O1 (module IA actif) : A propriétaire, B membre ; runtime R1 actif.
 *     S1 espace (membres : A) — T2 salon de S1.
 *     T1 salon de l'org (A et B ont la clé) ; TP salon privé (membre et clé : B).
 *   O2 : C propriétaire, A membre ; runtime R2. T3 salon de O2 (A a la clé).
 */
export const W = {
    A: 'user-a', B: 'user-b', C: 'user-c',
    O1: 'org-1', O2: 'org-2',
    R1: '7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f', R2: '11111111-2222-4333-8444-555555555555',
    S1: 'space-1', T1: 'thread-1', T2: 'thread-2', TP: 'thread-private', T3: 'thread-3',
} as const;

/** Valeur `gcm1:` de forme valide (nonce + chiffré + tag ≥ 28 octets). */
export function gcm1(seed = 'x'): string {
    return `gcm1:${Buffer.from(seed.padEnd(40, '.')).toString('base64')}`;
}

export function sre1(seed = 'e'): string {
    return `sre1.${Buffer.from(seed.padEnd(60, '.')).toString('base64url')}`;
}

export const WRAP = `srd1.${Buffer.from('{"crv":"P-256"}').toString('base64url')}.${Buffer.from('b'.repeat(60)).toString('base64url')}`;
export const MANDATE_SIG = Buffer.from('s'.repeat(64)).toString('base64');
/** `kex` canonique d'un runtime v1 (01 §2.1). */
export const EC_KEX = '{"crv":"P-256","kty":"EC","x":"1lqTl3yqPRsIGFL_V6eeRl8WYFdzBLrq1QXdOkhYnPM","y":"UBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoU"}';

export function seedWorld(fake: FakeDb): void {
    for (const id of [W.A, W.B, W.C]) fake.seed('user', { id, publicKey: `pk-${id}`, publicSignKey: `spk-${id}` });
    fake.seed('organization', { id: W.O1, ownerId: W.A, features: ['ai'], activeModules: { ai: true, aiConfig: {} } });
    fake.seed('organization', { id: W.O2, ownerId: W.C, features: ['ai'], activeModules: { ai: true, aiConfig: {} } });
    fake.seed('orgMember', { organizationId: W.O1, userId: W.A, role: 'OWNER' });
    fake.seed('orgMember', { organizationId: W.O1, userId: W.B, role: 'MEMBER' });
    fake.seed('orgMember', { organizationId: W.O2, userId: W.C, role: 'OWNER' });
    fake.seed('orgMember', { organizationId: W.O2, userId: W.A, role: 'MEMBER' });
    // Runtimes v1 (clés EC, D37) : `srd1` et mandats v1 / v2 (D43).
    fake.seed('aiRuntime', { id: W.R1, orgId: W.O1, activeOrgId: W.O1, status: 'active', certificate: { v: 1 }, kexPublicKey: EC_KEX });
    fake.seed('aiRuntime', { id: W.R2, orgId: W.O2, activeOrgId: W.O2, status: 'active', certificate: { v: 2 }, kexPublicKey: EC_KEX });
    fake.seed('workSpace', { id: W.S1, orgId: W.O1, membersId: [W.A] });
    fake.seed('thread', { id: W.T1, organizationId: W.O1, membersId: [] });
    fake.seed('thread', { id: W.T2, workspaceId: W.S1, membersId: [] });
    fake.seed('thread', { id: W.TP, organizationId: W.O1, isPrivate: true, membersId: [W.B] });
    fake.seed('thread', { id: W.T3, organizationId: W.O2, membersId: [] });
    fake.seed('threadKey', { threadId: W.T1, userId: W.A, encryptedKey: 'k' });
    fake.seed('threadKey', { threadId: W.T2, userId: W.A, encryptedKey: 'k' });
    fake.seed('threadKey', { threadId: W.T3, userId: W.A, encryptedKey: 'k' });
    fake.seed('threadKey', { threadId: W.T1, userId: W.B, encryptedKey: 'k' });
    fake.seed('threadKey', { threadId: W.TP, userId: W.B, encryptedKey: 'k' });
    fake.seed('workspaceKey', { workspaceId: W.S1, userId: W.A, version: 1, encryptedKey: 'k' });
    for (const [threadId, n] of [[W.T1, 3], [W.T3, 2], [W.TP, 1]] as const) {
        for (let i = 0; i < n; i++) {
            fake.seed('message', { threadId, senderId: W.B, content: `chiffré-${threadId}-${i}`, nonce: 'n', iv: null, replyToId: null, edited: false });
            fake.advance(1);
        }
    }
}

export const nowSecs = (fake: FakeDb): number => Math.floor(fake.now().getTime() / 1000);

/** Corps de dépôt de délégation valide pour A vers R1 (7 jours). */
export function depositBody(fake: FakeDb, delegationId: string, entries: Array<{ kind: string; ref: string; version: number }>) {
    const iat = nowSecs(fake);
    return {
        delegationId,
        runtimeId: W.R1,
        scope: 'org',
        iat,
        exp: iat + 7 * 86_400,
        wrap: WRAP,
        mandateSignature: MANDATE_SIG,
        entries: entries.map((e, i) => ({ ...e, ciphertext: sre1(`entry-${i}`) })),
    };
}

/** Message chiffré conforme (03 §6.3). */
export function encMessage(id: string, role: 'user' | 'assistant' = 'user') {
    return { id, role, content: gcm1(id), createdAt: '2026-11-18T10:00:00.000Z' };
}
