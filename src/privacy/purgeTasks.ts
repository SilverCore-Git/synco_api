import type { Prisma } from '@prisma/client';
import { purgeOldWebhookAuditLogs } from '../services/webhookAuditCleanup.js';
import { purgeClosedPlanLinks } from '../services/aiRuntime/actionPlanMaintenance.js';
import { TERMINAL_PLAN_STATUSES } from '../services/aiRuntime/actionPlanGraph.js';
import {
    purgeConsumedInbox,
    purgeOldFeaturePolicyEvents,
    purgeOldSessionEvents,
    purgeOldThreadEnvelopeEvents,
} from '../services/aiRuntime/runtimeMaintenance.js';
import { AccountDeletionRefused, defaultAccountDeletionDeps, deleteAccount, type AccountDeletionDeps } from './accountDeletion.js';
import { deleteFolderTrees } from '../services/callTranscripts/callTranscriptCleanup.js';
import { replayTombstones } from './tombstoneReplay.js';
import { SUBJECT_FILE_ACTIONS } from './adminLog.js';
import { EXPORT_AFTER_DOWNLOAD_MS } from './exportService.js';
import {
    DAY_MS,
    NO_RESULT,
    addResults,
    catalogDays,
    catalogVariantDays,
    cutoffOf,
    orgIn,
    orgNotIn,
    purgeBatches,
    type PurgeCtx,
    type PurgeResult,
    type PurgeTask,
} from './purgeEngine.js';

/**
 * Registre des tâches de purge (C2 §3 et §5, lot R1). Une tâche par `purgeJob` déclaré `running` dans
 * le catalogue ; `purgeTasks.test.ts` échoue si le registre et le catalogue divergent.
 *
 * Règles communes :
 * - les durées viennent du catalogue (`catalogDays`), jamais d'un nombre écrit ici ;
 * - chaque clause lit les plus anciens d'abord, par lots (`purgeBatches`), puis `deleteMany({ id: { in } })` ;
 * - dans le doute sur ce qu'une ligne devient, on NE supprime PAS (les cas laissés de côté sont notés
 *   dans `vibe/session_log.md`).
 */

const HOUR_MS = 60 * 60 * 1000;
/** Marge technique (pas une durée de conservation) avant de supprimer ce qu'un traitement en cours peut encore toucher. */
const SETTLE_MS = HOUR_MS;

const idsOf = (rows: ReadonlyArray<{ id: string }>): string[] => rows.map((row) => row.id);

// ───────────────────────── 1. Notifications (C2 §3 point 1) ─────────────────────────

function notificationClauses(ctx: PurgeCtx): Prisma.NotificationWhereInput[] {
    const read = cutoffOf(ctx.now, catalogDays('notifications'));
    const unread = cutoffOf(ctx.now, catalogVariantDays('notifications', 'non lue'));
    return [
        // Lues : 35 jours après la lecture.
        { isRead: true, readAt: { lt: read } },
        // Lues avant l'existence de `readAt` : `updatedAt` est une ancre provisoire (la ligne n'a plus bougé depuis).
        { isRead: true, readAt: null, updatedAt: { lt: read } },
        // Non lues : 180 jours après leur création.
        { isRead: false, createdAt: { lt: unread } },
    ];
}

