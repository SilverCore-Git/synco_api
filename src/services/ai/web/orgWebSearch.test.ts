import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { applyAiConfigUpdate, AiConfigError, normalizeAiConfig } from '../orgAiConfig.js';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '@/services/aiRuntime/conversationTestApp.js';
import { W, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { setApiWebSearchServiceForTests, type WebSearchService } from './webSearchConfig.js';
import { webSearchServiceFor } from './webSearchResolver.js';
import { normalizeOrgWebSearch, ORG_WEB_BASE_URLS, parseWebSearchKeys } from './orgWebSearch.js';

// Service de recherche web déclaré par l'org (paramètres Synco AI) : écriture de la config et des clés chiffrées,
// conservation par les clients anciens, refus sans clé, et choix du service (org > défaut de Synco).

const BASE = { defaultProvider: 'local', providers: { local: { enabled: true } } };
const EMPTY = { activeModulesAiConfig: BASE, aiProviderKeys: null, webSearchKeys: null };

describe('applyAiConfigUpdate : webSearch', () => {
    test('service + clé : config sans la clé, clé dans webSearchKeys', () => {
        const u = applyAiConfigUpdate({ ...BASE, webSearch: { provider: 'brave', apiKey: ' bk ' } }, EMPTY);
        expect(u.storedConfig.webSearch).toEqual({ provider: 'brave', hasApiKey: true });
        expect(JSON.stringify(u.storedConfig)).not.toContain('bk');
        expect(parseWebSearchKeys(u.webSearchKeysJson)).toEqual({ brave: 'bk' });
    });

    test('service sans clé : refusé', () => {
        expect(() => applyAiConfigUpdate({ ...BASE, webSearch: { provider: 'linkup' } }, EMPTY)).toThrow(AiConfigError);
    });

    test('service inconnu ou SearXNG : refusé', () => {
        for (const provider of ['searxng', 'google']) {
            expect(() => applyAiConfigUpdate({ ...BASE, webSearch: { provider, apiKey: 'k' } }, EMPTY)).toThrow(AiConfigError);
        }
    });

    test('clé avec retour à la ligne : refusée', () => {
        expect(() => applyAiConfigUpdate({ ...BASE, webSearch: { provider: 'brave', apiKey: 'a\nb' } }, EMPTY)).toThrow(AiConfigError);
    });

    test('client ancien (webSearch absent) : service et clés conservés', () => {
        const stored = { activeModulesAiConfig: { ...BASE, webSearch: { provider: 'brave', hasApiKey: true } }, aiProviderKeys: null, webSearchKeys: JSON.stringify({ brave: 'bk' }) };
        const u = applyAiConfigUpdate(BASE, stored);
        expect(u.storedConfig.webSearch).toEqual({ provider: 'brave', hasApiKey: true });
        expect(parseWebSearchKeys(u.webSearchKeysJson)).toEqual({ brave: 'bk' });
    });

    test('changement de service : la clé de l\'ancien reste, réutilisée au retour', () => {
        const stored = { activeModulesAiConfig: { ...BASE, webSearch: { provider: 'brave' } }, aiProviderKeys: null, webSearchKeys: JSON.stringify({ brave: 'bk' }) };
        const toLinkup = applyAiConfigUpdate({ ...BASE, webSearch: { provider: 'linkup', apiKey: 'lk' } }, stored);
        expect(parseWebSearchKeys(toLinkup.webSearchKeysJson)).toEqual({ brave: 'bk', linkup: 'lk' });
        const back = applyAiConfigUpdate({ ...BASE, webSearch: { provider: 'brave' } }, { ...stored, webSearchKeys: toLinkup.webSearchKeysJson });
        expect(back.storedConfig.webSearch).toEqual({ provider: 'brave', hasApiKey: true });
    });

    test('changement vers un service sans clé enregistrée : refusé', () => {
        const stored = { activeModulesAiConfig: { ...BASE, webSearch: { provider: 'brave' } }, aiProviderKeys: null, webSearchKeys: JSON.stringify({ brave: 'bk' }) };
        expect(() => applyAiConfigUpdate({ ...BASE, webSearch: { provider: 'mojeek' } }, stored)).toThrow(AiConfigError);
    });

    test('webSearch: null : service et toutes les clés retirés', () => {
        const stored = { activeModulesAiConfig: { ...BASE, webSearch: { provider: 'brave' } }, aiProviderKeys: null, webSearchKeys: JSON.stringify({ brave: 'bk', linkup: 'lk' }) };
        const u = applyAiConfigUpdate({ ...BASE, webSearch: null }, stored);
        expect(u.storedConfig.webSearch).toBeUndefined();
        expect(u.webSearchKeysJson).toBeNull();
    });

    test('hasApiKey du client ignoré, lecture tolérante', () => {
        expect(normalizeOrgWebSearch({ provider: 'brave', hasApiKey: true, baseUrl: 'https://evil.example' })).toEqual({ provider: 'brave' });
        expect(normalizeOrgWebSearch('brave')).toBeUndefined();
        expect(normalizeAiConfig({ ...BASE, webSearch: { provider: 'nope' } }).webSearch).toBeUndefined();
    });
});

describe('webSearchServiceFor', () => {
    const SYNCO: WebSearchService = { provider: 'linkup', baseUrl: 'https://api.linkup.so', key: 'synco', allowPrivate: false, fetchEnabled: true };
    let fake: FakeDb;

    beforeEach(() => {
        fake = new FakeDb();
        seedWorld(fake);
        setApiWebSearchServiceForTests(SYNCO);
    });
    afterEach(() => setApiWebSearchServiceForTests(undefined));

    const org = () => fake.rows('organization').find((o) => o.id === W.O1)!;
    const resolve = async () => webSearchServiceFor(await makeCtx(makeTestDeps(fake).deps), W.O1);

    test('sans service de l\'org : celui de Synco', async () => {
        expect(await resolve()).toEqual(SYNCO);
    });

    test('service de l\'org : URL fixe et clé de l\'org', async () => {
        org().activeModules = { aiConfig: { ...BASE, webSearch: { provider: 'brave', hasApiKey: true } } };
        org().webSearchKeys = JSON.stringify({ brave: 'bk' });
        expect(await resolve()).toEqual({ provider: 'brave', baseUrl: ORG_WEB_BASE_URLS.brave, key: 'bk', allowPrivate: false, fetchEnabled: true });
    });

    test('service de l\'org sans clé : aucun service, jamais celui de Synco', async () => {
        org().activeModules = { aiConfig: { ...BASE, webSearch: { provider: 'brave' } } };
        org().webSearchKeys = null;
        expect(await resolve()).toBeNull();
    });
});
