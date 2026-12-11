import { describe, expect, mock, test } from 'bun:test';
import { isSensitiveTool, requiresConfirmation, shouldAutoExecute, isHiddenFromRuntime } from '../toolSpec.js';
import { registryProblems } from '../toolRegistry.js';

// Le service du support importe le serveur de sockets : même stub que les autres tests (le registre de mocks est partagé).
mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {}, in: () => ({ socketsLeave: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));
const { supportTools } = await import('./support.js');

/** Contrat du domaine `support` côté demandeur (catalogue §3.12, 12 §4.2, 03 §2) : sans base. */

const byName = (n: string) => {
    const t = supportTools.find(x => x.name === n);
    if (!t) throw new Error(`outil absent : ${n}`);
    return t;
};

describe('outils support (demandeur)', () => {
    test('exactement les six outils du catalogue, aucun outil exclu (EX-7, EX-17)', () => {
        expect(supportTools.map(t => t.name).sort()).toEqual([
            'close_support_ticket', 'create_support_ticket', 'list_support_tickets', 'read_support_ticket', 'reopen_support_ticket', 'reply_support_ticket',
        ]);
        // Aucun outil de modification, suppression, réaction ni de côté modérateur.
        for (const t of supportTools) expect(t.name).not.toMatch(/edit|delete|react|claim|transfer|internal|note|staff|tag/);
        expect(registryProblems(supportTools)).toEqual([]);
    });

    test('lectures : R0 auto ; le texte des modérateurs est une donnée non fiable', () => {
        for (const n of ['list_support_tickets', 'read_support_ticket']) {
            const t = byName(n);
            expect(t.risk).toBe('R0');
            expect(t.mutating).toBe(false);
            expect(shouldAutoExecute(t)).toBe(true);
            expect(t.thirdPartyText).toBe(true);
            expect(t.untrusted).toBe('support_ticket');
        }
    });

    test('écrire au support : R4, sensible, jamais auto, appareil seulement (clé du ticket jamais au runtime)', () => {
        for (const n of ['create_support_ticket', 'reply_support_ticket']) {
            const t = byName(n);
            expect(t.risk).toBe('R4');
            expect(t.category).toBe('client');
            expect(t.mutating).toBe(true);
            expect(isSensitiveTool(t)).toBe(true);
            expect(requiresConfirmation(t)).toBe(true);
            expect(shouldAutoExecute(t)).toBe(false);
            expect(t.runtime).toBe('device_only');
            expect(isHiddenFromRuntime(t)).toBe(true);
        }
        expect(isHiddenFromRuntime(byName('read_support_ticket'))).toBe(true);
    });

    test('fermer / rouvrir : R2 ask, serveur', () => {
        for (const n of ['close_support_ticket', 'reopen_support_ticket']) {
            const t = byName(n);
            expect(t.risk).toBe('R2');
            expect(t.defaultPolicy).toBe('ask');
            expect(t.category).toBe('server');
            expect(typeof t.execute).toBe('function');
        }
    });

    test('bornes des paramètres : sujet 200, texte 8000', () => {
        const create = byName('create_support_ticket').parameters;
        expect(create.safeParse({ subject: 'a'.repeat(200), text: 'b'.repeat(8000) }).success).toBe(true);
        expect(create.safeParse({ subject: 'a'.repeat(201), text: 'x' }).success).toBe(false);
        expect(create.safeParse({ subject: 'a', text: 'b'.repeat(8001) }).success).toBe(false);
        expect(create.safeParse({ subject: '', text: 'x' }).success).toBe(false);
        expect(byName('reply_support_ticket').parameters.safeParse({ ticketId: 't', text: 'b'.repeat(8001) }).success).toBe(false);
    });
});
