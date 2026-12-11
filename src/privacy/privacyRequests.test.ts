import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb, resetRequestSequence } from '../services/aiRuntime/conversationTestkit.js';
import type { BuiltEmail } from '../services/emailBuilder.js';
import type { PrivacyMessenger } from './privacyMessenger.js';
import {
    RequestRefused,
    SUBJECT_FILE_MS,
    accessLogFor,
    addMonths,
    confirmIdentity,
    createRequestByAdmin,
    createRequestByPerson,
    emailHash,
    eraseForRequest,
    exportForRequest,
    listOwnRequests,
    listRequests,
    openSubjectFile,
    readSubjectFile,
    updateRequest,
    type EraseDeps,
} from './privacyRequests.js';

let fake: FakeDb;
let sent: Array<{ to: string; mail: BuiltEmail }>;
let notified: Array<{ userId: string; title: string; body: string }>;
let notifyFails: boolean;
let emailThrows: boolean;

const messenger: PrivacyMessenger = {
    async notify(userId, title, body) {
        if (notifyFails) throw new Error('boom');
        notified.push({ userId, title, body });
    },
    async email(to, mail) {
        if (emailThrows) throw new Error('smtp');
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
        return error instanceof RequestRefused ? error.code : `autre:${String(error)}`;
    }
};

beforeEach(() => {
    fake = new FakeDb();
    resetRequestSequence();
    sent = [];
    notified = [];
    notifyFails = false;
    emailThrows = false;
    fake.seed('user', { id: 'alice', email: 'alice@example.org', name: 'Alice' });
    fake.seed('user', { id: 'bob', email: 'bob@example.org', name: 'Bob' });
});

describe('délais', () => {
    test('un mois civil, dernier jour du mois conservé', () => {
        expect(addMonths(new Date('2026-01-31T10:00:00Z'), 1).toISOString()).toBe('2026-02-28T10:00:00.000Z');
        expect(addMonths(new Date('2028-01-31T10:00:00Z'), 1).toISOString()).toBe('2028-02-29T10:00:00.000Z');
        expect(addMonths(new Date('2026-12-15T10:00:00Z'), 1).toISOString()).toBe('2027-01-15T10:00:00.000Z');
        expect(addMonths(new Date('2026-11-30T10:00:00Z'), 3).toISOString()).toBe('2027-02-28T10:00:00.000Z');
    });
});

describe('création', () => {
    test("par la personne, depuis l'app : en cours, échéance à 1 mois, personne prévenue (notification + e-mail buildEmail)", async () => {
        const view = await createRequestByPerson(deps(), 'alice', 'ACCESS');
        expect(view).toMatchObject({ number: 'R-1', status: 'IN_PROGRESS', channel: 'APP', needsConfirmation: false });
        expect(new Date(view.dueAt).toISOString()).toBe(addMonths(fake.now(), 1).toISOString());
        expect(notified).toHaveLength(1);
        expect(sent).toHaveLength(1);
        expect(sent[0]!.to).toBe('alice@example.org');
        expect(sent[0]!.mail.html).toContain('<table');
        expect(sent[0]!.mail.subject).toContain('R-1');
    });

    test('une seule demande ouverte par type ; un autre type reste possible', async () => {
        await createRequestByPerson(deps(), 'alice', 'ACCESS');
        expect(await code(createRequestByPerson(deps(), 'alice', 'ACCESS'))).toBe('already_open');
        expect(await code(createRequestByPerson(deps(), 'alice', 'PORTABILITY'))).toBe('no_error');
        expect(await code(createRequestByPerson(deps(), 'alice', 'N_IMPORTE_QUOI'))).toBe('invalid_input');
    });

    test('par l\'équipe (e-mail, courrier) avec compte : identité à confirmer, la personne reçoit les e-mails', async () => {
        const view = await createRequestByAdmin(deps(), { type: 'ERASURE', channel: 'EMAIL', subjectUserId: 'alice' }, 'ref');
        expect(view).toMatchObject({ status: 'IDENTITY_PENDING', hasAccount: true, handledById: 'ref' });
        expect(sent.map((entry) => entry.to)).toEqual(['alice@example.org', 'alice@example.org']);
        expect(fake.rows('privacyAdminLog').map((row) => [row.action, row.subjectRef])).toEqual([['request.create', 'R-1']]);
    });

    test('sans compte : adresse chiffrée + empreinte, jamais dans la vue', async () => {
        const view = await createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'MAIL', subjectEmail: 'Inconnu@Example.org' }, 'ref');
        expect(view.hasAccount).toBe(false);
        expect(JSON.stringify(view)).not.toContain('nconnu@');
        const row = fake.rows('privacyRequest')[0]!;
        expect(row).toMatchObject({ contactEmail: 'Inconnu@Example.org', subjectEmailHash: emailHash('inconnu@example.org') });
        expect(sent[0]!.to).toBe('Inconnu@Example.org');
    });

    test('entrées refusées', async () => {
        expect(await code(createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'APP', subjectUserId: 'alice' }, 'ref'))).toBe('invalid_input');
        expect(await code(createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'EMAIL' }, 'ref'))).toBe('invalid_input');
        expect(await code(createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'EMAIL', subjectUserId: 'fantome' }, 'ref'))).toBe('user_unknown');
        expect(await code(createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'EMAIL', subjectEmail: 'pas-un-mail' }, 'ref'))).toBe('invalid_input');
        expect(await code(createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'EMAIL', subjectUserId: 'alice', receivedAt: '2999-01-01' }, 'ref'))).toBe('invalid_input');
        expect(fake.rows('privacyRequest')).toEqual([]);
    });
});

