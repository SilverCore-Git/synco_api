import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import type { BuiltEmail } from '../services/emailBuilder.js';
import { DAY_MS } from './purgeEngine.js';
import type { PrivacyMessenger } from './privacyMessenger.js';
import {
    EXPORTS_PER_DAY,
    ExportRefused,
    generateExport,
    getExport,
    listOwnExports,
    resumePendingExports,
    startExport,
    type ExportArchive,
} from './exportService.js';
import { OTHERS_COLUMNS, SECRET_FIELD, buildInventory, ownerColumns, subjectWhere } from './subjectData.js';

let fake: FakeDb;
let sent: Array<{ to: string; mail: BuiltEmail }>;
const messenger: PrivacyMessenger = {
    async notify() {},
    async email(to, mail) {
        sent.push({ to, mail });
        return true;
    },
};
const deps = () => ({ db: fake.asDb(), now: () => fake.now(), messenger });
const code = async (promise: Promise<unknown>): Promise<string> => {
    try {
        await promise;
        return 'no_error';
    } catch (error) {
        return error instanceof ExportRefused ? error.code : `autre:${String(error)}`;
    }
};

beforeEach(() => {
    fake = new FakeDb();
    sent = [];
    fake.seed('user', { id: 'alice', email: 'alice@example.org', name: 'Alice' });
    fake.seed('user', { id: 'bob', email: 'bob@example.org', name: 'Bob' });
});

describe('périmètre de la personne', () => {
    test('colonnes propriétaires : cascade et explicit seulement, jamais les listes ni les colonnes d\'autrui', () => {
        expect(ownerColumns('Notification')).toEqual(['userId']);
        expect(OTHERS_COLUMNS.has('Notification.senderId')).toBe(true);
        expect(ownerColumns('DMMessage')).toEqual(['senderId']);
        expect(ownerColumns('WorkSpace')).toEqual([]);
        expect(ownerColumns('Thread')).toEqual([]);
        expect(subjectWhere('User', 'alice')).toEqual({ id: 'alice' });
        expect(subjectWhere('WorkSpace', 'alice')).toBeNull();
        expect(subjectWhere('Message', 'alice')).toEqual({ OR: [{ senderId: 'alice' }, { webhookCreatorId: 'alice' }] });
    });

    test('inventaire : nombre de lignes de la personne, pas celles des autres ; pas de date par défaut', async () => {
        fake.seed('notification', { id: 'n1', userId: 'alice', type: 'MESSAGE', title: 't', body: 'b' });
        fake.seed('notification', { id: 'n2', userId: 'alice', type: 'MESSAGE', title: 't', body: 'b' });
        fake.seed('notification', { id: 'n3', userId: 'bob', type: 'MESSAGE', title: 't', body: 'b' });
        const inventory = await buildInventory(fake.asDb(), 'alice', { withNextDeletion: false });
        expect(inventory.find((item) => item.dataTypeId === 'notifications')?.count).toBe(2);
        expect(inventory.find((item) => item.dataTypeId === 'account.profile')?.count).toBe(1);
        expect(inventory.every((item) => !('nextDeletionAt' in item))).toBe(true);
        expect(inventory.filter((item) => item.outside).every((item) => item.count === null)).toBe(true);
    });

    test('« prochaine suppression » (côté personne) = plus ancienne ligne + durée', async () => {
        const old = new Date(fake.now().getTime() - 10 * DAY_MS);
        fake.seed('notification', { id: 'n1', userId: 'alice', type: 'MESSAGE', title: 't', body: 'b', isRead: true, readAt: old });
        const inventory = await buildInventory(fake.asDb(), 'alice', { withNextDeletion: true });
        expect(inventory.find((item) => item.dataTypeId === 'notifications')?.nextDeletionAt).toBe(new Date(old.getTime() + 35 * DAY_MS).toISOString());
    });

    test('les champs secrets ne sont jamais exportés', () => {
        for (const name of ['token', 'accessToken', 'refreshToken', 'secret', 'password', 'apiKey']) expect(SECRET_FIELD.test(name)).toBe(true);
        expect(SECRET_FIELD.test('encryptedKey')).toBe(false);
    });
});

