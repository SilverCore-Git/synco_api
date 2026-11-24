import { describe, expect, test } from 'bun:test';
import { reportsTools } from './reports.js';
import { registryProblems, toolRegistry } from '../toolRegistry.js';
import { buildToolManifest } from '../toolManifest.js';
import { shouldAutoExecute } from '../toolSpec.js';

const byName = (n: string) => reportsTools.find(t => t.name === n)!;

describe('catalogue du domaine Rapports et webhooks (L14 §3.11)', () => {
    const table: Array<[string, string, string]> = [
        ['list_email_reports', 'R0', 'auto'], ['get_email_report', 'R0', 'auto'], ['preview_email_report', 'R0', 'auto'],
        ['create_email_report', 'R4', 'ask'], ['update_email_report', 'R4', 'ask'], ['set_email_report_enabled', 'R2', 'ask'],
        ['delete_email_report', 'R3', 'ask'], ['send_test_email_report', 'R4', 'ask'],
        ['list_webhooks', 'R0', 'auto'], ['get_webhook', 'R0', 'auto'], ['create_webhook', 'R4', 'ask'],
        ['update_webhook', 'R4', 'ask'], ['delete_webhook', 'R3', 'ask'], ['test_webhook', 'R4', 'ask'],
    ];

    test('risque et politique de chaque outil', () => {
        expect(reportsTools.map(t => t.name).sort()).toEqual(table.map(r => r[0]).sort());
        for (const [name, risk, policy] of table) {
            expect([name, byName(name).risk, byName(name).defaultPolicy]).toEqual([name, risk, policy]);
            expect(byName(name).domain).toBe('reports');
        }
    });

    test('sensibles : e-mails, webhooks et suppressions ; jamais exécutés sans plan', () => {
        const manifest = buildToolManifest(reportsTools);
        expect(manifest.filter(m => m.sensitive).map(m => m.name).sort()).toEqual([
            'create_email_report', 'create_webhook', 'delete_email_report', 'delete_webhook',
            'send_test_email_report', 'test_webhook', 'update_email_report', 'update_webhook',
        ]);
        for (const [name] of table.filter(r => r[1] !== 'R0')) expect(shouldAutoExecute(byName(name))).toBe(false);
        for (const n of ['list_webhooks', 'get_webhook', 'get_email_report']) expect(shouldAutoExecute(byName(n))).toBe(true);
    });

    test('EX-8 : aucun outil ne régénère ni ne lit le secret ou l’URL d’un webhook', () => {
        const names = toolRegistry.map(t => t.name);
        expect(names.some(n => /regenerate|secret|webhook_url|webhook_token/.test(n))).toBe(false);
        const manifestText = JSON.stringify(buildToolManifest(reportsTools));
        expect(manifestText).not.toMatch(/"(secret|token|url)"/);
    });

    test('texte de tiers : listes, lecture de webhook et aperçu de rapport sont enveloppés', () => {
        for (const n of ['list_webhooks', 'get_webhook', 'preview_email_report']) {
            expect([n, byName(n).thirdPartyText, !!byName(n).untrusted]).toEqual([n, true, true]);
        }
    });

    test('create_webhook n’accepte pas de destinataire d’e-mail ni d’URL ; la signature reste optionnelle côté arguments', () => {
        const shape = JSON.stringify(buildToolManifest([byName('create_webhook')]));
        expect(shape).not.toMatch(/"(url|email|recipients?)"/);
    });

    test('le manifeste complet se génère et le registre est valide', () => {
        expect(registryProblems(toolRegistry)).toEqual([]);
        expect(() => buildToolManifest(toolRegistry)).not.toThrow();
    });
});
