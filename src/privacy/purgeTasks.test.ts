import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb, type Row } from '../services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '../services/aiRuntime/conversationTestApp.js';
import { makeCtx } from '../services/aiRuntime/conversationResult.js';
import type { ConversationDeps } from '../services/aiRuntime/conversationDeps.js';
import { DAY_MS, runDuePurges, runPurgeTask, type PurgeOutcome } from './purgeEngine.js';
import { markTokensUsed } from '../services/pushTokenUsage.js';
import { PURGE_TASKS, tombstoneReplayTask } from './purgeTasks.js';
import { deleteAccount, type AccountDeletionDeps } from './accountDeletion.js';
import { subjectHash } from './subjectHash.js';

/**
 * Chaque purge : ce qui est échu part, ce qui ne l'est pas (ou ce qui est en doute) reste. FakeDb :
 * `PrivacyJobRun`, `PrivacyRetentionOverride` et `Notification.readAt` ne sont pas encore en base.
 */

let fake: FakeDb;
let deps: ConversationDeps;

beforeEach(() => {
    fake = new FakeDb();
    ({ deps } = makeTestDeps(fake));
});

const ago = (days: number, extraMs = 0): Date => new Date(fake.now().getTime() - days * DAY_MS - extraMs);
const ahead = (days: number): Date => new Date(fake.now().getTime() + days * DAY_MS);
const ids = (model: string): string[] => fake.rows(model).map((row: Row) => String(row.id)).sort();

async function run(jobId: string): Promise<PurgeOutcome> {
    const task = PURGE_TASKS.find((candidate) => candidate.id === jobId);
    if (!task) throw new Error(`tâche inconnue ${jobId}`);
    return runPurgeTask(task, await makeCtx(deps));
}

const notif = (id: string, data: Record<string, unknown>): void => {
    fake.seed('notification', { id, userId: 'u', type: 'MESSAGE', title: 't', body: 'b', ...data });
};

describe('notifications (point 1) : lues 35 j après la lecture, non lues 180 j après la création', () => {
    test('supprime les échues, garde les autres', async () => {
        notif('read-old', { isRead: true, readAt: ago(36), createdAt: ago(40) });
        notif('read-recent', { isRead: true, readAt: ago(34), createdAt: ago(300) }); // créée il y a longtemps mais lue récemment
        notif('legacy-old', { isRead: true, readAt: null, updatedAt: ago(36), createdAt: ago(60) });
        notif('legacy-recent', { isRead: true, readAt: null, updatedAt: ago(10), createdAt: ago(60) });
        notif('unread-old', { isRead: false, createdAt: ago(181) });
        notif('unread-recent', { isRead: false, createdAt: ago(179) });
        const outcome = await run('notifications');
        expect(outcome).toEqual({ status: 'ran', deleted: 3, backlog: 0 });
        expect(ids('notification')).toEqual(['legacy-recent', 'read-recent', 'unread-recent']);
    });

    test('une notification non lue de 100 jours n\'est jamais supprimée (la durée de 35 j ne vaut que pour les lues)', async () => {
        notif('unread-100', { isRead: false, createdAt: ago(100) });
        await run('notifications');
        expect(ids('notification')).toEqual(['unread-100']);
    });
});

describe('webhooks reçus (point 2) : 7 j une fois traités, 30 j en échec', () => {
    test('traités après 7 j, en échec ou « pending » après 30 j', async () => {
        const msg = (id: string, status: string, days: number): void => { fake.seed('webhookMessage', { id, webhookId: 'w', rawPayload: {}, status, receivedAt: ago(days) }); };
        msg('done-old', 'processed', 8);
        msg('done-new', 'processed', 6);
        msg('failed-mid', 'failed', 20);
        msg('failed-old', 'failed', 31);
        msg('pending-old', 'pending', 31); // traitement mort : traité comme un échec
        msg('pending-recent', 'pending', 2);
        expect((await run('webhook.inbound')).status).toBe('ran');
        expect(ids('webhookMessage')).toEqual(['done-new', 'failed-mid', 'pending-recent']);
    });
});

