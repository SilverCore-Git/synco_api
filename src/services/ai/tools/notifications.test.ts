import { describe, expect, mock, test } from 'bun:test';

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {}, in: () => ({ socketsLeave: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const { notificationsTools } = await import('./notifications.js');
const { registryProblems, toolRegistry } = await import('../toolRegistry.js');
const { buildToolManifest } = await import('../toolManifest.js');
const { shouldAutoExecute } = await import('../toolSpec.js');
const { cleanStatusMessage, activeStatusMessage } = await import('../../presence.js');
const { cleanDisplayText, neutralizeLinks } = await import('../../notificationService.js');

const byName = (n: string) => notificationsTools.find(t => t.name === n)!;

describe('catalogue du domaine Notifications et statut (L14 §3.10)', () => {
    const table: Array<[string, string, string]> = [
        ['list_notifications', 'R0', 'auto'], ['mark_notifications_read', 'R2p', 'auto'], ['dismiss_notification', 'R2p', 'auto'],
        ['set_mutes', 'R2p', 'auto'], ['notify_me', 'R2p', 'auto'], ['set_my_status', 'R2p', 'auto'],
        ['set_my_status_message', 'R2', 'ask'],
    ];

    test('risque et politique de chaque outil', () => {
        expect(notificationsTools.map(t => t.name).sort()).toEqual(table.map(r => r[0]).sort());
        for (const [name, risk, policy] of table) {
            expect([name, byName(name).risk, byName(name).defaultPolicy]).toEqual([name, risk, policy]);
            expect(byName(name).domain).toBe('notifications');
            expect(byName(name).category).toBe('server');
        }
    });

    test('le message de statut (texte vu de l\'org) demande confirmation', () => {
        expect(shouldAutoExecute(byName('set_my_status_message'))).toBe(false);
        expect(byName('set_my_status_message').mutating).toBe(true);
    });

    test('gestes personnels : mutants mais exécutés directement, aucun sensible', () => {
        for (const n of ['mark_notifications_read', 'dismiss_notification', 'set_mutes', 'notify_me', 'set_my_status']) {
            expect(byName(n).mutating).toBe(true);
            expect(shouldAutoExecute(byName(n))).toBe(true);
        }
        expect(buildToolManifest(notificationsTools).filter(m => m.sensitive)).toEqual([]);
    });

    test('seule la lecture porte du texte de tiers (titres et corps écrits par d\'autres)', () => {
        expect(byName('list_notifications').thirdPartyText).toBe(true);
        expect(byName('list_notifications').untrusted).toBe('notification');
        for (const n of ['mark_notifications_read', 'dismiss_notification', 'set_mutes', 'notify_me', 'set_my_status']) expect(byName(n).thirdPartyText).toBe(false);
    });

    test('le registre complet est valide et le manifeste se génère', () => {
        expect(registryProblems(toolRegistry)).toEqual([]);
        expect(buildToolManifest(notificationsTools).length).toBe(notificationsTools.length);
    });

    test('aucun outil ne désigne un destinataire : tout est pour soi', () => {
        for (const t of notificationsTools) {
            const shape = JSON.stringify(Object.keys((t.parameters as unknown as { shape?: Record<string, unknown> }).shape ?? {}));
            expect(shape).not.toMatch(/userId|recipient|to"/);
        }
    });

    test('mark_notifications_read : un et un seul critère', () => {
        const p = byName('mark_notifications_read').parameters;
        expect(p.safeParse({}).success).toBe(false);
        expect(p.safeParse({ all: true, threadId: 'x' }).success).toBe(false);
        expect(p.safeParse({ ids: ['a'], all: true }).success).toBe(false);
        expect(p.safeParse({ all: false }).success).toBe(false);
        expect(p.safeParse({ ids: [] }).success).toBe(false);
        expect(p.safeParse({ all: true }).success).toBe(true);
        expect(p.safeParse({ threadId: 't' }).success).toBe(true);
        expect(p.safeParse({ ids: Array.from({ length: 201 }, (_, i) => `n${i}`) }).success).toBe(false);
    });

    test('bornes des paramètres', () => {
        expect(byName('set_mutes').parameters.safeParse({ targets: [] }).success).toBe(false);
        expect(byName('set_mutes').parameters.safeParse({ targets: Array.from({ length: 51 }, () => ({ kind: 'thread', id: 'a', muted: true })) }).success).toBe(false);
        expect(byName('notify_me').parameters.safeParse({ title: 'x'.repeat(201) }).success).toBe(false);
        expect(byName('notify_me').parameters.safeParse({ title: 'ok', at: '2030-01-01T00:00:00Z' }).success).toBe(false);
        expect(byName('list_notifications').parameters.safeParse({ limit: 101 }).success).toBe(false);
        expect(byName('set_my_status').parameters.safeParse({ status: 'idle' }).success).toBe(false);
        expect(byName('set_my_status').parameters.safeParse({ status: 'away', message: 'x'.repeat(201) }).success).toBe(false);
    });
});

describe('texte affiché aux autres : nettoyage', () => {
    test('caractères de contrôle, retours à la ligne et marques de direction retirés', () => {
        expect(cleanStatusMessage('  En \n réunion\t‮evil​  ')).toBe('En réunion evil');
        expect(cleanDisplayText('a\u0000b\r\nc﻿d')).toBe('a b c d');
        expect(cleanStatusMessage('​ \n')).toBe('');
    });

    test('liens et domaines neutralisés', () => {
        expect(neutralizeLinks('voir https://a.b/c et www.x.fr, puis exemple.com/p ; v1.2 ok')).toBe('voir [lien retiré] et [lien retiré], puis [lien retiré] ; v1.2 ok');
    });

    test('un message échu n\'est plus lu', () => {
        const now = Date.parse('2026-11-24T12:00:00Z');
        expect(activeStatusMessage({ statusMessage: 'Absent', statusMessageUntil: '2026-11-24T11:00:00Z' }, now)).toBeNull();
        expect(activeStatusMessage({ statusMessage: 'Absent', statusMessageUntil: '2026-11-24T13:00:00Z' }, now)).toBe('Absent');
        expect(activeStatusMessage({ statusMessage: 'Absent', statusMessageUntil: null }, now)).toBe('Absent');
        expect(activeStatusMessage({ statusMessage: '' }, now)).toBeNull();
        expect(activeStatusMessage(null, now)).toBeNull();
    });
});
