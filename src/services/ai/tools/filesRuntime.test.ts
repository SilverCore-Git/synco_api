import { describe, expect, test } from 'bun:test';
import { getToolSpec, registryProblems, toolRegistry } from '../toolRegistry.js';
import { buildToolManifest } from '../toolManifest.js';
import { isHiddenFromRuntime } from '../toolSpec.js';

// Outils de fichiers et runtime (L15-cdn, relais CDN étape 2) : seule la LECTURE est confiée au worker, par le relais
// du superviseur (runtime 10 §4.3) ; l'écriture et la création restent à l'appareil (aucune route d'envoi sur le canal).
describe('fichiers : ce que le runtime exécute', () => {
    test('read_file : lu par le worker (relais CDN), R0 auto, texte de tiers enveloppé', () => {
        const spec = getToolSpec('read_file')!;
        expect(spec.category).toBe('client');
        expect(spec.runtime).toBe('yes');
        expect(isHiddenFromRuntime(spec)).toBe(false);
        expect(spec.risk).toBe('R0');
        expect(spec.defaultPolicy).toBe('auto');
        expect(spec.mutating).toBe(false);
        expect(spec.thirdPartyText).toBe(true);
        expect(spec.untrusted).toBe('file');
        expect(spec.parameters.safeParse({ fileId: 'f1', maxBytes: 262144 }).success).toBe(true);
        expect(spec.parameters.safeParse({ fileId: 'f1', maxBytes: 262145 }).success).toBe(false);
        expect(spec.parameters.safeParse({ maxBytes: 10 }).success).toBe(false);
    });

    test('écriture, création et gestes sans route du canal : toujours à l\'appareil', () => {
        for (const name of ['update_text_file', 'create_file', 'create_folder']) {
            const spec = getToolSpec(name);
            if (spec) expect({ name, runtime: spec.runtime }).toEqual({ name, runtime: 'device_only' });
        }
        expect(getToolSpec('update_text_file')!.runtime).toBe('device_only');
        expect(registryProblems(toolRegistry)).toEqual([]);
    });

    test('le manifeste servi au runtime contient read_file, jamais update_text_file', () => {
        const manifest = buildToolManifest(toolRegistry).filter((t) => !isHiddenFromRuntime(getToolSpec(t.name) ?? {}));
        const names = manifest.map((t) => t.name);
        expect(names).toContain('read_file');
        expect(names).not.toContain('update_text_file');
    });
});