describe('purges déclarées, jamais lancées (point 5)', () => {
    test('journal de sécurité des webhooks : 90 jours, par la fonction existante (purgeOldWebhookAuditLogs)', async () => {
        fake.seed('webhookAuditLog', { id: 'old', timestamp: ago(91) });
        fake.seed('webhookAuditLog', { id: 'new', timestamp: ago(89) });
        expect((await run('webhook.audit')).status).toBe('ran');
        expect(ids('webhookAuditLog')).toEqual(['new']);
    });

    test('jetons push (FCM et APNs) : inactifs, ou sans usage depuis 180 j ; un appareil actif reste', async () => {
        const tok = (id: string, platform: string, data: Record<string, unknown>): void => {
            fake.seed('notificationToken', { id, userId: 'u', token: 't', platform, deviceId: id, ...data });
        };
        tok('fcm-inactive', 'fcm', { isActive: false, updatedAt: ago(2) });
        tok('apns-inactive-fresh', 'apns', { isActive: false, updatedAt: new Date(fake.now().getTime() - 60_000) }); // marge technique : pas tout de suite
        tok('fcm-stale', 'fcm', { updatedAt: ago(181), lastUsedAt: ago(200) });
        tok('apns-stale-never-used', 'apns', { updatedAt: ago(181), lastUsedAt: null });
        tok('fcm-used-recently', 'fcm', { updatedAt: ago(181), lastUsedAt: ago(5) });
        tok('apns-reregistered', 'apns', { updatedAt: ago(3), lastUsedAt: null });
        expect((await run('push.staleTokens')).status).toBe('ran');
        tok('fcm-never-stamped', 'fcm', { updatedAt: ago(400), lastUsedAt: null }); // actif sans lastUsedAt : on garde
        await run('push.staleTokens');
        expect(ids('notificationToken')).toEqual(['apns-inactive-fresh', 'apns-reregistered', 'apns-stale-never-used', 'fcm-never-stamped', 'fcm-used-recently']);
    });

    test('markTokensUsed écrit lastUsedAt : un jeton actif envoyé est ensuite épargné', async () => {
        fake.seed('notificationToken', { id: 'a', userId: 'u', token: 'tok-a', platform: 'fcm', deviceId: 'a', updatedAt: ago(300), lastUsedAt: ago(250) });
        await markTokensUsed(['tok-a'], await deps.db(), fake.now());
        await run('push.staleTokens');
        expect(ids('notificationToken')).toEqual(['a']);
    });
});

