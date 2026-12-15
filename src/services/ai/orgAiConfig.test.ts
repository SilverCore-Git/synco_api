import { describe, expect, test } from 'bun:test';
import {
    AiConfigError, applyAiConfigUpdate, getProviderApiKey, normalizeAiConfig, resolveProvider,
} from './orgAiConfig.js';

describe('normalizeAiConfig', () => {
    test('absence de config → local activé par défaut', () => {
        const cfg = normalizeAiConfig(undefined);
        expect(cfg.defaultProvider).toBe('local');
        expect(cfg.providers.local?.enabled).toBe(true);
        expect(cfg.reasoningEffort).toBe('medium');
    });

    test('format historique → un seul provider activé, défaut identique', () => {
        const cfg = normalizeAiConfig({ provider: 'openai', modelId: 'gpt-4o', reasoningEffort: 'high', hasApiKey: true });
        expect(cfg.defaultProvider).toBe('openai');
        expect(cfg.reasoningEffort).toBe('high');
        expect(cfg.providers.openai).toEqual({ enabled: true, modelId: 'gpt-4o', models: ['gpt-4o'] });
        expect(cfg.providers.local).toBeUndefined();
    });

    test('v2 : un défaut désactivé retombe sur le premier provider activé', () => {
        const cfg = normalizeAiConfig({
            defaultProvider: 'openai',
            providers: { openai: { enabled: false }, mistral: { enabled: true, modelId: 'm' } },
        });
        expect(cfg.defaultProvider).toBe('mistral');
    });

    test('v2 : ignore les providers inconnus et ne reprend jamais hasApiKey du client', () => {
        const cfg = normalizeAiConfig({
            defaultProvider: 'openai',
            providers: { openai: { enabled: true, hasApiKey: true }, evil: { enabled: true } },
        });
        expect(cfg.providers).toEqual({ openai: { enabled: true } });
    });
});

describe('applyAiConfigUpdate', () => {
    test('migre la clé unique historique vers son provider et la retire de aiApiKey', () => {
        const res = applyAiConfigUpdate(
            { defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'gpt-4o' }, gemini: { enabled: true, modelId: 'g', apiKey: 'gem-key' } } },
            { activeModulesAiConfig: { provider: 'openai', modelId: 'gpt-4o' }, aiApiKey: 'legacy-openai' },
        );
        expect(JSON.parse(res.providerKeysJson!)).toEqual({ openai: 'legacy-openai', gemini: 'gem-key' });
        const providers = res.storedConfig.providers as any;
        expect(providers.openai.hasApiKey).toBe(true);
        expect(providers.gemini.hasApiKey).toBe(true);
    });

    test('un champ apiKey vide laisse la clé existante, null la supprime', () => {
        const current = {
            activeModulesAiConfig: { providers: { openai: { enabled: true } }, defaultProvider: 'openai' },
            aiProviderKeys: JSON.stringify({ openai: 'k1' }),
        };
        const kept = applyAiConfigUpdate({ defaultProvider: 'openai', providers: { openai: { enabled: true, apiKey: '' } } }, current);
        expect(JSON.parse(kept.providerKeysJson!)).toEqual({ openai: 'k1' });
        const removed = applyAiConfigUpdate({ defaultProvider: 'openai', providers: { openai: { enabled: true, apiKey: null } } }, current);
        expect(removed.providerKeysJson).toBeNull();
    });

    test('désactiver un provider conserve sa clé (réactivation sans ressaisie) mais la marque comme présente', () => {
        const res = applyAiConfigUpdate(
            { defaultProvider: 'local', providers: { local: { enabled: true }, openai: { enabled: false } } },
            { activeModulesAiConfig: { providers: { openai: { enabled: true } } }, aiProviderKeys: JSON.stringify({ openai: 'k1' }) },
        );
        expect(JSON.parse(res.providerKeysJson!)).toEqual({ openai: 'k1' });
        expect((res.storedConfig.providers as any).openai.hasApiKey).toBe(true);
    });

    test("l'ancien client (format historique + apiKey) reste accepté", () => {
        const res = applyAiConfigUpdate(
            { provider: 'mistral', modelId: 'm', apiKey: 'mk' },
            { activeModulesAiConfig: {}, aiApiKey: null },
        );
        expect(JSON.parse(res.providerKeysJson!)).toEqual({ mistral: 'mk' });
        expect(res.storedConfig.provider).toBe('mistral');
    });

    test('les champs à plat du provider par défaut sont miroités pour les anciens lecteurs', () => {
        const res = applyAiConfigUpdate(
            { defaultProvider: 'gateway', providers: { gateway: { enabled: true, gatewayUrl: 'https://gw', modelId: 'llama' } } },
            { activeModulesAiConfig: {} },
        );
        expect(res.storedConfig).toMatchObject({ provider: 'gateway', gatewayUrl: 'https://gw', modelId: 'llama' });
    });

    test("aucune clé en clair ne se retrouve dans la config stockée", () => {
        const res = applyAiConfigUpdate(
            { defaultProvider: 'openai', providers: { openai: { enabled: true, apiKey: 'sk-secret' } } },
            { activeModulesAiConfig: {} },
        );
        expect(JSON.stringify(res.storedConfig)).not.toContain('sk-secret');
    });
});