describe('export asynchrone', () => {
    test("seulement les lignes de la personne, jamais celles d'une autre ; archive lisible (README + un fichier par type)", async () => {
        fake.seed('notification', { id: 'n1', userId: 'alice', type: 'MESSAGE', title: 'pour alice', body: 'b' });
        fake.seed('notification', { id: 'n2', userId: 'bob', type: 'MESSAGE', title: 'POUR BOB', body: 'b' });
        const { id } = await startExport(deps(), 'alice', null);
        await generateExport(deps(), id);
        const { view, archive } = await getExport(fake.asDb(), 'alice', id, { download: true }, fake.now());
        expect(view.status).toBe('READY');
        const parsed = JSON.parse(archive ?? '{}') as ExportArchive;
        expect(parsed.format).toBe('synco-export-v1');
        expect(Object.keys(parsed.files)).toContain('LISEZMOI.txt');
        const text = JSON.stringify(parsed);
        expect(text).toContain('pour alice');
        expect(text).not.toContain('POUR BOB');
        expect(text).not.toContain('bob@example.org');
        expect(text).toContain('alice@example.org');
    });

    test("livré à la personne : e-mail buildEmail sans pièce jointe ni contenu", async () => {
        const { id } = await startExport(deps(), 'alice', null);
        await generateExport(deps(), id);
        expect(sent).toHaveLength(1);
        expect(sent[0]!.to).toBe('alice@example.org');
        expect(sent[0]!.mail.html).toContain('<table');
        expect(sent[0]!.mail.subject).toContain('export');
        expect(Object.keys(sent[0]!.mail)).toEqual(['subject', 'html', 'text']);
    });

    test('un export est invisible pour un autre utilisateur', async () => {
        const { id } = await startExport(deps(), 'alice', null);
        await generateExport(deps(), id);
        expect(await code(getExport(fake.asDb(), 'bob', id, { download: true }, fake.now()))).toBe('not_found');
        expect(await code(getExport(fake.asDb(), 'bob', 'inconnu', { download: false }, fake.now()))).toBe('not_found');
        expect(await listOwnExports(fake.asDb(), 'bob', fake.now())).toEqual([]);
    });

    test('le téléchargement marque l\'export (effacé 24 h après) ; la simple consultation non', async () => {
        const { id } = await startExport(deps(), 'alice', null);
        await generateExport(deps(), id);
        await getExport(fake.asDb(), 'alice', id, { download: false }, fake.now());
        expect(fake.rows('privacyExport')[0]!.downloadedAt).toBeNull();
        await getExport(fake.asDb(), 'alice', id, { download: true }, fake.now());
        expect(fake.rows('privacyExport')[0]!.downloadedAt).not.toBeNull();
    });

    test('pas d\'archive tant que l\'export n\'est pas prêt', async () => {
        const { id } = await startExport(deps(), 'alice', null);
        const pending = await getExport(fake.asDb(), 'alice', id, { download: true }, fake.now());
        expect(pending.view.status).toBe('PENDING');
        expect(pending.archive).toBeNull();
    });

    test('limites : un seul export en cours, trois par jour', async () => {
        const first = await startExport(deps(), 'alice', null);
        expect(await code(startExport(deps(), 'alice', null))).toBe('already_running');
        await generateExport(deps(), first.id);
        for (let i = 1; i < EXPORTS_PER_DAY; i++) {
            const next = await startExport(deps(), 'alice', null);
            await generateExport(deps(), next.id);
        }
        expect(await code(startExport(deps(), 'alice', null))).toBe('too_many');
        expect(await code(startExport(deps(), 'bob', null))).toBe('no_error');
    });

    test('un export resté en attente est repris', async () => {
        const { id } = await startExport(deps(), 'alice', null);
        expect(await resumePendingExports(deps())).toBe(0);
        fake.advance(3 * 60_000);
        expect(await resumePendingExports(deps())).toBe(1);
        expect(fake.rows('privacyExport').find((row) => row.id === id)?.status).toBe('READY');
    });

    test('un échec devient FAILED avec un code machine, jamais le message', async () => {
        const { id } = await startExport(deps(), 'alice', null);
        const boom = async (): Promise<never> => { throw Object.assign(new Error('LEAK-valeur-personnelle'), { code: 'P1001' }); };
        const failing = { count: boom, findMany: boom, findFirst: boom };
        const broken = { ...deps(), db: new Proxy(fake.asDb(), { get: (target, prop) => (prop === 'user' ? failing : Reflect.get(target, prop)) }) };
        await generateExport(broken, id);
        expect(fake.rows('privacyExport')[0]).toMatchObject({ status: 'FAILED', errorCode: 'P1001', archive: null });
        expect(JSON.stringify(fake.rows('privacyExport')[0])).not.toContain('LEAK');
    });

    test('PC124 : une archive de plus de 7 jours ou téléchargée il y a plus de 24 h n\'est plus servie, même si la purge est en retard', async () => {
        const { id } = await startExport(deps(), 'alice', null);
        await generateExport(deps(), id);
        fake.advance(8 * DAY_MS);
        expect(await code(getExport(fake.asDb(), 'alice', id, { download: true }, fake.now()))).toBe('expired');
        expect(await listOwnExports(fake.asDb(), 'alice', fake.now())).toEqual([]);
        // L'export d'un autre reste « introuvable », jamais « expiré » (pas d'indice sur l'existence).
        expect(await code(getExport(fake.asDb(), 'bob', id, { download: true }, fake.now()))).toBe('not_found');
    });

    test('PC124 : téléchargée il y a plus de 24 h', async () => {
        const { id } = await startExport(deps(), 'alice', null);
        await generateExport(deps(), id);
        await getExport(fake.asDb(), 'alice', id, { download: true }, fake.now());
        fake.advance(23 * 3_600_000);
        expect(await code(getExport(fake.asDb(), 'alice', id, { download: true }, fake.now()))).toBe('no_error');
        fake.advance(2 * 3_600_000);
        expect(await code(getExport(fake.asDb(), 'alice', id, { download: true }, fake.now()))).toBe('expired');
    });

    test('un export lancé pour une demande ne consomme pas le quota personnel', async () => {
        for (let i = 0; i < EXPORTS_PER_DAY + 1; i++) {
            const { id } = await startExport(deps(), 'alice', 'req-1');
            await generateExport(deps(), id);
        }
        expect(await code(startExport(deps(), 'alice', null))).toBe('no_error');
    });

    test("l'export contient les demandes de la personne (sans l'identité de l'équipe), pas celles des autres", async () => {
        fake.seed('privacyRequest', { id: 'r-a', type: 'ACCESS', channel: 'APP', status: 'DONE', subjectUserId: 'alice', handledById: 'agent-secret', subjectAccessById: 'agent-secret', dueAt: new Date() });
        fake.seed('privacyRequest', { id: 'r-b', type: 'ERASURE', channel: 'APP', status: 'DONE', subjectUserId: 'bob', dueAt: new Date() });
        const { id } = await startExport(deps(), 'alice', null);
        await generateExport(deps(), id);
        const { archive } = await getExport(fake.asDb(), 'alice', id, { download: true }, fake.now());
        const parsed = JSON.parse(archive ?? '{}') as ExportArchive;
        const file = JSON.stringify(parsed.files['data/privacy.requests.json']);
        expect(file).toContain('r-a');
        expect(file).not.toContain('r-b');
        expect(file).not.toContain('agent-secret');
    });
});