describe("confirmation d'identité : seulement la personne, depuis son compte", () => {
    test('un autre utilisateur ne peut pas confirmer, et ne sait pas que la demande existe', async () => {
        const view = await createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'EMAIL', subjectUserId: 'alice' }, 'ref');
        expect(await code(confirmIdentity(deps(), 'bob', view.id))).toBe('not_found');
        expect(await code(confirmIdentity(deps(), 'bob', 'inexistante'))).toBe('not_found');
        expect(fake.rows('privacyRequest')[0]!.status).toBe('IDENTITY_PENDING');
        expect((await confirmIdentity(deps(), 'alice', view.id)).status).toBe('IN_PROGRESS');
    });

    test("l'équipe ne peut pas confirmer à la place d'une personne qui a un compte, mais le peut sans compte", async () => {
        const withAccount = await createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'EMAIL', subjectUserId: 'alice' }, 'ref');
        expect(await code(updateRequest(deps(), withAccount.id, { status: 'IN_PROGRESS' }, 'ref'))).toBe('identity_not_confirmed');
        const without = await createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'MAIL', subjectEmail: 'x@y.fr' }, 'ref');
        expect((await updateRequest(deps(), without.id, { status: 'IN_PROGRESS' }, 'ref')).status).toBe('IN_PROGRESS');
    });
});