describe('lignes éphémères expirées (point 6)', () => {
    test('demandes de liaison et de réinitialisation expirées', async () => {
        fake.seed('deviceLinkRequest', { id: 'link-old', userId: 'u', expiresAt: ago(0, 1000) });
        fake.seed('deviceLinkRequest', { id: 'link-live', userId: 'u', expiresAt: ahead(1) });
        fake.seed('pinResetRequest', { userId: 'reset-old', codeHash: 'h', expiresAt: ago(0, 1000) });
        fake.seed('pinResetRequest', { userId: 'reset-live', codeHash: 'h', expiresAt: ahead(1) });
        expect(await run('e2ee.expiredRequests')).toEqual({ status: 'ran', deleted: 2, backlog: 0 });
        expect(ids('deviceLinkRequest')).toEqual(['link-live']);
        expect(fake.rows('pinResetRequest').map((row) => row.userId)).toEqual(['reset-live']);
    });

    test('invitations d\'organisation : expirées seulement ; sans expiration ou épuisées, elles restent (dans le doute)', async () => {
        const inv = (id: string, data: Record<string, unknown>): void => { fake.seed('orgInvite', { id, code: id, organizationId: 'o', creatorId: 'c', ...data }); };
        inv('expired', { expiresAt: ago(0, 1000) });
        inv('live', { expiresAt: ahead(3) });
        inv('permanent', { expiresAt: null });
        inv('exhausted', { expiresAt: ahead(3), maxUses: 1, uses: 1 });
        await run('org.expiredInvites');
        expect(ids('orgInvite')).toEqual(['exhausted', 'live', 'permanent']);
    });

    test('invitations dans un salon : 7 jours après l\'expiration', async () => {
        fake.seed('threadInvite', { id: 'old', code: 'a', threadId: 't', creatorId: 'c', expiresAt: ago(8) });
        fake.seed('threadInvite', { id: 'grace', code: 'b', threadId: 't', creatorId: 'c', expiresAt: ago(6) });
        fake.seed('threadInvite', { id: 'live', code: 'c', threadId: 't', creatorId: 'c', expiresAt: ahead(1) });
        await run('org.expiredThreadInvites');
        expect(ids('threadInvite')).toEqual(['grace', 'live']);
    });

    test('états OAuth Google expirés', async () => {
        fake.seed('externalCalendarOAuthState', { id: 'old', userId: 'u', organizationId: 'o', expiresAt: ago(0, 1000) });
        fake.seed('externalCalendarOAuthState', { id: 'live', userId: 'u', organizationId: 'o', expiresAt: ahead(1) });
        await run('calendar.expiredOAuthStates');
        expect(ids('externalCalendarOAuthState')).toEqual(['live']);
    });

    test('rappels : 1 jour après la fin d\'un évènement ponctuel ; évènement futur et série récurrente restent', async () => {
        fake.seed('calendarEvent', { id: 'past', endAt: ago(2) });
        fake.seed('calendarEvent', { id: 'past-recent', endAt: ago(0, 3_600_000) });
        fake.seed('calendarEvent', { id: 'future', endAt: ahead(10) });
        fake.seed('eventReminder', { id: 'r-past', eventId: 'past', userId: 'u', remindAt: ago(3), sent: true });
        fake.seed('eventReminder', { id: 'r-recent', eventId: 'past-recent', userId: 'u', remindAt: ago(0, 7_200_000), sent: true });
        fake.seed('eventReminder', { id: 'r-future-sent', eventId: 'future', userId: 'u', remindAt: ago(5), sent: true }); // envoyé, mais l'évènement n'a pas eu lieu
        fake.seed('eventReminder', { id: 'r-series', eventId: 'past', userId: 'u', remindAt: null });
        await run('calendar.pastReminders');
        expect(ids('eventReminder')).toEqual(['r-future-sent', 'r-recent', 'r-series']);
    });
});

describe('délégations closes (point 7) : enveloppe vidée, ligne gardée', () => {
    const deleg = (id: string, status: string, data: Record<string, unknown> = {}): void => {
        fake.seed('aiRuntimeDelegation', {
            id, runtimeId: 'r', orgId: 'o', userId: 'u', scope: 'org', issuedAt: ago(5), expiresAt: ahead(5), wrap: 'srd1.secret', mandateSignature: 's', wrapHash: 'h',
            status, activeKey: status === 'active' ? `u:r:${id}` : null, updatedAt: ago(1), ...data,
        });
    };

    test('révoquée, expirée, remplacée : wrap vidé et marqué, entrées supprimées ; active : jamais touchée', async () => {
        for (const status of ['revoked', 'expired', 'superseded', 'active']) deleg(status, status);
        for (const status of ['revoked', 'expired', 'superseded', 'active']) fake.seed('aiRuntimeDelegationEntry', { delegationId: status, kind: 'thread', ref: 'x', version: 1, ciphertext: 'c', writtenBy: 'client' });
        expect((await run('ai.closedDelegations')).status).toBe('ran');
        const byId = new Map(fake.rows('aiRuntimeDelegation').map((row) => [row.id, row]));
        for (const status of ['revoked', 'expired', 'superseded']) {
            expect(byId.get(status)?.wrap, status).toBe('');
            expect(byId.get(status)?.wrapPurgedAt, status).toBeInstanceOf(Date);
        }
        expect(byId.get('active')?.wrap).toBe('srd1.secret');
        expect(byId.get('active')?.wrapPurgedAt).toBeNull();
        expect(fake.rows('aiRuntimeDelegationEntry').map((row) => row.delegationId)).toEqual(['active']);
        expect(fake.rows('aiRuntimeDelegation').length).toBe(4);
    });

    test('une délégation close à l\'instant (marge technique) n\'est pas encore traitée, et un second passage ne refait rien', async () => {
        deleg('fresh', 'revoked', { updatedAt: new Date(fake.now().getTime() - 60_000) });
        deleg('old', 'revoked');
        expect(await run('ai.closedDelegations')).toEqual({ status: 'ran', deleted: 1, backlog: 0 });
        expect(await run('ai.closedDelegations')).toEqual({ status: 'ran', deleted: 0, backlog: 0 });
        expect(fake.rows('aiRuntimeDelegation').find((row) => row.id === 'fresh')?.wrap).toBe('srd1.secret');
    });
});

