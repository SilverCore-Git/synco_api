import { z } from 'zod';
import {
    listUserNotifications, markOwnNotificationsRead, markNotificationsReadByContext, markAllNotificationsAsRead,
    deleteOwnNotification, applyMutes, createSelfReminder, NOTIFICATIONS_PAGE_MAX, type MuteChange,
} from '../../notificationService.js';
import { setOwnStatus, setOwnStatusMessage, STATUS_MESSAGE_MAX_LENGTH } from '../../presence.js';
import { ensureThreadInOrg } from '../../threadsService.js';
import { ensureSpaceInOrg } from '../../spacesService.js';
import { requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { io } from '@/websocket/ws.js';
import { ok, fail, type ServiceResult } from '../serviceResult.js';
import type { UserStatus } from '@/types/types.js';
import type { ToolExecutionContext, ToolSpec } from '../toolSpec.js';

const id = z.string().min(1).max(100);

/** Clés de `Notification.data` que l'agent voit : des identifiants de contexte, jamais le JSON brut. */
const CONTEXT_KEYS = ['threadId', 'dmUserId', 'ticketId', 'spaceId', 'taskId', 'eventId', 'conversationId'] as const;

function contextOf(data: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
    for (const key of CONTEXT_KEYS) {
        const value = (data as Record<string, unknown>)[key];
        if (typeof value === 'string' && value.length <= 100) out[key] = value;
    }
    return out;
}

/** Les notifications sont personnelles : aucune organisation n'entre en jeu, sauf pour les sourdines. */
function run<S extends z.ZodTypeAny>(
    schema: S,
    fn: (ctx: { orgId: string; userId: string }, args: z.infer<S>) => Promise<ServiceResult<unknown>>,
): (ctx: ToolExecutionContext) => Promise<ServiceResult<unknown>> {
    return async ({ orgId, userId, args }) => {
        const parsed = schema.safeParse(args);
        if (!parsed.success) return fail(400, 'Paramètres invalides.');
        return fn({ orgId, userId }, parsed.data);
    };
}

const listParams = z.object({
    unreadOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(NOTIFICATIONS_PAGE_MAX).optional(),
    offset: z.number().int().min(0).max(100000).optional(),
});

/** Un seul critère à la fois : on ne marque pas « tout » par un argument d'un outil qui se présente comme ciblé. */
const markReadParams = z.object({
    ids: z.array(id).min(1).max(200).optional(),
    threadId: id.optional(),
    peerId: id.optional(),
    all: z.literal(true).optional(),
}).refine(a => [a.ids, a.threadId, a.peerId, a.all].filter(v => v !== undefined).length === 1, {
    message: 'Un seul critère : ids, threadId, peerId ou all.',
});

const dismissParams = z.object({ id });

const MUTE_MAX_MS = 366 * 24 * 60 * 60 * 1000;
const mutesParams = z.object({
    targets: z.array(z.object({
        kind: z.enum(['thread', 'space']),
        id,
        muted: z.boolean(),
        until: z.string().datetime().optional(),
    })).min(1).max(50),
});

const notifyMeParams = z.object({
    title: z.string().min(1).max(200),
    body: z.string().max(1000).optional(),
    // Pas d'envoi différé : un argument inconnu (`at`) est refusé plutôt qu'ignoré en silence.
}).strict();

const statusParams = z.object({
    status: z.enum(['online', 'away', 'dnd', 'invisible']),
}).strict();

/** Un message de statut, ou `clear: true` pour l'effacer ; jamais les deux. */
const statusMessageParams = z.object({
    message: z.string().min(1).max(STATUS_MESSAGE_MAX_LENGTH * 2).optional(),
    until: z.string().datetime().optional(),
    clear: z.literal(true).optional(),
}).strict().refine(a => (a.clear === true) !== (a.message !== undefined) && !(a.clear && a.until), {
    message: 'Un message (avec échéance facultative) ou clear: true.',
});

/** Statut du catalogue → statut de la plateforme (`away` est `idle`, `invisible` est `offline`). */
const STATUS_MAP: Record<z.infer<typeof statusParams>['status'], UserStatus> = {
    online: 'online', away: 'idle', dnd: 'dnd', invisible: 'offline',
};

const NOT_FOUND_TARGET = 'Salon ou espace introuvable ou inaccessible.';

/** Vérifie qu'on peut mettre ce salon ou cet espace en sourdine : dans l'org de la conversation ET accessible à soi. */
async function checkMuteTarget(orgId: string, userId: string, kind: 'thread' | 'space', targetId: string): Promise<boolean> {
    const inOrg = kind === 'thread' ? await ensureThreadInOrg(orgId, targetId) : await ensureSpaceInOrg(orgId, targetId);
    if (!inOrg.ok) return false;
    const access = kind === 'thread' ? await requireThreadAccess(userId, targetId) : await requireSpaceAccess(userId, targetId);
    return access.ok;
}

export const notificationsTools: ToolSpec[] = [
    {
        name: 'list_notifications',
        thirdPartyText: true,
        untrusted: 'notification',
        domain: 'notifications',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['notifications', 'non lues', 'alertes', 'unread', 'inbox'],
        core: false,
        runtime: 'yes',
        description: `Lister mes notifications (les plus récentes d'abord), avec le nombre de non lues. Page de ${NOTIFICATIONS_PAGE_MAX} au plus : \`truncated\` indique qu'il en reste.`,
        parameters: listParams,
        category: 'server',
        mutating: false,
        execute: run(listParams, async ({ userId }, a) => {
            const limit = a.limit ?? 20;
            const offset = a.offset ?? 0;
            const { notifications, total, unreadCount } = await listUserNotifications(userId, {
                read: a.unreadOnly ? false : undefined, limit, offset,
            });
            return ok({
                notifications: notifications.map(n => ({
                    id: n.id,
                    type: n.type,
                    title: n.title,
                    body: n.body,
                    isRead: n.isRead,
                    createdAt: n.createdAt,
                    senderId: n.senderId,
                    context: contextOf(n.data),
                })),
                total,
                unreadCount,
                truncated: offset + notifications.length < total,
            });
        }),
    },
    {
        name: 'mark_notifications_read',
        thirdPartyText: false,
        domain: 'notifications',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['marquer lu', 'lues', 'mark read', 'notifications', 'tout lire'],
        core: false,
        runtime: 'yes',
        description: 'Marquer mes notifications comme lues, selon un seul critère : des identifiants (ids), un salon (threadId), une conversation privée (peerId, identifiant du correspondant) ou toutes (all: true).',
        parameters: markReadParams,
        category: 'server',
        mutating: true,
        execute: run(markReadParams, async ({ userId }, a) => {
            if (a.all) return ok({ count: await markAllNotificationsAsRead(userId) });
            if (a.threadId) return ok({ count: await markNotificationsReadByContext(userId, 'threadId', a.threadId) });
            if (a.peerId) return ok({ count: await markNotificationsReadByContext(userId, 'dmUserId', a.peerId) });
            const owned = await markOwnNotificationsRead(userId, a.ids ?? []);
            // Comme la route : aucune de ces notifications n'est à soi (ou elles n'existent pas).
            return owned === 0 ? fail(404, 'Notification not found') : ok({ count: owned });
        }),
    },
    {
        name: 'dismiss_notification',
        thirdPartyText: false,
        domain: 'notifications',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['supprimer', 'effacer', 'notification', 'dismiss'],
        core: false,
        runtime: 'yes',
        description: 'Supprimer une de mes notifications (une seule par appel).',
        parameters: dismissParams,
        category: 'server',
        mutating: true,
        execute: run(dismissParams, async ({ userId }, a) =>
            (await deleteOwnNotification(userId, a.id)) ? ok({ deleted: true }) : fail(404, 'Notification not found')),
    },
    {
        name: 'set_mutes',
        thirdPartyText: false,
        domain: 'notifications',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['sourdine', 'muet', 'mute', 'silence', 'salon', 'espace', 'notifications'],
        core: false,
        runtime: 'yes',
        description: "Mettre en sourdine (muted: true, jusqu'à une date `until` ou jusqu'à réactivation) ou réactiver (muted: false) des salons ou des espaces de l'organisation, pour moi seul.",
        parameters: mutesParams,
        category: 'server',
        mutating: true,
        execute: run(mutesParams, async ({ orgId, userId }, a) => {
            const now = Date.now();
            // Dernière demande gagnante par cible, puis tout est contrôlé avant la moindre écriture.
            const byTarget = new Map<string, (typeof a.targets)[number]>();
            for (const t of a.targets) byTarget.set(`${t.kind}:${t.id}`, t);
            const changes: MuteChange[] = [];
            for (const t of byTarget.values()) {
                let until: Date | null = null;
                if (t.muted && t.until) {
                    until = new Date(t.until);
                    if (until.getTime() <= now || until.getTime() > now + MUTE_MAX_MS) return fail(400, "L'échéance doit être future et dans l'année.");
                }
                // Réactiver ne révèle rien et peut viser un salon disparu ; mettre en sourdine suppose de le voir.
                if (t.muted && !(await checkMuteTarget(orgId, userId, t.kind, t.id))) return fail(404, NOT_FOUND_TARGET);
                changes.push({ kind: t.kind, id: t.id, muted: t.muted, until });
            }
            const result = await applyMutes(userId, changes);
            if (!result.ok) return result;
            return ok({ muted: changes.filter(c => c.muted).length, unmuted: changes.filter(c => !c.muted).length });
        }),
    },
    {
        name: 'notify_me',
        thirdPartyText: false,
        domain: 'notifications',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['rappel', 'rappelle-moi', 'remind', 'notification', 'moi-même'],
        core: false,
        runtime: 'yes',
        description: "Me laisser un rappel : une notification (et un push sur mes appareils) pour moi seul, immédiate. Jamais pour quelqu'un d'autre. Limité à 20 par heure.",
        parameters: notifyMeParams,
        category: 'server',
        mutating: true,
        execute: run(notifyMeParams, async ({ userId }, a) => {
            const created = await createSelfReminder(userId, { title: a.title, body: a.body });
            if (!created.ok) return created;
            return ok({ id: created.data.id, createdAt: created.data.createdAt });
        }),
    },
    {
        name: 'set_my_status',
        thirdPartyText: false,
        domain: 'notifications',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['statut', 'status', 'absent', 'ne pas déranger', 'dnd', 'invisible', 'en ligne', 'away'],
        core: false,
        runtime: 'yes',
        description: 'Changer mon statut (online, away, dnd, invisible). Ne touche pas au message de statut.',
        parameters: statusParams,
        category: 'server',
        mutating: true,
        execute: run(statusParams, async ({ userId }, a) => setOwnStatus(io, userId, STATUS_MAP[a.status])),
    },
    {
        name: 'set_my_status_message',
        thirdPartyText: false,
        domain: 'notifications',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['message de statut', 'statut', 'status message', 'absent', 'vacances'],
        core: false,
        runtime: 'yes',
        description: `Poser un message de statut (${STATUS_MESSAGE_MAX_LENGTH} caractères au plus), visible de tous les membres de mes organisations, avec une échéance facultative \`until\` (30 jours au plus) ; ou l'effacer avec clear: true.`,
        parameters: statusMessageParams,
        category: 'server',
        mutating: true,
        execute: run(statusMessageParams, async ({ userId }, a) =>
            setOwnStatusMessage(userId, a.clear ? {} : { message: a.message, until: a.until ? new Date(a.until) : undefined })),
    },
];
