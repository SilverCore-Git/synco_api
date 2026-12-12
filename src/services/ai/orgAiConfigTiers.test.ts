import { describe, expect, test } from 'bun:test';
import {
    allowedModelIds,
    allowedPersonalKinds,
    applyAiConfigUpdate,
    normalizeAiConfig,
    resolveModel,
    tierModels,
} from './orgAiConfig.js';

// Paliers de modèles (15 §6.3) et types de fournisseurs personnels (15 §12.2) : formats rétrocompatibles.

const empty = { activeModulesAiConfig: undefined as unknown, aiApiKey: null, aiProviderKeys: null };

describe('paliers : ancien format lu light = strong = main, réécrit sans perte', () => {
    test('ancien aiConfig v2 (sans paliers) : light = strong = main ; aucun champ de palier inventé à la réécriture — échoue si l\'ancien format casse', () => {
        const old = { defaultProvider: 'openai', reasoningEffort: 'medium', providers: { openai: { enabled: true, modelId: 'gpt-main', hasApiKey: true } } };
        const cfg = normalizeAiConfig(old);
        expect(tierModels(cfg.providers.openai)).toEqual({ light: 'gpt-main', main: 'gpt-main', strong: 'gpt-main' });
        expect(allowedModelIds(cfg.providers.openai)).toEqual(['gpt-main']);
        const stored = applyAiConfigUpdate(old, { ...empty, activeModulesAiConfig: old }).storedConfig as { providers: { openai: Record<string, unknown> } };
        expect(stored.providers.openai).toEqual({ enabled: true, modelId: 'gpt-main', models: ['gpt-main'], hasApiKey: false });
        expect(stored.providers.openai).not.toHaveProperty('lightModelId');
        expect(stored.providers.openai).not.toHaveProperty('strongModelId');
    });

    test('format historique à plat : lu comme avant, paliers absents', () => {
        const cfg = normalizeAiConfig({ provider: 'mistral', modelId: 'mistral-large' });
        expect(tierModels(cfg.providers.mistral)).toEqual({ light: 'mistral-large', main: 'mistral-large', strong: 'mistral-large' });
    });

    test('paliers posés : conservés, bornés à 512 caractères, écrits seulement s\'ils sont posés ; les champs à plat du défaut restent pour les anciens clients', () => {
        const stored = applyAiConfigUpdate({
            defaultProvider: 'openai',
            providers: { openai: { enabled: true, modelId: 'gpt-main', lightModelId: 'gpt-mini', strongModelId: 'x'.repeat(600) }, mistral: { enabled: true, modelId: 'm' } },
        }, empty).storedConfig as { provider: string; modelId: string; providers: { openai: { lightModelId: string; strongModelId: string }; mistral: Record<string, unknown> } };
        expect(stored.providers.openai.lightModelId).toBe('gpt-mini');
        expect(stored.providers.openai.strongModelId).toHaveLength(512);
        expect(stored.providers.mistral).not.toHaveProperty('lightModelId');
        expect(stored).toMatchObject({ provider: 'openai', modelId: 'gpt-main' });
        expect(stored).not.toHaveProperty('lightModelId'); // les champs à plat ne portent pas les paliers
    });

    test('allowedModelIds : dédoublonné, jamais un nom hors de la liste et des trois paliers', () => {
        expect(allowedModelIds({ enabled: true, modelId: 'a', lightModelId: 'b', strongModelId: 'a' })).toEqual(['a', 'b']);
        expect(allowedModelIds({ enabled: true, modelId: 'a', models: ['c', 'a'] })).toEqual(['c', 'a']);
        expect(allowedModelIds({ enabled: true })).toEqual([]);
        expect(tierModels({ modelId: 'a', lightModelId: 'b' })).toEqual({ light: 'b', main: 'a', strong: 'a' });
    });

    test('un palier vide ou non textuel est ignoré (retombe sur main)', () => {
        const cfg = normalizeAiConfig({ providers: { openai: { enabled: true, modelId: 'a', lightModelId: '', strongModelId: 42 } } });
        expect(tierModels(cfg.providers.openai)).toEqual({ light: 'a', main: 'a', strong: 'a' });
    });
});