describe('getProviderApiKey', () => {
    test('config encore historique : aiApiKey appartient au provider historique seulement', () => {
        const stored = { activeModulesAiConfig: { provider: 'openai' }, aiApiKey: 'legacy' };
        expect(getProviderApiKey(stored, 'openai')).toBe('legacy');
        expect(getProviderApiKey(stored, 'mistral')).toBeUndefined();
    });

    test("après migration, aiApiKey n'est plus une source (pas de clé servie au mauvais provider)", () => {
        const stored = {
            activeModulesAiConfig: { providers: { openai: { enabled: true } }, defaultProvider: 'openai' },
            aiApiKey: 'stale',
            aiProviderKeys: JSON.stringify({ mistral: 'mk' }),
        };
        expect(getProviderApiKey(stored, 'openai')).toBeUndefined();
        expect(getProviderApiKey(stored, 'mistral')).toBe('mk');
    });
});

describe('resolveProvider', () => {
    const cfg = {
        defaultProvider: 'openai',
        reasoningEffort: 'low',
        providers: { openai: { enabled: true, modelId: 'gpt' }, mistral: { enabled: true, modelId: 'm' }, gemini: { enabled: false } },
    };

    test('sans demande → défaut de l\'org et effort de l\'org', () => {
        const r = resolveProvider(cfg);
        expect(r).toMatchObject({ ok: true, provider: 'openai', reasoningEffort: 'low' });
    });

    test('provider et effort demandés par l\'utilisateur', () => {
        const r = resolveProvider(cfg, 'mistral', 'high');
        expect(r).toMatchObject({ ok: true, provider: 'mistral', reasoningEffort: 'high' });
    });

    test('provider désactivé ou inconnu refusé', () => {
        expect(resolveProvider(cfg, 'gemini')).toMatchObject({ ok: false, status: 400 });
        expect(resolveProvider(cfg, 'nope')).toMatchObject({ ok: false, status: 400 });
    });

    test('effort invalide → retombe sur celui de l\'org', () => {
        expect(resolveProvider(cfg, undefined, 'ultra')).toMatchObject({ ok: true, reasoningEffort: 'low' });
    });
});