describe('suivi', () => {
    test('transitions : une demande close ne se rouvre pas ; refus avec code obligatoire ; clôture informe la personne', async () => {
        const created = await createRequestByPerson(deps(), 'alice', 'ACCESS');
        sent.length = 0;
        expect(await code(updateRequest(deps(), created.id, { status: 'REFUSED' }, 'ref'))).toBe('invalid_input');
        const done = await updateRequest(deps(), created.id, { status: 'DONE' }, 'ref');
        expect(done).toMatchObject({ status: 'DONE', handledById: 'ref' });
        expect(done.closedAt).not.toBeNull();
        expect(sent).toHaveLength(1);
        expect(sent[0]!.mail.subject).toContain('traitée');
        expect(await code(updateRequest(deps(), created.id, { status: 'IN_PROGRESS' }, 'ref'))).toBe('invalid_transition');
        expect(await code(updateRequest(deps(), created.id, { extend: { reason: 'complexity' } }, 'ref'))).toBe('not_open');
    });

    test("prolongation : une fois, +2 mois, motif de la liste, la personne en est informée", async () => {
        const created = await createRequestByPerson(deps(), 'alice', 'ACCESS');
        sent.length = 0;
        const extended = await updateRequest(deps(), created.id, { extend: { reason: 'complexity' } }, 'ref');
        expect(extended.extendedDueAt).toBe(addMonths(new Date(created.dueAt), 2).toISOString());
        expect(sent).toHaveLength(1);
        expect(await code(updateRequest(deps(), created.id, { extend: { reason: 'volume' } }, 'ref'))).toBe('extension_used');
    });

    test('code libre refusé : pas de note libre', async () => {
        const created = await createRequestByPerson(deps(), 'alice', 'ACCESS');
        expect(await code(updateRequest(deps(), created.id, { statusCode: 'ce que je veux' }, 'ref'))).toBe('invalid_input');
        expect(await code(updateRequest(deps(), created.id, { extend: { reason: 'texte libre' } }, 'ref'))).toBe('invalid_input');
        expect(await code(updateRequest(deps(), created.id, {}, 'ref'))).toBe('invalid_input');
        expect((await updateRequest(deps(), created.id, { status: 'BLOCKED', statusCode: 'legal_hold' }, 'ref')).statusCode).toBe('legal_hold');
    });

    test('liste paginée de la plus récente à la plus ancienne, filtrable par statut', async () => {
        for (const type of ['ACCESS', 'PORTABILITY', 'ERASURE']) await createRequestByPerson(deps(), 'alice', type);
        await updateRequest(deps(), fake.rows('privacyRequest')[0]!.id as string, { status: 'DONE' }, 'ref');
        const all = await listRequests(fake.asDb(), {}, fake.now());
        expect(all.items.map((item) => item.number)).toEqual(['R-3', 'R-2', 'R-1']);
        expect((await listRequests(fake.asDb(), { status: 'DONE' }, fake.now())).items.map((item) => item.number)).toEqual(['R-1']);
        expect((await listRequests(fake.asDb(), { status: 'nimporte' }, fake.now())).items.length).toBe(3);
    });
});

describe('isolation entre personnes', () => {
    test("« mes demandes » ne rend que les miennes, sans membre de l'équipe", async () => {
        await createRequestByPerson(deps(), 'alice', 'ACCESS');
        await createRequestByPerson(deps(), 'bob', 'ACCESS');
        const mine = await listOwnRequests(fake.asDb(), 'alice');
        expect(mine).toHaveLength(1);
        expect(mine[0]!.number).toBe('R-1');
        expect(JSON.stringify(mine)).not.toContain('handledById');
        expect(await listOwnRequests(fake.asDb(), 'personne')).toEqual([]);
    });
});

