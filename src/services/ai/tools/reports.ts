import { z } from 'zod';
import { createActivityReportFromToolArgs, listActivityReportsForAgent } from '../../activityReportService.js';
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
        execute: async ({ userId }) => listActivityReportsForAgent(userId),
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
];
