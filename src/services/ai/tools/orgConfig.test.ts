import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { orgConfigTools, looksLikeSecret, originOnly } from './orgConfig.js';
import { isSensitiveTool } from '../toolSpec.js';
import { sanitizeToolPolicy } from '../toolPolicyGuard.js';
import { buildVersionedManifest } from '../toolManifest.js';
import { effectiveToolPolicy } from '../../aiRuntime/conversationTools.js';
import { toolRegistry } from '../toolRegistry.js';
import { withConfigTool } from '../../aiRuntime/actionPlanConfig.js';

// Outils de configuration (L17-conf, 15 §13.2, PC149) sans base : `change_org_settings` est sensible, jamais `auto`
// (même si l'org l'écrit en `auto` ou active « toujours accepter »), jamais exécuté par le runtime (`device_only`) ;
// `read_org_settings` ne modifie rien. Détection des secrets rejouée sur le vecteur `secret-paste-cases.json`.

const read = orgConfigTools.find((t) => t.name === 'read_org_settings')!;
const change = orgConfigTools.find((t) => t.name === 'change_org_settings')!;

describe('outils de configuration de l’org', () => {
    test('read_org_settings : serveur, non mutant, auto', () => {
        expect(read).toMatchObject({ category: 'server', mutating: false, risk: 'R0', runtime: 'yes' });
        expect(effectiveToolPolicy({}, read.name, read)).toBe('auto');
    });

    test('change_org_settings : sensible, ask même si l’org écrit auto (PC149)', () => {
        expect(isSensitiveTool(change)).toBe(true);
        expect(effectiveToolPolicy({}, change.name, change)).toBe('ask');
        expect(effectiveToolPolicy({ change_org_settings: 'auto' }, change.name, change)).toBe('ask');
        expect(sanitizeToolPolicy({ change_org_settings: 'auto' }).sensitiveAuto).toEqual(['change_org_settings']);
        expect(effectiveToolPolicy({ change_org_settings: 'deny' }, change.name, change)).toBe('deny');
    });

    test('change_org_settings : jamais exécuté par le runtime (absent du manifeste du runtime, pas de execute)', () => {
        expect(change.runtime).toBe('device_only');
        expect(change.category).toBe('client');
        expect(change.execute).toBeUndefined();
        const base = buildVersionedManifest(toolRegistry, { forRuntime: true });
        expect(base.tools.map((t) => t.name)).toContain('read_org_settings');
        expect(base.tools.map((t) => t.name)).not.toContain('change_org_settings');
        // Servi au runtime pour la seule disponibilité des kinds : marqué `device_only` (le worker ne le montre pas au
        // modèle et ne l'exécute pas), sensible ; même version que sans lui.
        const served = withConfigTool(base, toolRegistry);
        expect(served.version).toBe(base.version);
        expect(served.tools.find((t) => t.name === 'change_org_settings')).toMatchObject({ runtime: 'device_only', sensitive: true, category: 'client' });
    });

    test('aucun outil du registre n’écrit les réglages de l’org côté serveur', () => {
        // Seul `update_org` (G4 : nom, description, logo) touche l'org côté serveur ; modules, IA, politiques et clés
        // passent par l'appareil (kinds de configuration).
        const writers = toolRegistry.filter((t) => t.category === 'server' && t.mutating && /org_settings|org_config|ai_config|policy|opt_in|personal_provider|api_key/.test(t.name));
        expect(writers.map((t) => t.name)).toEqual([]);
    });
});

interface PasteCase { name: string; text?: string; parts?: string[]; secret: boolean }
const V = JSON.parse(readFileSync(join(import.meta.dir, '../../../../tests/vectors/org-config/secret-paste-cases.json'), 'utf8')) as { cases: PasteCase[] };

describe('détection de clé (vecteur secret-paste-cases.json)', () => {
    for (const c of V.cases) {
        test(c.name, () => {
            expect(looksLikeSecret(c.text ?? (c.parts ?? []).join(''))).toBe(c.secret);
        });
    }
});

describe('adresse lue par l’agent : schéma et hôte seulement (relecture m8)', () => {
    test('identifiants, chemin et paramètres retirés', () => {
        expect(originOnly('https://alice:pw@llm.example:8443/v1/chat?key=abc#x')).toBe('https://llm.example:8443');
        expect(originOnly('http://llm.exemple.fr/v1')).toBe('http://llm.exemple.fr');
        expect(originOnly('pas une adresse')).toBe('[masqué]');
        expect(originOnly('javascript:alert(1)')).toBe('[masqué]');
        expect(originOnly(undefined)).toBeUndefined();
    });
});