const notificationsTask: PurgeTask = {
    id: 'notifications',
    dataTypeId: 'notifications',
    intervalMs: HOUR_MS,
    async run(ctx) {
        let total = NO_RESULT;
        for (const where of notificationClauses(ctx)) {
            total = addResults(total, await purgeBatches(ctx, {
                ids: async (take) => idsOf(await ctx.db.notification.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
                remove: async (ids) => (await ctx.db.notification.deleteMany({ where: { id: { in: ids } } })).count,
                remaining: () => ctx.db.notification.count({ where }),
            }));
        }
        return total;
    },
};

// ───────────────────────── 2. Webhooks reçus (point 2) ─────────────────────────

/**
 * Traités : 7 jours après réception. En échec : 30 jours. Un message `pending` de plus de 24 h est
 * un traitement mort (le contrôleur passe désormais en `failed` sur erreur) : traité comme `failed`.
 * Le délai de 30 jours (très au-delà de 24 h) garantit qu'un traitement en cours n'est jamais touché.
 */
const webhookInboundTask: PurgeTask = {
    id: 'webhook.inbound',
    dataTypeId: 'webhook.inbound',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const clauses: Prisma.WebhookMessageWhereInput[] = [
            { status: 'processed', receivedAt: { lt: cutoffOf(ctx.now, catalogDays('webhook.inbound')) } },
            { status: { in: ['failed', 'pending'] }, receivedAt: { lt: cutoffOf(ctx.now, catalogVariantDays('webhook.inbound', 'échec')) } },
        ];
        let total = NO_RESULT;
        for (const where of clauses) {
            total = addResults(total, await purgeBatches(ctx, {
                ids: async (take) => idsOf(await ctx.db.webhookMessage.findMany({ where, orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
                remove: async (ids) => (await ctx.db.webhookMessage.deleteMany({ where: { id: { in: ids } } })).count,
                remaining: () => ctx.db.webhookMessage.count({ where }),
            }));
        }
        return total;
    },
};

// ───────────────────────── 5. Purges écrites mais jamais lancées (point 5) ─────────────────────────

/** `purgeOldWebhookAuditLogs(retentionDays)` : même fonction, même signature, maintenant bornée et lancée. */
const webhookAuditTask: PurgeTask = {
    id: 'webhook.audit',
    dataTypeId: 'webhook.audit',
    intervalMs: HOUR_MS,
    async run(ctx, run) {
        const deleted = await purgeOldWebhookAuditLogs(run.days, { batchSize: ctx.batchSize, maxBatches: ctx.maxBatches, db: ctx.db, now: ctx.now.getTime(), gate: ctx.gate });
        const before = cutoffOf(ctx.now, run.days);
        return { deleted, backlog: ctx.dryRun || deleted >= ctx.batchSize * ctx.maxBatches ? await ctx.db.webhookAuditLog.count({ where: { timestamp: { lt: before } } }) : 0 };
    },
};

/**
 * Jetons de notification (toutes plateformes, FCM compris) : supprimés dès qu'ils ne fonctionnent plus
 * (`isActive: false`), ou après 180 jours sans usage. « Sans usage » = `lastUsedAt` POSÉ et plus ancien que
 * l'échéance (écrit à chaque envoi réussi, `pushTokenUsage.ts`), et `updatedAt` (bougé par chaque
 * ré-enregistrement) aussi : un appareil qui se ré-enregistre n'est jamais purgé. Un jeton sans `lastUsedAt`
 * (jamais utilisé, ou antérieur à cette écriture) n'est supprimé que s'il est `isActive: false` : dans le
 * doute on garde. `cleanupOldAPNSTokens` (APNs seulement, non bornée) n'est plus la référence : elle reste
 * en place, non appelée.
 */
const pushTokensTask: PurgeTask = {
    id: 'push.staleTokens',
    dataTypeId: 'push.tokens',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const unused = cutoffOf(ctx.now, catalogVariantDays('push.tokens', 'inutilisé'));
        const settled = new Date(ctx.now.getTime() - SETTLE_MS);
        const clauses: Prisma.NotificationTokenWhereInput[] = [
            { isActive: false, updatedAt: { lt: settled } },
            { isActive: true, updatedAt: { lt: unused }, lastUsedAt: { lt: unused } },
        ];
        let total = NO_RESULT;
        for (const where of clauses) {
            total = addResults(total, await purgeBatches(ctx, {
                ids: async (take) => idsOf(await ctx.db.notificationToken.findMany({ where, orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
                remove: async (ids) => (await ctx.db.notificationToken.deleteMany({ where: { id: { in: ids } } })).count,
                remaining: () => ctx.db.notificationToken.count({ where }),
            }));
        }
        return total;
    },
};

// ───────────────────────── 6. Lignes éphémères expirées (point 6) ─────────────────────────

/** Demandes de liaison d'appareil et de réinitialisation de code : supprimées une fois expirées. */
const expiredRequestsTask: PurgeTask = {
    id: 'e2ee.expiredRequests',
    dataTypeId: 'e2ee.ephemeral',
    intervalMs: 10 * 60_000,
    async run(ctx) {
        const linkWhere: Prisma.DeviceLinkRequestWhereInput = { expiresAt: { lt: ctx.now } };
        const resetWhere: Prisma.PinResetRequestWhereInput = { expiresAt: { lt: ctx.now } };
        const links = await purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.deviceLinkRequest.findMany({ where: linkWhere, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.deviceLinkRequest.deleteMany({ where: { id: { in: ids } } })).count,
            remaining: () => ctx.db.deviceLinkRequest.count({ where: linkWhere }),
        });
        // La clé primaire de PinResetRequest est userId (une demande par compte).
        const resets = await purgeBatches(ctx, {
            ids: async (take) => (await ctx.db.pinResetRequest.findMany({ where: resetWhere, orderBy: [{ expiresAt: 'asc' }, { userId: 'asc' }], take, select: { userId: true } })).map((row) => row.userId),
            remove: async (ids) => (await ctx.db.pinResetRequest.deleteMany({ where: { userId: { in: ids } } })).count,
            remaining: () => ctx.db.pinResetRequest.count({ where: resetWhere }),
        });
        return addResults(links, resets);
    },
};

/**
 * Invitations d'organisation dont la date d'expiration est passée. LAISSÉ DE CÔTÉ par prudence : les
 * liens sans expiration (`expiresAt` nul : liens permanents voulus) et les invitations épuisées
 * (`uses >= maxUses` : comparaison de deux colonnes, non exprimable sans SQL brut). Le plafond de
 * 30 jours du catalogue pour les invitations ciblées n'est donc pas appliqué.
 */
const expiredInvitesTask: PurgeTask = {
    id: 'org.expiredInvites',
    dataTypeId: 'org.invites',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const where: Prisma.OrgInviteWhereInput = { expiresAt: { lt: ctx.now } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.orgInvite.findMany({ where, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.orgInvite.deleteMany({ where: { id: { in: ids } } })).count,
            remaining: () => ctx.db.orgInvite.count({ where }),
        });
    },
};

/** Invitations dans un salon : 7 jours après leur expiration. */
const expiredThreadInvitesTask: PurgeTask = {
    id: 'org.expiredThreadInvites',
    dataTypeId: 'org.threadInvites',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const where: Prisma.ThreadInviteWhereInput = { expiresAt: { lt: cutoffOf(ctx.now, catalogDays('org.threadInvites')) } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.threadInvite.findMany({ where, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.threadInvite.deleteMany({ where: { id: { in: ids } } })).count,
            remaining: () => ctx.db.threadInvite.count({ where }),
        });
    },
};

/**
 * Rappels d'évènements ponctuels (`remindAt` renseigné) : 1 jour après la FIN de l'évènement. On exige que
 * l'évènement soit passé (relation `event`) : un rappel envoyé d'un évènement futur reste. Les rappels
 * d'une série récurrente (`remindAt` nul) ne sont jamais touchés.
 */
const pastRemindersTask: PurgeTask = {
    id: 'calendar.pastReminders',
    dataTypeId: 'calendar.reminders',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const before = cutoffOf(ctx.now, catalogDays('calendar.reminders'));
        const where: Prisma.EventReminderWhereInput = { remindAt: { not: null, lt: before }, event: { endAt: { lt: before } } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.eventReminder.findMany({ where, orderBy: [{ remindAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.eventReminder.deleteMany({ where: { id: { in: ids } } })).count,
            remaining: () => ctx.db.eventReminder.count({ where }),
        });
    },
};

/** États de connexion Google (flux OAuth) expirés. */
const expiredOAuthStatesTask: PurgeTask = {
    id: 'calendar.expiredOAuthStates',
    dataTypeId: 'calendar.oauthState',
    intervalMs: 10 * 60_000,
    async run(ctx) {
        const where: Prisma.ExternalCalendarOAuthStateWhereInput = { expiresAt: { lt: ctx.now } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.externalCalendarOAuthState.findMany({ where, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.externalCalendarOAuthState.deleteMany({ where: { id: { in: ids } } })).count,
            remaining: () => ctx.db.externalCalendarOAuthState.count({ where }),
        });
    },
};

// ───────────────────────── 7. Délégations closes (point 7) ─────────────────────────

const CLOSED_DELEGATION_STATUSES = ['revoked', 'expired', 'superseded'];

/**
 * Délégation close (révoquée, expirée, remplacée) : l'enveloppe `wrap` (clés scellées devenues inutiles)
 * est VIDÉE et marquée (`wrapPurgedAt`) ; les entrées restantes sont supprimées. La ligne elle-même
 * reste : elle porte le mandat public tant qu'une ThreadKey y renvoie (catalogue, ligne 46). `wrap` n'est
 * lue que pour les délégations actives (`GET /delegations`). Une délégation active n'est jamais touchée.
 */
const closedDelegationsTask: PurgeTask = {
    id: 'ai.closedDelegations',
    dataTypeId: 'ai.delegations',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const settled = new Date(ctx.now.getTime() - SETTLE_MS);
        const where: Prisma.AiRuntimeDelegationWhereInput = { status: { in: CLOSED_DELEGATION_STATUSES }, wrapPurgedAt: null, updatedAt: { lt: settled } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.aiRuntimeDelegation.findMany({ where, orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => {
                await ctx.db.aiRuntimeDelegationEntry.deleteMany({ where: { delegationId: { in: ids }, delegation: { status: { in: CLOSED_DELEGATION_STATUSES } } } });
                // Condition rejouée : une délégation devenue active entre-temps n'est pas touchée.
                const { count } = await ctx.db.aiRuntimeDelegation.updateMany({
                    where: { id: { in: ids }, status: { in: CLOSED_DELEGATION_STATUSES }, wrapPurgedAt: null },
                    data: { wrap: '', wrapPurgedAt: ctx.now },
                });
                return count;
            },
            remaining: () => ctx.db.aiRuntimeDelegation.count({ where }),
        });
    },
};

// ───────────────────────── 10. Types sans durée (point 10) ─────────────────────────

/** Historique des tâches : 2 ans (PC68). */
const taskEventsTask: PurgeTask = {
    id: 'content.taskEvents',
    dataTypeId: 'content.taskEvents',
    intervalMs: 6 * HOUR_MS,
    async run(ctx) {
        const where: Prisma.TaskEventWhereInput = { createdAt: { lt: cutoffOf(ctx.now, catalogDays('content.taskEvents')) } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.taskEvent.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.taskEvent.deleteMany({ where: { id: { in: ids } } })).count,
            remaining: () => ctx.db.taskEvent.count({ where }),
        });
    },
};

/**
 * Tickets SAV clos depuis plus d'un an (PC68, durée « preuve » à valider par un juriste). Seul le statut
 * CLOSED avec `closedAt` renseigné est visé : un ticket rouvert ou sans date de clôture reste. Les clés,
 * messages, réactions, étiquettes, évènements et pièces jointes partent en cascade (schéma) ; les blobs
 * orphelins sont balayés par `cdnMaintenance`.
 */
const closedTicketsTask: PurgeTask = {
    id: 'support.closedTickets',
    dataTypeId: 'support.tickets',
    intervalMs: 6 * HOUR_MS,
    async run(ctx) {
        const where: Prisma.SupportTicketWhereInput = { status: 'CLOSED', closedAt: { lt: cutoffOf(ctx.now, catalogDays('support.tickets')) } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.supportTicket.findMany({ where, orderBy: [{ closedAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            // Condition rejouée : un ticket rouvert entre la lecture et la suppression reste.
            remove: async (ids) => (await ctx.db.supportTicket.deleteMany({ where: { id: { in: ids }, ...where } })).count,
            remaining: () => ctx.db.supportTicket.count({ where }),
        });
    },
};

/** Autorisations d'agir révoquées : 90 jours après la révocation. Une autorisation active n'est jamais touchée. */
const revokedAuthorizationsTask: PurgeTask = {
    id: 'ai.revokedAuthorizations',
    dataTypeId: 'ai.authorizations',
    intervalMs: 6 * HOUR_MS,
    async run(ctx) {
        const where: Prisma.AiSessionAuthorizationWhereInput = { revokedAt: { not: null, lt: cutoffOf(ctx.now, catalogVariantDays('ai.authorizations', 'révoquée')) } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.aiSessionAuthorization.findMany({ where, orderBy: [{ revokedAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.aiSessionAuthorization.deleteMany({ where: { id: { in: ids }, ...where } })).count,
            remaining: () => ctx.db.aiSessionAuthorization.count({ where }),
        });
    },
};

/** Partages d'agenda refusés ou révoqués : 30 jours après la réponse. En attente ou acceptés : jamais touchés. */
const closedGrantsTask: PurgeTask = {
    id: 'calendar.closedGrants',
    dataTypeId: 'calendar.grants',
    intervalMs: 6 * HOUR_MS,
    async run(ctx) {
        const where: Prisma.CalendarAccessGrantWhereInput = {
            status: { in: ['DECLINED', 'REVOKED'] },
            respondedAt: { lt: cutoffOf(ctx.now, catalogVariantDays('calendar.grants', 'révoqué')) },
        };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.calendarAccessGrant.findMany({ where, orderBy: [{ respondedAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.calendarAccessGrant.deleteMany({ where: { id: { in: ids }, ...where } })).count,
            remaining: () => ctx.db.calendarAccessGrant.count({ where }),
        });
    },
};

// ───────────────────────── Mémoire de l'agent (PC135) ─────────────────────────

/**
 * Souvenirs échus : `expiresAt` (updatedAt + 365 j, repoussé par « Garder ») dépassé. La durée est portée par la ligne,
 * calculée à l'écriture avec `MEMORY_RETENTION_DAYS` (égal au catalogue, vérifié par catalog.test.ts). Bornée, une fois par jour.
 */
const memoryTask: PurgeTask = {
    id: 'ai.memory',
    dataTypeId: 'ai.memory',
    intervalMs: DAY_MS,
    async run(ctx) {
        const where: Prisma.AiMemoryEntryWhereInput = { expiresAt: { lt: ctx.now } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.aiMemoryEntry.findMany({ where, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            // Condition rejouée : un souvenir gardé (« Garder ») entre la lecture et la suppression reste.
            remove: async (ids) => (await ctx.db.aiMemoryEntry.deleteMany({ where: { id: { in: ids }, ...where } })).count,
            remaining: () => ctx.db.aiMemoryEntry.count({ where }),
        });
    },
};

// ───────────────────────── Transcription des appels (L19a, CALL_TRANSCRIPTION_FEATURE.md §4.7) ─────────────────────────

/**
 * Segments chiffrés temporaires d'une transcription jamais finalisée : 30 jours après leur création (confirmé le
 * 2026-12-15). La transcription encore « active » ou « finalisation » depuis plus longtemps est marquée `lost`
 * (« transcription perdue » dans l'onglet Précédentes), même sans segment. Une finalisation normale supprime les
 * segments dans sa transaction : cette tâche ne ramasse que les abandons.
 */
const callTranscriptSegmentsTask: PurgeTask = {
    id: 'callTranscript.segments',
    dataTypeId: 'content.callTranscriptSegments',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const before = cutoffOf(ctx.now, catalogDays('content.callTranscriptSegments'));
        if (!ctx.dryRun) {
            // Le dossier en attente d'une transcription qui passe en `lost` part avec son contenu (fichiers puis dossier) :
            // sans clé lisible ni finaliseur, il ne servirait plus à rien (revue I1). Les lignes de fichiers partent ; le blob
            // chiffré, devenu orphelin, est balayé par l'entretien du stockage.
            const stale = { status: { in: ['active', 'finalizing'] }, startedAt: { lt: before } };
            for (let batch = 0; batch < ctx.maxBatches; batch++) {
                const rows = await ctx.db.callTranscript.findMany({ where: { ...stale, pendingFolderId: { not: null } }, select: { id: true, pendingFolderId: true }, take: ctx.batchSize });
                if (rows.length === 0) break;
                await deleteFolderTrees(ctx.db, rows.map((r) => r.pendingFolderId).filter((id): id is string => !!id), async (id) => void (await ctx.db.storedFile.deleteMany({ where: { id } })));
                await ctx.db.callTranscript.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { pendingFolderId: null } });
            }
            await ctx.db.callTranscript.updateMany({
                where: { status: { in: ['active', 'finalizing'] }, startedAt: { lt: before } },
                data: { status: 'lost', activeKey: null, finalizerUserId: null, finalizerLeaseUntil: null },
            });
        }
        const where: Prisma.CallTranscriptSegmentWhereInput = { createdAt: { lt: before } };
        return purgeBatches(ctx, {
            ids: async (take) => (await ctx.db.callTranscriptSegment.findMany({ where, orderBy: [{ id: 'asc' }], take, select: { id: true } })).map((row) => String(row.id)),
            remove: async (ids) => (await ctx.db.callTranscriptSegment.deleteMany({ where: { id: { in: ids.map(Number) } } })).count,
            remaining: () => ctx.db.callTranscriptSegment.count({ where }),
        });
    },
};

// ───────────────────────── Plans d'action (PC56) : seule durée réglable par org ─────────────────────────

/**
 * Plans d'action terminés : `days` jours après leur dernière mise à jour (30 par défaut, réglable par org
 * entre 7 et 365). Avant la suppression, rattrapage du lien objet ↔ action des plans clos (`purgeClosedPlanLinks`,
 * PC56, fonction inchangée), idempotent et borné.
 * Un plan non terminal (proposé, accepté, en cours) n'est jamais supprimé.
 */
function actionPlansTask(): PurgeTask {
    return {
        id: 'ai.actionPlans',
        dataTypeId: 'ai.actionPlans',
        intervalMs: HOUR_MS,
        orgScoped: true,
        async run(ctx, run) {
            const links = await purgeClosedPlanLinks(ctx.svc, { batchSize: ctx.batchSize, maxBatches: ctx.maxBatches, gate: ctx.gate });
            const where: Prisma.AiActionPlanWhereInput = {
                status: { in: [...TERMINAL_PLAN_STATUSES] },
                updatedAt: { lt: cutoffOf(ctx.now, run.days) },
                ...orgIn(run.orgIds),
                ...orgNotIn(run.excludeOrgIds),
            };
            const result = await purgeBatches(ctx, {
                ids: async (take) => idsOf(await ctx.db.aiActionPlan.findMany({ where, orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
                remove: async (ids) => (await ctx.db.aiActionPlan.deleteMany({ where: { id: { in: ids }, status: { in: [...TERMINAL_PLAN_STATUSES] } } })).count,
                remaining: () => ctx.db.aiActionPlan.count({ where }),
            });
            return { deleted: result.deleted + links, backlog: result.backlog };
        },
    };
}

// ───────────────────────── Purges existantes, déclarées sans changer leur signature ─────────────────────────

/** Boîte de réception consommée depuis plus de 7 jours : `purgeConsumedInbox` (runtimeMaintenance.ts). */
const inboxTask: PurgeTask = {
    id: 'ai.inbox',
    dataTypeId: 'ai.inbox',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const deleted = await purgeConsumedInbox(ctx.svc, { batchSize: ctx.batchSize, maxBatches: ctx.maxBatches, gate: ctx.gate });
        const where: Prisma.AiChatInboxItemWhereInput = { consumedAt: { lt: new Date(ctx.now.getTime() - catalogDays('ai.inbox') * DAY_MS) } };
        return { deleted, backlog: await ctx.db.aiChatInboxItem.count({ where }) };
    },
};

/** Journal des conversations : 90 jours (`SESSION_EVENT_RETENTION_MS`, PC22). */
const sessionEventsTask: PurgeTask = {
    id: 'ai.sessionEvents',
    dataTypeId: 'ai.sessionEvents',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const deleted = await purgeOldSessionEvents(ctx.svc, { batchSize: ctx.batchSize, maxBatches: ctx.maxBatches, gate: ctx.gate });
        const where: Prisma.AiChatSessionEventWhereInput = { createdAt: { lt: cutoffOf(ctx.now, catalogDays('ai.sessionEvents')) } };
        return { deleted, backlog: await ctx.db.aiChatSessionEvent.count({ where }) };
    },
};

/** Journal des clés de salons créés par l'IA : 1 an (`THREAD_ENVELOPE_EVENT_RETENTION_MS`, PC29). */
const envelopeEventsTask: PurgeTask = {
    id: 'ai.envelopeEvents',
    dataTypeId: 'ai.envelopeEvents',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const deleted = await purgeOldThreadEnvelopeEvents(ctx.svc, { batchSize: ctx.batchSize, maxBatches: ctx.maxBatches, gate: ctx.gate });
        const where: Prisma.AiThreadEnvelopeEventWhereInput = { createdAt: { lt: cutoffOf(ctx.now, catalogDays('ai.envelopeEvents')) } };
        return { deleted, backlog: await ctx.db.aiThreadEnvelopeEvent.count({ where }) };
    },
};

/** Journal des politiques d'org : 1 an (`FEATURE_POLICY_EVENT_RETENTION_MS`, PC48, L03h). Un lot par passage. */
const policyEventsTask: PurgeTask = {
    id: 'ai.policyEvents',
    dataTypeId: 'ai.policyEvents',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const deleted = await purgeOldFeaturePolicyEvents(ctx.svc, { batchSize: ctx.batchSize, gate: ctx.gate });
        const where: Prisma.AiFeaturePolicyEventWhereInput = { createdAt: { lt: cutoffOf(ctx.now, catalogDays('ai.policyEvents')) } };
        return { deleted, backlog: await ctx.db.aiFeaturePolicyEvent.count({ where }) };
    },
};

/** Tombstones des comptes effacés (R2) : 60 jours après l'effacement (rotation des sauvegardes + 30 j). */
const tombstonesTask: PurgeTask = {
    id: 'privacy.tombstones',
    dataTypeId: 'privacy.tombstones',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const where: Prisma.DeletedSubjectWhereInput = { deletedAt: { lt: cutoffOf(ctx.now, catalogDays('privacy.tombstones')) } };
        return purgeBatches(ctx, {
            ids: async (take) => (await ctx.db.deletedSubject.findMany({ where, orderBy: [{ deletedAt: 'asc' }, { subjectHash: 'asc' }], take, select: { subjectHash: true } })).map((row) => row.subjectHash),
            remove: async (ids) => (await ctx.db.deletedSubject.deleteMany({ where: { subjectHash: { in: ids } } })).count,
            remaining: () => ctx.db.deletedSubject.count({ where }),
        });
    },
};

/** Effacements repris par passage : borne le temps tenu sous le bail (la suite part au passage suivant). */
const TOMBSTONE_REPLAY_MAX_ERASE = 50;

/**
 * Termine les effacements incomplets (R2) : une étape externe (runtime, Google) ou la transaction a
 * échoué, la ligne `User` et la tombstone sont restées. `replayTombstones(apply)` repasse ces comptes
 * par le service d'effacement. Un compte refusé (propriétaire d'org restauré) reste pour traitement
 * manuel (script `privacy:replay-tombstones`), il ne bloque pas les autres.
 */
export function tombstoneReplayTask(makeDeps: (db: PurgeCtx['db']) => Promise<AccountDeletionDeps> = defaultReplayDeps): PurgeTask {
    return {
        id: 'privacy.tombstoneReplay',
        dataTypeId: 'privacy.tombstones',
        intervalMs: HOUR_MS,
        async run(ctx) {
            let deps: AccountDeletionDeps | null = null;
            const report = await replayTombstones(ctx.db, async (userId) => {
                deps ??= await makeDeps(ctx.db);
                await deleteAccount(userId, { identity: 'best_effort' }, deps);
            }, {
                apply: true,
                maxErase: TOMBSTONE_REPLAY_MAX_ERASE,
                gate: ctx.gate,
                isRefusal: (error) => (error instanceof AccountDeletionRefused ? error.code : null),
            });
            return { deleted: report.erased.length, backlog: report.matched.length - report.erased.length };
        },
    };
}

async function defaultReplayDeps(db: PurgeCtx['db']): Promise<AccountDeletionDeps> {
    return { ...(await defaultAccountDeletionDeps()), db };
}

// ───────────────────────── Demandes, journal, exports, mesures (R4 et R3) ─────────────────────────

/** Demandes RGPD : 3 ans après la clôture (PC68, preuve [À VALIDER PAR UN JURISTE]). Une demande ouverte n'est jamais touchée. */
const privacyRequestsTask: PurgeTask = {
    id: 'privacy.requests',
    dataTypeId: 'privacy.requests',
    intervalMs: 24 * HOUR_MS,
    async run(ctx) {
        const where: Prisma.PrivacyRequestWhereInput = { closedAt: { lt: cutoffOf(ctx.now, catalogDays('privacy.requests')) } };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.privacyRequest.findMany({ where, orderBy: [{ closedAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.privacyRequest.deleteMany({ where: { id: { in: ids }, ...where } })).count,
            remaining: () => ctx.db.privacyRequest.count({ where }),
        });
    },
};

/** Journal admin : 1 an ; ouvertures de fiche : 3 ans (variante du catalogue). */
const privacyAdminLogTask: PurgeTask = {
    id: 'privacy.adminLog',
    dataTypeId: 'privacy.adminLog',
    intervalMs: 24 * HOUR_MS,
    async run(ctx) {
        const subjectActions = [...SUBJECT_FILE_ACTIONS];
        const clauses: Prisma.PrivacyAdminLogWhereInput[] = [
            { action: { notIn: subjectActions }, createdAt: { lt: cutoffOf(ctx.now, catalogDays('privacy.adminLog')) } },
            { action: { in: subjectActions }, createdAt: { lt: cutoffOf(ctx.now, catalogVariantDays('privacy.adminLog', 'fiche')) } },
        ];
        let total = NO_RESULT;
        for (const where of clauses) {
            total = addResults(total, await purgeBatches(ctx, {
                ids: async (take) => idsOf(await ctx.db.privacyAdminLog.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
                remove: async (ids) => (await ctx.db.privacyAdminLog.deleteMany({ where: { id: { in: ids } } })).count,
                remaining: () => ctx.db.privacyAdminLog.count({ where }),
            }));
        }
        return total;
    },
};


/** Exports : 7 jours après la création, 24 h après le téléchargement. */
const privacyExportsTask: PurgeTask = {
    id: 'privacy.exports',
    dataTypeId: 'privacy.exports',
    intervalMs: HOUR_MS,
    async run(ctx) {
        const where: Prisma.PrivacyExportWhereInput = {
            OR: [
                { createdAt: { lt: cutoffOf(ctx.now, catalogDays('privacy.exports')) } },
                { downloadedAt: { lt: new Date(ctx.now.getTime() - EXPORT_AFTER_DOWNLOAD_MS) } },
            ],
        };
        return purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.privacyExport.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.privacyExport.deleteMany({ where: { id: { in: ids } } })).count,
            remaining: () => ctx.db.privacyExport.count({ where }),
        });
    },
};

/** Mesures de taille (`PrivacySizeSnapshot`) et études de taille terminées (`PrivacySizeStudy`) : 90 jours. `PrivacyJobRun` garde une ligne par tâche, rien à y purger. */
const privacyJobRunsTask: PurgeTask = {
    id: 'privacy.jobRuns',
    dataTypeId: 'privacy.settings',
    intervalMs: 24 * HOUR_MS,
    async run(ctx) {
        const cutoff = cutoffOf(ctx.now, catalogVariantDays('privacy.settings', 'mesures'));
        const snapshots: Prisma.PrivacySizeSnapshotWhereInput = { measuredAt: { lt: cutoff } };
        const studies: Prisma.PrivacySizeStudyWhereInput = { startedAt: { lt: cutoff }, status: { not: 'RUNNING' } };
        const first = await purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.privacySizeSnapshot.findMany({ where: snapshots, orderBy: [{ measuredAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.privacySizeSnapshot.deleteMany({ where: { id: { in: ids } } })).count,
            remaining: () => ctx.db.privacySizeSnapshot.count({ where: snapshots }),
        });
        return addResults(first, await purgeBatches(ctx, {
            ids: async (take) => idsOf(await ctx.db.privacySizeStudy.findMany({ where: studies, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], take, select: { id: true } })),
            remove: async (ids) => (await ctx.db.privacySizeStudy.deleteMany({ where: { id: { in: ids }, ...studies } })).count,
            remaining: () => ctx.db.privacySizeStudy.count({ where: studies }),
        }));
    },
};

export const PURGE_TASKS: readonly PurgeTask[] = [
    notificationsTask,
    webhookInboundTask,
    webhookAuditTask,
    pushTokensTask,
    expiredRequestsTask,
    expiredInvitesTask,
    expiredThreadInvitesTask,
    pastRemindersTask,
    expiredOAuthStatesTask,
    closedDelegationsTask,
    taskEventsTask,
    closedTicketsTask,
    revokedAuthorizationsTask,
    closedGrantsTask,
    actionPlansTask(),
    memoryTask,
    callTranscriptSegmentsTask,
    inboxTask,
    sessionEventsTask,
    envelopeEventsTask,
    policyEventsTask,
    tombstonesTask,
    tombstoneReplayTask(),
    privacyRequestsTask,
    privacyAdminLogTask,
    privacyExportsTask,
    privacyJobRunsTask,
];

/** Pour l'usage de R3 (aperçu, purge manuelle). */
export type { PurgeResult };