describe('délégation redevenue active entre la lecture et la suppression (revue R1, point 7)', () => {
    test('ses entrées ne sont pas supprimées', async () => {
        fake.seed('aiRuntimeDelegation', { id: 'd', runtimeId: 'r', orgId: 'o', userId: 'u', scope: 'org', issuedAt: ago(5), expiresAt: ahead(5), wrap: 'srd1.secret', mandateSignature: 's', wrapHash: 'h', status: 'revoked', activeKey: null, updatedAt: ago(1) });
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'd', kind: 'thread', ref: 'x', version: 1, ciphertext: 'c', writtenBy: 'client' });
        const task = PURGE_TASKS.find((candidate) => candidate.id === 'ai.closedDelegations');
        if (!task) throw new Error('tâche absente');
        const svc = await makeCtx(deps);
        const db = svc.db;
        const findMany = db.aiRuntimeDelegation.findMany.bind(db.aiRuntimeDelegation);
        db.aiRuntimeDelegation.findMany = (async (args: Parameters<typeof findMany>[0]) => {
            const found = await findMany(args);
            for (const row of fake.rows('aiRuntimeDelegation')) row.status = 'active'; // réactivée juste après la lecture
            return found;
        }) as typeof findMany;
        await runPurgeTask(task, svc);
        expect(fake.rows('aiRuntimeDelegationEntry').length).toBe(1);
    });
});

describe('types sans durée (point 10)', () => {
    test('historique des tâches : 2 ans', async () => {
        fake.seed('taskEvent', { id: 'old', taskId: 't', organizationId: 'o', type: 'CREATED', createdAt: ago(731) });
        fake.seed('taskEvent', { id: 'new', taskId: 't', organizationId: 'o', type: 'CREATED', createdAt: ago(729) });
        await run('content.taskEvents');
        expect(ids('taskEvent')).toEqual(['new']);
    });

    test('tickets SAV : clos depuis plus d\'un an seulement ; ouverts, rouverts et sans date de clôture restent', async () => {
        const t = (id: string, status: string, closedAt: Date | null): void => { fake.seed('supportTicket', { id, creatorId: 'u', status, closedAt }); };
        t('closed-old', 'CLOSED', ago(366));
        t('closed-new', 'CLOSED', ago(364));
        t('reopened', 'IN_PROGRESS', ago(500)); // clôturé il y a longtemps puis rouvert : closedAt ancien mais statut actif
        t('no-date', 'CLOSED', null);
        t('resolved-old', 'RESOLVED', ago(500));
        await run('support.closedTickets');
        expect(ids('supportTicket')).toEqual(['closed-new', 'no-date', 'reopened', 'resolved-old']);
    });

    test('autorisations d\'agir : 90 jours après la révocation ; actives jamais', async () => {
        const a = (id: string, revokedAt: Date | null): void => {
            fake.seed('aiSessionAuthorization', { id, sessionId: 's', userId: 'u', orgId: 'o', runtimeId: 'r', delegationId: 'd', expiresAt: ahead(1), revokedAt, activeSessionId: revokedAt ? null : id });
        };
        a('revoked-old', ago(91));
        a('revoked-new', ago(89));
        a('active', null);
        await run('ai.revokedAuthorizations');
        expect(ids('aiSessionAuthorization')).toEqual(['active', 'revoked-new']);
    });

    test('partages d\'agenda : refusés ou révoqués depuis 30 jours ; en attente et acceptés restent', async () => {
        const g = (id: string, status: string, respondedAt: Date | null): void => {
            fake.seed('calendarAccessGrant', { id, organizationId: 'o', ownerId: id, granteeId: 'g', level: 'VIEW', status, initiatedBy: 'OWNER', respondedAt });
        };
        g('revoked-old', 'REVOKED', ago(31));
        g('declined-old', 'DECLINED', ago(31));
        g('revoked-new', 'REVOKED', ago(29));
        g('accepted-old', 'ACCEPTED', ago(400));
        g('pending', 'PENDING', null);
        await run('calendar.closedGrants');
        expect(ids('calendarAccessGrant')).toEqual(['accepted-old', 'pending', 'revoked-new']);
    });
});