describe('gatewayUrl (FC5)', () => {
    test('refuse http, identifiants, query et fragment', () => {
        for (const bad of ['http://ia.example.com', 'https://u:p@ia.example.com', 'https://ia.example.com/?x=1', 'https://ia.example.com/#a', 'nope'])
            expect(() => applyAiConfigUpdate({ provider: 'gateway', gatewayUrl: bad }, { activeModulesAiConfig: undefined })).toThrow(AiConfigError);
    });

    test('accepte et canonicalise une URL https', () => {
        const { storedConfig } = applyAiConfigUpdate({ provider: 'gateway', gatewayUrl: 'https://ia.example.com/v1/' }, { activeModulesAiConfig: undefined });
        expect(normalizeAiConfig(storedConfig).providers.gateway?.gatewayUrl).toBe('https://ia.example.com/v1');
    });

    test('liste blanche AI_GATEWAY_ALLOWED_ORIGINS appliquée à l\'écriture et à la lecture', () => {
        process.env.AI_GATEWAY_ALLOWED_ORIGINS = 'https://ia.synco.one';
        try {
            expect(() => applyAiConfigUpdate({ provider: 'gateway', gatewayUrl: 'https://evil.example.com' }, { activeModulesAiConfig: undefined })).toThrow(AiConfigError);
            expect(normalizeAiConfig({ provider: 'gateway', gatewayUrl: 'https://evil.example.com' }).providers.gateway?.gatewayUrl).toBeUndefined();
            expect(normalizeAiConfig({ provider: 'gateway', gatewayUrl: 'https://ia.synco.one' }).providers.gateway?.gatewayUrl).toBe('https://ia.synco.one');
        } finally { delete process.env.AI_GATEWAY_ALLOWED_ORIGINS; }
    });
});

describe('sous-clé runtime (refonte Synco AI, 07 §6)', () => {
    const runtime = { enabled: true, members: 'list', memberIds: ['u1'], maxDelegationDays: 3, toolPolicy: { create_task: 'ask' }, limits: { maxStepsPerTurn: 10 } };

    test('normalizeAiConfig conserve runtime (v2 et format historique)', () => {
        expect(normalizeAiConfig({ providers: { openai: { enabled: true } }, runtime }).runtime?.memberIds).toEqual(['u1']);
        expect(normalizeAiConfig({ provider: 'openai', runtime }).runtime?.maxDelegationDays).toBe(3);
        expect(normalizeAiConfig({ providers: {} }).runtime).toBeUndefined();
    });

    test('applyAiConfigUpdate écrit la forme normalisée', () => {
        const { storedConfig } = applyAiConfigUpdate({ providers: { openai: { enabled: true } }, runtime: { ...runtime, extra: 'x' } }, { activeModulesAiConfig: undefined });
        expect(storedConfig.runtime).toEqual({
            enabled: true, members: 'list', memberIds: ['u1'], maxDelegationDays: 3, toolPolicy: { create_task: 'ask' },
            limits: {
                maxStepsPerTurn: 10, maxTokensPerConversation: 2_000_000, maxTokensPerTurn: 300_000, maxTurnDurationSecs: 1_800, maxOutputTokensPerCall: 4_096,
                confirmationTimeoutSecs: 604_800, keyTimeoutSecs: 604_800, maxSubagentsPerTurn: 8, maxStrongTokensPerTurn: 100_000,
            },
        });
    });

    test('délais awaiting_* de l\'org conservés (09 §3, Q14 a) ; ancien format sans eux : 7 jours', () => {
        const withWaits = { ...runtime, limits: { confirmationTimeoutSecs: 3_600, keyTimeoutSecs: 86_400 } };
        expect(normalizeAiConfig({ providers: {}, runtime: withWaits }).runtime?.limits).toMatchObject({ confirmationTimeoutSecs: 3_600, keyTimeoutSecs: 86_400 });
        expect(applyAiConfigUpdate({ providers: {}, runtime: withWaits }, { activeModulesAiConfig: undefined }).storedConfig.runtime)
            .toMatchObject({ limits: { confirmationTimeoutSecs: 3_600, keyTimeoutSecs: 86_400 } });
        expect(normalizeAiConfig({ providers: {}, runtime }).runtime?.limits).toMatchObject({ confirmationTimeoutSecs: 604_800, keyTimeoutSecs: 604_800 });
    });

    test('Q19 (L03d) : délais awaiting_* sous 1 h ramenés à 1 h à l’enregistrement', () => {
        const tooShort = { ...runtime, limits: { confirmationTimeoutSecs: 1, keyTimeoutSecs: 600 } };
        expect(applyAiConfigUpdate({ providers: {}, runtime: tooShort }, { activeModulesAiConfig: undefined }).storedConfig.runtime)
            .toMatchObject({ limits: { confirmationTimeoutSecs: 3_600, keyTimeoutSecs: 3_600 } });
    });

    test('un client qui ignore runtime ne l\'efface pas ; runtime: null le supprime', () => {
        const current = { activeModulesAiConfig: { providers: {}, runtime } };
        expect((applyAiConfigUpdate({ providers: { openai: { enabled: true } } }, current).storedConfig.runtime as { enabled: boolean }).enabled).toBe(true);
        expect(applyAiConfigUpdate({ providers: { openai: { enabled: true } }, runtime: null }, current).storedConfig.runtime).toBeUndefined();
    });
});

