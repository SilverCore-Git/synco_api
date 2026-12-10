import { z } from 'zod';
import {
    createActivityReportFromToolArgs, listActivityReportsForAgent, getActivityReportForAgent,
    previewActivityReportForAgent, updateActivityReportFromToolArgs, setActivityReportEnabled,
    ownedReport, sendTestActivityReport, deleteActivityReport,
} from '../../activityReportService.js';
import {
    listWebhooksForAgent, getWebhookForAgent, createWebhookForAgent, updateWebhookForAgent,
    deleteWebhookForAgent, testWebhookForAgent, WEBHOOK_PERMISSION_VALUES,
} from '../../webhookService.js';
import { fail, ok, type ServiceResult } from '../serviceResult.js';
import type { ToolExecutionContext } from '../toolSpec.js';
import { SectionSchema, ScheduleShape, checkSchedule } from '../../../schemas/activityReports.js';
import type { ToolSpec } from '../toolSpec.js';

// `startsAt`/`endsAt` sont des Date : z.toJSONSchema (manifeste exposé aux
// providers, aiTurnRunner.ts/aiChat.ts) ne sait pas les représenter et lève
// une exception dès le chargement du module (toolManifest y est calculé au
// niveau module, pas dans un handler). L'IA n'a de toute façon pas besoin de
// différer le départ d'un rapport ou de lui fixer une fin — exclues ici,
// plutôt que de rendre le manifeste permissif pour tous les outils via
// `unrepresentable: 'any'`, ce qui masquerait silencieusement le même
// problème sur un futur champ Date ajouté à un autre outil.
const { startsAt: _scheduleStartsAt, endsAt: _scheduleEndsAt, ...ScheduleShapeForTool } = ScheduleShape;

const id = z.string().min(1).max(100);
const reportIdParams = z.object({ reportId: id });
const webhookIdParams = z.object({ webhookId: id });
const webhookPermissions = z.array(z.enum(WEBHOOK_PERMISSION_VALUES)).max(WEBHOOK_PERMISSION_VALUES.length);

/** Arguments validés par le schéma de l'outil avant tout accès aux données (le runtime n'applique pas le schéma). */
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

const createWebhookParams = z.object({
    spaceId: id,
    name: z.string().min(1).max(256),
    description: z.string().max(1024).optional(),
    targetChannelId: id,
    permissions: webhookPermissions.optional(),
    e2eeEnabled: z.boolean().optional(),
    requireSignature: z.boolean().optional(),
});
const updateWebhookParams = z.object({
    webhookId: id,
    name: z.string().min(1).max(256).optional(),
    description: z.string().max(1024).optional(),
    targetChannelId: id.optional(),
    permissions: webhookPermissions.optional(),
    isActive: z.boolean().optional(),
    e2eeEnabled: z.boolean().optional(),
    requireSignature: z.boolean().optional(),
});
const setEnabledParams = z.object({ reportId: id, enabled: z.boolean() });

const WEBHOOK_NOTE = "Webhook ENTRANT : un service externe y poste des messages dans un salon, avec une URL signée. "
    + "L'URL, le jeton et le secret ne sont jamais communiqués par cet outil (l'utilisateur les copie dans l'écran des webhooks). ";