describe('fiche personne (48 h)', () => {
    let requestId: string;
    beforeEach(async () => {
        requestId = (await createRequestByPerson(deps(), 'alice', 'ACCESS')).id;
        sent.length = 0;
        notified.length = 0;
    });

    test('motif obligatoire (10 caractères), demande en cours, avec compte', async () => {
        expect(await code(openSubjectFile(deps(), requestId, 'court', 'ref'))).toBe('reason_required');
        expect(await code(openSubjectFile(deps(), requestId, undefined, 'ref'))).toBe('reason_required');
        const pending = await createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'EMAIL', subjectUserId: 'bob' }, 'ref');
        expect(await code(openSubjectFile(deps(), pending.id, 'motif suffisamment long', 'ref'))).toBe('identity_not_confirmed');
        const noAccount = await createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'MAIL', subjectEmail: 'a@b.fr' }, 'ref');
        await updateRequest(deps(), noAccount.id, { status: 'IN_PROGRESS' }, 'ref');
        expect(await code(openSubjectFile(deps(), noAccount.id, 'motif suffisamment long', 'ref'))).toBe('no_account');
        expect(await code(openSubjectFile(deps(), 'inconnue', 'motif suffisamment long', 'ref'))).toBe('not_found');
    });

    test("ouverture : 48 h, personne prévenue AVEC le motif (notification + e-mail), journalisée avec le motif", async () => {
        const { until } = await openSubjectFile(deps(), requestId, 'Vérifier la demande d’accès R-1', 'ref');
        expect(new Date(until).getTime() - fake.now().getTime()).toBe(SUBJECT_FILE_MS);
        expect(notified).toHaveLength(1);
        expect(notified[0]).toMatchObject({ userId: 'alice' });
        expect(notified[0]!.body).toContain('Vérifier la demande');
        expect(sent).toHaveLength(1);
        expect(sent[0]!.mail.html).toContain('Vérifier la demande');
        expect(fake.rows('privacyAdminLog').find((row) => row.action === 'subject.open')).toMatchObject({ actorId: 'ref', reason: 'Vérifier la demande d’accès R-1', requestId });
    });

    test('si la personne ne peut pas être prévenue, la fiche ne s\'ouvre PAS', async () => {
        notifyFails = true;
        expect(await code(openSubjectFile(deps(), requestId, 'motif suffisamment long', 'ref'))).toBe('notify_failed');
        expect(fake.rows('privacyRequest')[0]!.subjectAccessUntil).toBeNull();
        expect(fake.rows('privacyAdminLog').filter((row) => row.action === 'subject.open')).toEqual([]);
    });

    test('une fiche déjà ouverte ne se rouvre pas', async () => {
        await openSubjectFile(deps(), requestId, 'motif suffisamment long', 'ref');
        expect(await code(openSubjectFile(deps(), requestId, 'motif suffisamment long', 'ref'))).toBe('subject_file_open');
    });

    test('lecture : seulement fiche ouverte, journalisée à chaque lecture, ferme au bout de 48 h', async () => {
        expect(await code(readSubjectFile(deps(), requestId, 'ref'))).toBe('subject_file_closed');
        await openSubjectFile(deps(), requestId, 'motif suffisamment long', 'ref');
        fake.seed('notification', { id: 'n1', userId: 'alice', type: 'MESSAGE', title: 'TITRE SECRET', body: 'CORPS SECRET', createdAt: new Date('2020-01-01') });
        const file = await readSubjectFile(deps(), requestId, 'ref');
        const text = JSON.stringify(file);
        expect(text).not.toContain('SECRET');
        expect(text).not.toContain('2020-01-01');
        expect(text).not.toContain('nextDeletionAt');
        expect(file.types.find((type) => type.dataTypeId === 'notifications')?.count).toBe(1);
        expect(file.types.some((type) => type.outside)).toBe(false);
        expect(fake.rows('privacyAdminLog').filter((row) => row.action === 'subject.view')).toHaveLength(1);
        fake.advance(SUBJECT_FILE_MS + 1);
        expect(await code(readSubjectFile(deps(), requestId, 'ref'))).toBe('subject_file_closed');
    });

    test("une demande close referme la fiche", async () => {
        await openSubjectFile(deps(), requestId, 'motif suffisamment long', 'ref');
        await updateRequest(deps(), requestId, { status: 'DONE' }, 'ref');
        expect(await code(readSubjectFile(deps(), requestId, 'ref'))).toBe('not_open');
    });
});

describe('historique des accès (côté personne)', () => {
    test("ne montre que les accès à MES demandes, avec le motif, jamais l'identité de l'équipe", async () => {
        const mine = (await createRequestByPerson(deps(), 'alice', 'ACCESS')).id;
        const theirs = (await createRequestByPerson(deps(), 'bob', 'ACCESS')).id;
        await openSubjectFile(deps(), mine, 'motif pour la demande de alice', 'ref-secret');
        await openSubjectFile(deps(), theirs, 'motif pour la demande de bob', 'ref-secret');
        await readSubjectFile(deps(), mine, 'ref-secret');
        fake.rows('privacyAdminLog').push({ id: 'x', actorId: 'a', action: 'purge.execute', requestId: mine, createdAt: new Date() });
        const log = await accessLogFor(fake.asDb(), 'alice');
        expect(log.map((entry) => entry.action).sort()).toEqual(['file_opened', 'file_viewed']);
        expect(log.find((entry) => entry.action === 'file_opened')?.reason).toBe('motif pour la demande de alice');
        expect(log.find((entry) => entry.action === 'file_viewed')?.reason).toBeNull();
        const text = JSON.stringify(log);
        expect(text).not.toContain('ref-secret');
        expect(text).not.toContain('bob');
        expect(await accessLogFor(fake.asDb(), 'personne')).toEqual([]);
    });
});