describe('plans d\'action (PC56) : durée réglable par org', () => {
    const plan = (id: string, orgId: string, status: string, updatedAt: Date): void => {
        fake.seed('aiActionPlan', { id, sessionId: 's', userId: 'u', orgId, toolCallId: 'c', status, actionCount: 1, createdAt: ago(400), expiresAt: ago(399), updatedAt });
    };

    test('plans terminés après 30 jours ; plans en cours jamais', async () => {
        plan('done-old', 'o1', 'done', ago(31));
        plan('done-new', 'o1', 'done', ago(29));
        plan('executing-old', 'o1', 'executing', ago(100));
        plan('proposed-old', 'o1', 'proposed', ago(100));
        expect((await run('ai.actionPlans')).status).toBe('ran');
        expect(ids('aiActionPlan')).toEqual(['done-new', 'executing-old', 'proposed-old']);
    });

    test('durée propre à l\'org (plus longue ou plus courte) ; les autres orgs gardent 30 jours', async () => {
        fake.seed('privacyRetentionOverride', { dataTypeId: 'ai.actionPlans', orgId: 'long', days: 90, setById: 'a', reason: 'r' });
        fake.seed('privacyRetentionOverride', { dataTypeId: 'ai.actionPlans', orgId: 'short', days: 10, setById: 'a', reason: 'r' });
        plan('long-60', 'long', 'done', ago(60)); // gardé : 90 j
        plan('long-100', 'long', 'done', ago(100));
        plan('short-11', 'short', 'done', ago(11)); // supprimé : 10 j
        plan('short-9', 'short', 'done', ago(9));
        plan('other-31', 'other', 'done', ago(31));
        plan('other-29', 'other', 'done', ago(29));
        await run('ai.actionPlans');
        expect(ids('aiActionPlan')).toEqual(['long-60', 'other-29', 'short-9']);
    });

    test('rattrapage du lien objet ↔ action (PC56) toujours exécuté par la même passe', async () => {
        plan('p', 'o1', 'done', ago(1));
        fake.seed('aiActionPlanAction', { planId: 'p', n: 1, executor: 'agent', state: 'done', output: { id: 'obj' } });
        await run('ai.actionPlans');
        expect(fake.rows('aiActionPlanAction')[0].output).toBeNull();
    });
});