describe('aiConfig.personalProviders (15 §12.2)', () => {
    const stored = { defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'a' } }, personalProviders: { allowedKinds: ['openai', 'custom'] } };

    test('absent = tous les types (dont anthropic, PC153)', () => {
        expect(allowedPersonalKinds(normalizeAiConfig({ providers: { openai: { enabled: true, modelId: 'a' } } }))).toEqual(['openai', 'mistral', 'gemini', 'anthropic', 'custom', 'gateway']);
    });

    test('types inconnus ou `local` ignorés ; dédoublonné', () => {
        const cfg = normalizeAiConfig({ ...stored, personalProviders: { allowedKinds: ['openai', 'local', 'openai', 'nimporte', 3] } });
        expect(cfg.personalProviders).toEqual({ allowedKinds: ['openai'] });
    });

    test('un client ancien qui renvoie aiConfig SANS le champ ne l\'efface pas — échoue si le champ est perdu à l\'enregistrement', () => {
        const incoming = { defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'b' } } };
        const out = applyAiConfigUpdate(incoming, { ...empty, activeModulesAiConfig: stored }).storedConfig as { personalProviders?: unknown };
        expect(out.personalProviders).toEqual({ allowedKinds: ['openai', 'custom'] });
    });

    test('`personalProviders: null` explicite le retire (retour aux cinq types)', () => {
        const out = applyAiConfigUpdate({ ...stored, personalProviders: null }, { ...empty, activeModulesAiConfig: stored }).storedConfig as { personalProviders?: unknown };
        expect(out.personalProviders).toBeUndefined();
    });

    test('un nouveau réglage remplace l\'ancien', () => {
        const out = applyAiConfigUpdate({ ...stored, personalProviders: { allowedKinds: ['gemini'] } }, { ...empty, activeModulesAiConfig: stored }).storedConfig as { personalProviders: unknown };
        expect(out.personalProviders).toEqual({ allowedKinds: ['gemini'] });
    });

    test('la sous-clé runtime est conservée à côté (aucune régression sur le champ de L02)', () => {
        const withRuntime = { ...stored, runtime: { enabled: true } };
        const out = applyAiConfigUpdate({ defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'a' } } }, { ...empty, activeModulesAiConfig: withRuntime }).storedConfig as { runtime?: unknown; personalProviders?: unknown };
        expect(out.runtime).toBeDefined();
        expect(out.personalProviders).toBeDefined();
    });
});

describe('liste de modèles autorisés (plusieurs modèles par fournisseur)', () => {
    test('liste écrite telle quelle, défaut et paliers ajoutés s\'ils manquent, entrées invalides et doublons retirés', () => {
        const cfg = normalizeAiConfig({ defaultProvider: 'openai', providers: { openai: {
            enabled: true, modelId: 'gpt-main', strongModelId: 'gpt-big', models: ['gpt-a', 'gpt-a', 'avec espace', 42, '', 'gpt-b'],
        } } });
        expect(cfg.providers.openai?.models).toEqual(['gpt-a', 'gpt-b', 'gpt-main', 'gpt-big']);
    });

    test('sans modelId, le premier de la liste est le défaut ; liste bornée', () => {
        const many = Array.from({ length: 80 }, (_, i) => `m${i}`);
        const e = normalizeAiConfig({ defaultProvider: 'openai', providers: { openai: { enabled: true, models: many } } }).providers.openai!;
        expect(e.modelId).toBe('m0');
        expect(e.models).toHaveLength(50);
    });

    test('resolveModel : défaut sans demande, modèle de la liste accepté, hors liste refusé', () => {
        const e = { enabled: true, modelId: 'a', models: ['a', 'b'] };
        expect(resolveModel(e)).toBe('a');
        expect(resolveModel(e, '')).toBe('a');
        expect(resolveModel(e, 'b')).toBe('b');
        expect(resolveModel(e, 'z')).toBeNull();
        expect(resolveModel(e, 42)).toBeNull();
    });

    test('un modèle retiré de la liste n\'est plus autorisé à la réécriture (ce que le client envoie fait foi)', () => {
        const before = { defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'a', models: ['a', 'b'] } } };
        const after = applyAiConfigUpdate({ defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'a', models: ['a'] } } }, { ...empty, activeModulesAiConfig: before });
        expect(allowedModelIds(after.normalized.providers.openai)).toEqual(['a']);
    });
});