describe('effacement', () => {
    let erased: string[];
    let failure: 'none' | 'org_owner' | 'incomplete' | 'super_admin' | 'identity_failed';
    const eraseDeps = (): EraseDeps => ({
        ...deps(),
        async deleteAccount(userId) {
            if (failure !== 'none') throw new Error(failure);
            erased.push(userId);
        },
        classify: (error) => (error instanceof Error && ['org_owner', 'incomplete', 'super_admin', 'identity_failed'].includes(error.message) ? (error.message as 'org_owner') : 'other'),
    });
    let requestId: string;
    beforeEach(async () => {
        erased = [];
        failure = 'none';
        requestId = (await createRequestByPerson(deps(), 'alice', 'ERASURE')).id;
        sent.length = 0;
    });

    test("phrase de confirmation, motif et type exacts, sinon rien n'est effacé", async () => {
        expect(await code(eraseForRequest(eraseDeps(), requestId, { reason: 'demande de la personne', confirmPhrase: 'effacer' }, 'ref'))).toBe('confirm_phrase');
        expect(await code(eraseForRequest(eraseDeps(), requestId, { reason: '', confirmPhrase: 'EFFACER R-1' }, 'ref'))).toBe('reason_required');
        const access = (await createRequestByPerson(deps(), 'bob', 'ACCESS')).id;
        expect(await code(eraseForRequest(eraseDeps(), access, { reason: 'demande de la personne', confirmPhrase: 'EFFACER R-2' }, 'ref'))).toBe('wrong_type');
        expect(erased).toEqual([]);
    });

    test("effacement : demande close, personne informée à l'adresse relevée avant l'effacement, journal", async () => {
        const outcome = await eraseForRequest(eraseDeps(), requestId, { reason: 'demande de la personne', confirmPhrase: 'EFFACER R-1' }, 'ref');
        expect(outcome).toEqual({ status: 'erased' });
        expect(erased).toEqual(['alice']);
        expect(fake.rows('privacyRequest')[0]).toMatchObject({ status: 'DONE' });
        expect(sent.map((entry) => entry.to)).toEqual(['alice@example.org']);
        expect(fake.rows('privacyAdminLog').find((row) => row.action === 'erase.execute')).toMatchObject({ actorId: 'ref', reason: 'demande de la personne' });
    });

    test("propriétaire d'org : la demande passe « bloquée : propriétaire d'org », rien n'est effacé", async () => {
        failure = 'org_owner';
        expect(await code(eraseForRequest(eraseDeps(), requestId, { reason: 'demande de la personne', confirmPhrase: 'EFFACER R-1' }, 'ref'))).toBe('org_owner');
        expect(fake.rows('privacyRequest')[0]).toMatchObject({ status: 'BLOCKED', statusCode: 'org_owner' });
        expect(erased).toEqual([]);
    });

    test('effacement incomplet : la demande reste ouverte, reprise par le rejeu', async () => {
        failure = 'incomplete';
        expect(await eraseForRequest(eraseDeps(), requestId, { reason: 'demande de la personne', confirmPhrase: 'EFFACER R-1' }, 'ref')).toEqual({ status: 'incomplete' });
        expect(fake.rows('privacyRequest')[0]).toMatchObject({ status: 'BLOCKED', statusCode: 'erase_incomplete' });
    });

    test('refus du service : super-admin et identité', async () => {
        failure = 'super_admin';
        expect(await code(eraseForRequest(eraseDeps(), requestId, { reason: 'demande de la personne', confirmPhrase: 'EFFACER R-1' }, 'ref'))).toBe('super_admin');
        failure = 'identity_failed';
        expect(await code(eraseForRequest(eraseDeps(), requestId, { reason: 'demande de la personne', confirmPhrase: 'EFFACER R-1' }, 'ref'))).toBe('identity_failed');
        expect(fake.rows('privacyRequest')[0]!.status).toBe('IN_PROGRESS');
    });

    test('une demande en attente de confirmation ne permet pas d\'effacer', async () => {
        const pending = await createRequestByAdmin(deps(), { type: 'ERASURE', channel: 'EMAIL', subjectUserId: 'bob' }, 'ref');
        expect(await code(eraseForRequest(eraseDeps(), pending.id, { reason: 'demande de la personne', confirmPhrase: 'EFFACER R-2' }, 'ref'))).toBe('identity_not_confirmed');
        expect(erased).toEqual([]);
    });
});