describe('purges existantes, déclarées sans changer leur signature', () => {
    test('boîte de réception : consommée depuis plus de 7 j (bornée, signature conservée)', async () => {
        fake.seed('aiChatInboxItem', { id: 'a', sessionId: 's1', kind: 'message', payload: 'p', source: 'api', consumedAt: ago(8) });
        fake.seed('aiChatInboxItem', { id: 'a', sessionId: 's2', kind: 'message', payload: 'p', source: 'api', consumedAt: ago(8) });
        fake.seed('aiChatInboxItem', { id: 'b', sessionId: 's1', kind: 'message', payload: 'p', source: 'api', consumedAt: ago(6) });
        fake.seed('aiChatInboxItem', { id: 'c', sessionId: 's1', kind: 'message', payload: 'p', source: 'api', consumedAt: null });
        expect(await run('ai.inbox')).toEqual({ status: 'ran', deleted: 2, backlog: 0 });
        expect(fake.rows('aiChatInboxItem').map((row) => `${row.sessionId}/${row.id}`).sort()).toEqual(['s1/b', 's1/c']);
    });

    test('journal des conversations (90 j), des clés de salons (1 an), des politiques (1 an)', async () => {
        fake.seed('aiChatSessionEvent', { id: 'e-old', sessionId: 's', type: 't', createdAt: ago(91) });
        fake.seed('aiChatSessionEvent', { id: 'e-new', sessionId: 's', type: 't', createdAt: ago(89) });
        fake.seed('aiThreadEnvelopeEvent', { id: 't-old', threadId: 't', createdAt: ago(366) });
        fake.seed('aiThreadEnvelopeEvent', { id: 't-new', threadId: 't', createdAt: ago(364) });
        fake.seed('aiFeaturePolicyEvent', { id: 'p-old', orgId: 'o', feature: 'f', type: 'x', actorId: 'a', createdAt: ago(366) });
        fake.seed('aiFeaturePolicyEvent', { id: 'p-new', orgId: 'o', feature: 'f', type: 'x', actorId: 'a', createdAt: ago(364) });
        for (const job of ['ai.sessionEvents', 'ai.envelopeEvents', 'ai.policyEvents']) expect((await run(job)).status).toBe('ran');
        expect(ids('aiChatSessionEvent')).toEqual(['e-new']);
        expect(ids('aiThreadEnvelopeEvent')).toEqual(['t-new']);
        expect(ids('aiFeaturePolicyEvent')).toEqual(['p-new']);
    });
});