export const reportsTools: ToolSpec[] = [
    {
        name: 'list_email_reports',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['rapport', 'e-mail', 'lister', 'résumé'],
        core: false,
        runtime: 'yes',
        description: "Lister les rapports e-mail déjà configurés par l'utilisateur (nom, portée, rythme, prochain envoi), "
            + "pour savoir ce qui existe déjà avant d'en créer un nouveau, vérifier la limite de 5, ou répondre à une question sur ses rapports.",
        parameters: z.object({}),
        category: 'server',
        mutating: false,
        execute: async ({ userId, orgId }) => listActivityReportsForAgent(userId, orgId),
    },
    {
        name: 'create_email_report',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['rapport', 'e-mail', 'créer', 'envoi', 'récurrent'],
        core: false,
        runtime: 'yes',
        description: "Créer un rapport e-mail récurrent (fonctionnalité « Rapports » des paramètres du compte) : un résumé envoyé "
            + "automatiquement par e-mail selon un rythme choisi, sur toute l'organisation ou un seul espace. "
            + "N'invente JAMAIS un choix structurant : utilise l'outil 'ask_question' pour clarifier avec l'utilisateur, avant d'appeler cet "
            + "outil, tout point qu'il n'a pas donné explicitement — en particulier le rythme d'envoi (horaire/quotidien/hebdomadaire/mensuel "
            + "et son horaire), la portée (toute l'organisation ou un espace précis — utilise 'list_spaces' pour obtenir son identifiant), et "
            + "au moins une section de contenu parmi : TASKS_ASSIGNED, TASKS_COMPLETED, TASKS_OVERDUE, TASKS_DUE_SOON, TASKS_STATUS_CHANGED "
            + "(tâches), EVENTS_UPCOMING, EVENTS_NEW_INVITES, EVENTS_PENDING_RSVP (agenda), FILES_ADDED, MESSAGE_ACTIVITY, MENTIONS, "
            + "MISSED_CALLS, TAG_ACTIVITY. Maximum 5 rapports par utilisateur (vérifiable avec 'list_email_reports').",
        parameters: z.object({
            name: z.string().trim().min(1).max(80).describe("Nom court et descriptif du rapport, ex: 'Point du matin'."),
            spaceId: z.string().min(1).nullable().optional().describe(
                "Identifiant de l'espace (obtenu via 'list_spaces') si le rapport doit se limiter à un seul espace. "
                + "Omettre, ou null, pour qu'il couvre toute l'organisation."
            ),
            ...ScheduleShapeForTool,
            windowMode: z.enum(['WATERMARK', 'FIXED']).default('WATERMARK').describe(
                "'WATERMARK' (par défaut, recommandé pour la plupart des cas) : chaque envoi reprend exactement où le précédent s'est "
                + "arrêté, sans trou ni doublon. 'FIXED' : fenêtre glissante de 'windowCapDays' jours à chaque envoi, même après une pause."
            ),
            windowCapDays: z.number().int().min(1).max(90).default(7).describe(
                "Nombre maximal de jours couverts par un envoi, y compris en rattrapage après une pause."
            ),
            sendIfEmpty: z.boolean().default(false).describe("Envoyer même quand aucune section n'a de contenu nouveau."),
            minItems: z.number().int().min(0).max(100).default(1).describe(
                "Nombre minimal d'éléments cumulés sur toutes les sections pour que le rapport soit envoyé (ignoré si sendIfEmpty)."
            ),
            introText: z.string().trim().max(1000).nullable().optional().describe(
                "Texte d'introduction libre affiché en haut de l'e-mail, s'il y en a un."
            ),
            sections: z.array(SectionSchema).min(1).max(20).describe(
                "Au moins une section de contenu — voir la description de l'outil pour les types disponibles et leur domaine."
            ),
        }).superRefine(checkSchedule),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) => createActivityReportFromToolArgs(userId, orgId, args),
    },
    {
        name: 'get_email_report',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['rapport', 'e-mail', 'lire', 'détail', 'sections', 'report'],
        core: false,
        runtime: 'yes',
        description: "Lire la configuration complète d'un de mes rapports e-mail de l'organisation courante (rythme, horaires, sections, filtres). "
            + "Les e-mails partent toujours à l'adresse du compte de l'auteur : aucun destinataire n'est configurable.",
        parameters: reportIdParams,
        category: 'server',
        mutating: false,
        execute: run(reportIdParams, ({ orgId, userId }, a) => getActivityReportForAgent(userId, orgId, a.reportId)),
    },
    {
        name: 'preview_email_report',
        thirdPartyText: true,
        untrusted: 'report',
        domain: 'reports',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['rapport', 'aperçu', 'prévisualiser', 'preview', 'e-mail'],
        core: false,
        runtime: 'yes',
        description: "Aperçu, en texte, du prochain envoi d'un de mes rapports (rien n'est envoyé). Le contenu reprend des titres écrits par d'autres membres.",
        parameters: reportIdParams,
        category: 'server',
        mutating: false,
        execute: run(reportIdParams, ({ orgId, userId }, a) => previewActivityReportForAgent(userId, orgId, a.reportId)),
    },
    {
        name: 'update_email_report',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['rapport', 'e-mail', 'modifier', 'horaire', 'sections', 'update'],
        core: false,
        runtime: 'yes',
        description: "Modifier un de mes rapports e-mail (nom, portée, rythme, horaires, sections). Seuls les champs donnés changent ; "
            + "si 'sections' est donné, il remplace TOUTES les sections. Les e-mails partent toujours à l'adresse du compte, jamais à un autre destinataire.",
        parameters: z.object({
            reportId: id,
            name: z.string().trim().min(1).max(80),
            spaceId: z.string().min(1).nullable(),
            ...ScheduleShapeForTool,
            windowMode: z.enum(['WATERMARK', 'FIXED']),
            windowCapDays: z.number().int().min(1).max(90),
            sendIfEmpty: z.boolean(),
            minItems: z.number().int().min(0).max(100),
            introText: z.string().trim().max(1000).nullable(),
            enabled: z.boolean(),
            sections: z.array(SectionSchema).min(1).max(20),
        }).partial().required({ reportId: true }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) => updateActivityReportFromToolArgs(userId, orgId, args),
    },
    {
        name: 'set_email_report_enabled',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['rapport', 'suspendre', 'reprendre', 'activer', 'désactiver', 'pause'],
        core: false,
        runtime: 'yes',
        description: "Suspendre ou reprendre l'envoi d'un de mes rapports e-mail.",
        parameters: setEnabledParams,
        category: 'server',
        mutating: true,
        execute: run(setEnabledParams, async ({ orgId, userId }, a) => {
            const existing = await ownedReport(a.reportId, userId, orgId);
            if (!existing) return fail(404, 'Rapport introuvable.');
            const report = await setActivityReportEnabled(existing, a.enabled);
            return ok({ id: report.id, enabled: report.enabled, nextRunAt: report.nextRunAt });
        }),
    },
    {
        name: 'delete_email_report',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['rapport', 'supprimer', 'effacer', 'delete'],
        core: false,
        runtime: 'yes',
        description: "Supprimer un de mes rapports e-mail.",
        parameters: reportIdParams,
        category: 'server',
        mutating: true,
        execute: run(reportIdParams, async ({ orgId, userId }, a) => {
            const result = await deleteActivityReport(userId, orgId, a.reportId);
            return result.ok ? ok({ deleted: true }) : result;
        }),
    },
    {
        name: 'send_test_email_report',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['rapport', 'test', 'envoyer', 'e-mail', 'essai'],
        core: false,
        runtime: 'yes',
        description: "M'envoyer maintenant un de mes rapports par e-mail, pour essai. L'e-mail part à l'adresse du compte, pas à un autre destinataire.",
        parameters: reportIdParams,
        category: 'server',
        mutating: true,
        execute: run(reportIdParams, ({ orgId, userId }, a) => sendTestActivityReport(userId, orgId, a.reportId, { rateLimited: true })),
    },
    {
        name: 'list_webhooks',
        thirdPartyText: true,
        untrusted: 'webhook',
        domain: 'reports',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['webhook', 'intégration', 'lister', 'salon', 'hook'],
        core: false,
        runtime: 'yes',
        description: WEBHOOK_NOTE + "Lister les webhooks d'un espace, ou de toute l'organisation si 'spaceId' est omis (réservé aux porteurs de ORG_WEBHOOKS).",
        parameters: z.object({ spaceId: id.optional() }),
        category: 'server',
        mutating: false,
        execute: run(z.object({ spaceId: id.optional() }), ({ orgId, userId }, a) => listWebhooksForAgent(userId, orgId, a.spaceId)),
    },
    {
        name: 'get_webhook',
        thirdPartyText: true,
        untrusted: 'webhook',
        domain: 'reports',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['webhook', 'statistiques', 'lire', 'détail', 'hook'],
        core: false,
        runtime: 'yes',
        description: WEBHOOK_NOTE + "Lire un webhook et ses statistiques d'appels.",
        parameters: webhookIdParams,
        category: 'server',
        mutating: false,
        execute: run(webhookIdParams, ({ orgId, userId }, a) => getWebhookForAgent(userId, orgId, a.webhookId)),
    },
    {
        name: 'create_webhook',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['webhook', 'créer', 'intégration', 'hook', 'salon'],
        core: false,
        runtime: 'yes',
        description: WEBHOOK_NOTE + "Créer un webhook entrant dans un espace, avec le salon de destination (obligatoire : le webhook ne publiera que dans ce salon, auquel son créateur doit avoir accès) et les droits du webhook "
            + "(send_messages, send_embeds, send_attachments). La signature HMAC est exigée par défaut ; ne la désactive jamais sans demande explicite. "
            + "Réservé aux porteurs de ORG_WEBHOOKS ; cet outil n'accorde aucun droit.",
        parameters: createWebhookParams,
        category: 'server',
        mutating: true,
        execute: run(createWebhookParams, ({ orgId, userId }, a) => createWebhookForAgent(userId, orgId, a)),
    },
    {
        name: 'update_webhook',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['webhook', 'modifier', 'salon', 'signature', 'désactiver', 'hook'],
        core: false,
        runtime: 'yes',
        description: WEBHOOK_NOTE + "Modifier un de mes webhooks (nom, salon, droits du webhook, activation, signature, chiffrement). Seuls les champs donnés changent.",
        parameters: updateWebhookParams,
        category: 'server',
        mutating: true,
        execute: run(updateWebhookParams, ({ orgId, userId }, a) => updateWebhookForAgent(userId, orgId, a)),
    },
    {
        name: 'delete_webhook',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['webhook', 'supprimer', 'delete', 'hook'],
        core: false,
        runtime: 'yes',
        description: "Supprimer un de mes webhooks (l'URL d'entrée cesse de fonctionner).",
        parameters: webhookIdParams,
        category: 'server',
        mutating: true,
        execute: run(webhookIdParams, ({ orgId, userId }, a) => deleteWebhookForAgent(userId, orgId, a.webhookId)),
    },
    {
        name: 'test_webhook',
        thirdPartyText: false,
        domain: 'reports',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['webhook', 'tester', 'test', 'message', 'hook'],
        core: false,
        runtime: 'yes',
        description: "Poster un message de test fixe (« Message de test envoyé depuis Synco AI. ») dans le salon du webhook : un vrai message, vu par les membres du salon.",
        parameters: webhookIdParams,
        category: 'server',
        mutating: true,
        execute: run(webhookIdParams, ({ orgId, userId }, a) => testWebhookForAgent(userId, orgId, a.webhookId)),
    },
];