describe('revue : garde-fous complémentaires', () => {
    test("une demande « reçue » avec compte ne passe pas en cours sans la confirmation de la personne", async () => {
        const row = fake.seed('privacyRequest', { type: 'ACCESS', channel: 'EMAIL', status: 'RECEIVED', subjectUserId: 'alice', dueAt: new Date(fake.now().getTime() + 1e9) });
        expect(await code(updateRequest(deps(), String(row.id), { status: 'IN_PROGRESS' }, 'ref'))).toBe('identity_not_confirmed');
    });

    test("l'export à la demande ne vaut que pour un accès ou une portabilité", async () => {
        const erasure = await createRequestByPerson(deps(), 'alice', 'ERASURE');
        expect(await code(exportForRequest({ ...deps() }, erasure.id, 'ref'))).toBe('wrong_type');
        const access = await createRequestByPerson(deps(), 'alice', 'ACCESS');
        expect(await code(exportForRequest({ ...deps() }, access.id, 'ref'))).toBe('no_error');
        expect(fake.rows('privacyExport')[0]).toMatchObject({ userId: 'alice', requestId: access.id });
    });

    test("fiche : la personne est prévenue UNE fois même si deux ouvertures se croisent, et rien ne reste ouvert si la notification échoue", async () => {
        const { id } = await createRequestByPerson(deps(), 'alice', 'ACCESS');
        notified.length = 0;
        const results = await Promise.allSettled([openSubjectFile(deps(), id, 'motif suffisamment long', 'ref'), openSubjectFile(deps(), id, 'motif suffisamment long', 'ref2')]);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(notified).toHaveLength(1);
    });

    test("e-mail en échec après l'ouverture de la fiche ou à la création : pas d'erreur, l'action reste faite", async () => {
        emailThrows = true;
        const created = await createRequestByPerson(deps(), 'alice', 'ACCESS');
        expect(created.status).toBe('IN_PROGRESS');
        const opened = await openSubjectFile(deps(), created.id, 'motif suffisamment long', 'ref');
        expect(opened.until).toBeDefined();
        expect(fake.rows('privacyAdminLog').some((row) => row.action === 'subject.open')).toBe(true);
        const byAdmin = await createRequestByAdmin(deps(), { type: 'ACCESS', channel: 'EMAIL', subjectUserId: 'bob' }, 'ref');
        expect(byAdmin.status).toBe('IDENTITY_PENDING');
    });

    test("relance d'effacement sur une demande bloquée après la suppression du compte : réponse propre, demande close", async () => {
        const { id } = await createRequestByPerson(deps(), 'alice', 'ERASURE');
        fake.rows('privacyRequest')[0]!.status = 'BLOCKED';
        fake.rows('privacyRequest')[0]!.statusCode = 'erase_incomplete';
        fake.rows('user').splice(fake.rows('user').findIndex((user) => user.id === 'alice'), 1);
        let deleted = 0;
        const outcome = await eraseForRequest({ ...deps(), async deleteAccount() { deleted += 1; }, classify: () => 'other' }, id, { reason: 'relance', confirmPhrase: 'EFFACER R-1' }, 'ref');
        expect(outcome).toEqual({ status: 'erased' });
        expect(deleted).toBe(0);
        expect(fake.rows('privacyRequest')[0]).toMatchObject({ status: 'DONE', statusCode: null });
    });
});