describe('mémoire de l\'agent (PC135) : 1 an sans modification', () => {
    const entry = (id: string, expiresAt: Date): void => {
        fake.seed('aiMemoryEntry', { id, userId: 'u', orgId: 'o', mkVersion: 1, content: 'gcm1:x', length: 1, expiresAt });
    };

    test('échus supprimés, les autres restent ; la clé de mémoire n\'est pas touchée', async () => {
        fake.seed('aiMemoryKey', { userId: 'u', orgId: 'o', mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
        entry('old', ago(1));
        entry('edge', ahead(1));
        entry('kept', ahead(300));
        await run('ai.memory');
        expect(ids('aiMemoryEntry')).toEqual(['edge', 'kept']);
        expect(fake.rows('aiMemoryKey')).toHaveLength(1);
    });

    test('1 an après la dernière modification : écrit à J, échu à J + 365 j, pas avant', async () => {
        const { MEMORY_RETENTION_MS } = await import('../services/ai/memory/memoryContract.js');
        entry('written', new Date(fake.now().getTime() + MEMORY_RETENTION_MS));
        fake.advance(364 * DAY_MS);
        await run('ai.memory');
        expect(ids('aiMemoryEntry')).toEqual(['written']);
        fake.advance(2 * DAY_MS);
        await run('ai.memory');
        expect(ids('aiMemoryEntry')).toEqual([]);
    });

    test('bornée : par lots', async () => {
        for (let i = 0; i < 2300; i++) entry(`m${i}`, ago(1));
        const task = PURGE_TASKS.find((candidate) => candidate.id === 'ai.memory')!;
        expect(await runPurgeTask(task, await makeCtx(deps), { batchSize: 1000, maxBatches: 2 })).toEqual({ status: 'ran', deleted: 2000, backlog: 300 });
    });
});

describe('moteur complet', () => {
    test('un tick lance toutes les tâches une fois, puis aucune avant leur intervalle', async () => {
        notif('old', { isRead: false, createdAt: ago(200) });
        const first = await runDuePurges(PURGE_TASKS, deps);
        expect(Object.keys(first).sort()).toEqual(PURGE_TASKS.map((task) => task.id).sort());
        for (const [job, outcome] of Object.entries(first)) expect(outcome.status, job).toBe('ran');
        expect(fake.rows('notification').length).toBe(0);
        expect(Object.keys(await runDuePurges(PURGE_TASKS, deps))).toEqual([]);
    });

    test('à 1 000 membres et plus : des milliers de lignes sont traitées par lots bornés, jamais en une requête', async () => {
        for (let i = 0; i < 2300; i++) notif(`n${i}`, { isRead: false, createdAt: ago(200) });
        const task = PURGE_TASKS.find((candidate) => candidate.id === 'notifications')!;
        const outcome = await runPurgeTask(task, await makeCtx(deps), { batchSize: 1000, maxBatches: 2 });
        expect(outcome).toEqual({ status: 'ran', deleted: 2000, backlog: 300 });
    });
});

describe('tombstones des comptes effacés (R2)', () => {
    test('60 jours après l\'effacement ; plus récentes gardées', async () => {
        fake.seed('deletedSubject', { subjectHash: 'a'.repeat(64), deletedAt: ago(61) });
        fake.seed('deletedSubject', { subjectHash: 'b'.repeat(64), deletedAt: ago(59) });
        await run('privacy.tombstones');
        expect(fake.rows('deletedSubject').map((row: Row) => row.subjectHash)).toEqual(['b'.repeat(64)]);
    });
});

describe('reprise des effacements incomplets (R2)', () => {
    const accountDeps = (db: AccountDeletionDeps['db'], calls: string[], delegationsDown: () => boolean): AccountDeletionDeps => ({
        db,
        now: () => new Date(),
        deleteIdentity: async () => {},
        identityExists: async () => false,
        revokeTickets: async () => {},
        revokeDelegations: async (id) => { if (delegationsDown()) throw new Error('runtime'); calls.push(`delegations:${id}`); },
        disconnectCalendar: async () => {},
        revokeMembership: async () => {},
        deleteSupportNotifications: async () => {},
        lockOut: async () => {},
        revokeLinkTickets: async () => {},
        deleteFile: async () => {},
        log: () => {},
    });

    test('la tâche périodique termine un effacement resté en plan (User + tombstone) une fois le runtime revenu', async () => {
        fake.seed('user', { id: 'gone', email: 'g@example.org' });
        fake.seed('user', { id: 'stays', email: 's@example.org' });
        const calls: string[] = [];
        let down = true;
        const svc = await makeCtx(deps);
        const first = await deleteAccount('gone', { identity: 'best_effort' }, accountDeps(svc.db, calls, () => down)).catch((e: unknown) => e);
        expect((first as Error).name).toBe('AccountDeletionIncomplete');
        expect(fake.rows('user').length).toBe(2);

        down = false;
        const task = tombstoneReplayTask(async (db) => accountDeps(db, calls, () => down));
        const outcome = await runPurgeTask(task, svc);
        expect(outcome).toEqual({ status: 'ran', deleted: 1, backlog: 0 });
        expect(fake.rows('user').filter((u: Row) => !u.erasedAt).map((u: Row) => u.id)).toEqual(['stays']);
        expect(calls).toEqual(['delegations:gone']);

        // Fiche anonymisée (`erasedAt`) : elle reste en base mais le passage suivant ne la reprend plus.
        expect(await runPurgeTask(task, svc)).toEqual({ status: 'ran', deleted: 0, backlog: 0 });
        expect(calls).toEqual(['delegations:gone']);
    });

    test('bornée : au plus 50 effacements par passage, le reste au passage suivant', async () => {
        for (let i = 0; i < 60; i++) {
            fake.seed('user', { id: `g${i}`, email: null });
            fake.seed('deletedSubject', { subjectHash: subjectHash(`g${i}`), deletedAt: new Date() });
        }
        const task = tombstoneReplayTask(async (db) => accountDeps(db, [], () => false));
        expect(await runPurgeTask(task, await makeCtx(deps))).toEqual({ status: 'ran', deleted: 50, backlog: 10 });
    });
});

describe('transcription des appels (L19a) : segments jamais finalisés, 30 jours', () => {
    test('les segments de plus de 30 j partent, les autres restent ; une transcription abandonnée est marquée perdue', async () => {
        const tr = (id: string, status: string, days: number, activeKey: string | null = null): void => {
            fake.seed('callTranscript', { id, orgId: 'o', threadId: `t-${id}`, livekitRoom: `t-${id}`, startedBy: 'u', startedAt: ago(days), status, activeKey, finalizerUserId: status === 'finalizing' ? 'u' : null });
        };
        tr('old-finalizing', 'finalizing', 31);
        tr('old-done', 'done', 40);
        tr('recent-finalizing', 'finalizing', 5);
        tr('old-active', 'active', 31, 't-old-active');
        const seg = (transcriptId: string, seq: number, days: number): void => { fake.seed('callTranscriptSegment', { transcriptId, seq, speakerUserId: 'u', keyVersion: 1, ciphertext: 'gcm1:AAAAAAAA', createdAt: ago(days) }); };
        seg('old-finalizing', 0, 31);
        seg('old-finalizing', 1, 31);
        seg('recent-finalizing', 0, 29);
        // le dossier en attente de la transcription perdue part avec son contenu (même un fichier ordinaire), l'autre reste
        fake.seed('folder', { id: 'fp-old', orgId: 'o', workspaceId: 's', parentId: 'p', ownerId: 'u' });
        fake.seed('folder', { id: 'fp-old-sub', orgId: 'o', workspaceId: 's', parentId: 'fp-old', ownerId: 'u' });
        fake.seed('folder', { id: 'fp-recent', orgId: 'o', workspaceId: 's', parentId: 'p', ownerId: 'u' });
        fake.seed('storedFile', { id: 'file-old', folderId: 'fp-old', threadId: 't-old-finalizing' });
        fake.seed('storedFile', { id: 'file-old-sub', folderId: 'fp-old-sub', threadId: null });
        fake.seed('storedFile', { id: 'file-recent', folderId: 'fp-recent', threadId: 't-recent-finalizing' });
        fake.rows('callTranscript').find((t) => t.id === 'old-finalizing')!.pendingFolderId = 'fp-old';
        fake.rows('callTranscript').find((t) => t.id === 'recent-finalizing')!.pendingFolderId = 'fp-recent';
        const outcome = await run('callTranscript.segments');
        expect(fake.rows('folder').map((f) => f.id)).toEqual(['fp-recent']);
        expect(fake.rows('storedFile').map((f) => f.id)).toEqual(['file-recent']);
        expect(fake.rows('callTranscript').find((t) => t.id === 'old-finalizing')!.pendingFolderId).toBeNull();
        expect(fake.rows('callTranscript').find((t) => t.id === 'recent-finalizing')!.pendingFolderId).toBe('fp-recent');
        expect(outcome).toEqual({ status: 'ran', deleted: 2, backlog: 0 });
        expect(fake.rows('callTranscriptSegment').map((s) => s.transcriptId)).toEqual(['recent-finalizing']);
        const status = Object.fromEntries(fake.rows('callTranscript').map((t) => [t.id, t.status]));
        expect(status).toEqual({ 'old-finalizing': 'lost', 'old-done': 'done', 'recent-finalizing': 'finalizing', 'old-active': 'lost' });
        expect(fake.rows('callTranscript').find((t) => t.id === 'old-active')!.activeKey).toBeNull();
        expect(fake.rows('callTranscript').find((t) => t.id === 'old-finalizing')!.finalizerUserId).toBeNull();
    });
});