describe('URL de passerelle canonique ≤ 255 caractères (relecture M7)', () => {
    test('refusée en configuration au-delà', () => {
        const long = `https://gateway.example.com/${'a'.repeat(240)}`;
        expect(() => applyAiConfigUpdate({ providers: { gateway: { enabled: true, gatewayUrl: long } } }, { activeModulesAiConfig: undefined })).toThrow();
        const ok = `https://gateway.example.com/${'a'.repeat(200)}`;
        expect((applyAiConfigUpdate({ providers: { gateway: { enabled: true, gatewayUrl: ok } } }, { activeModulesAiConfig: undefined }).storedConfig.providers as Record<string, { gatewayUrl?: string }>).gateway?.gatewayUrl).toBe(ok);
    });
});

describe('anthropic (PC153)', () => {
    test('ancien aiConfig sans anthropic : lu sans erreur, rien d\'ajouté ; le défaut ne devient jamais anthropic', () => {
        const old = { defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'gpt-4o' }, local: { enabled: true } } };
        const cfg = normalizeAiConfig(old);
        expect(cfg.providers.anthropic).toBeUndefined();
        expect(cfg.defaultProvider).toBe('openai');
        expect(resolveProvider(old, 'anthropic')).toMatchObject({ ok: false, status: 400 });
    });

    test('v2 avec anthropic : paliers et clé suivent les autres fournisseurs', () => {
        const res = applyAiConfigUpdate(
            { defaultProvider: 'anthropic', providers: { anthropic: { enabled: true, modelId: 'claude-sonnet-5-5', lightModelId: 'claude-haiku-5-5', strongModelId: 'claude-opus-5-5', apiKey: 'sk-ant-x' } } },
            { activeModulesAiConfig: undefined },
        );
        expect(JSON.parse(res.providerKeysJson!)).toEqual({ anthropic: 'sk-ant-x' });
        expect((res.storedConfig.providers as any).anthropic).toMatchObject({ enabled: true, lightModelId: 'claude-haiku-5-5', hasApiKey: true });
        expect(res.normalized.defaultProvider).toBe('anthropic');
        expect(getProviderApiKey({ activeModulesAiConfig: res.storedConfig, aiProviderKeys: res.providerKeysJson }, 'anthropic')).toBe('sk-ant-x');
    });
});

describe('consentement cloud externe', () => {
    test('la case cochée est gardée ; absente ou autre chose que true = non cochée', () => {
        const res = applyAiConfigUpdate(
            { defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'gpt-4o', apiKey: 'sk-x', acceptedCloud: true }, mistral: { enabled: true, modelId: 'm', apiKey: 'k', acceptedCloud: 'oui' } } },
            { activeModulesAiConfig: null },
        );
        const providers = res.storedConfig.providers as any;
        expect(providers.openai.acceptedCloud).toBe(true);
        expect(providers.mistral.acceptedCloud).toBeUndefined();
        expect(normalizeAiConfig(res.storedConfig).providers.openai?.acceptedCloud).toBe(true);
    });
});
