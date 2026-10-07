import { z } from 'zod';

/**
 * Validation des rapports d'activité.
 *
 * `filters` est stocké en Json : c'est ici, et nulle part ailleurs, que sa
 * forme est garantie — la base n'impose rien. Un filtre inconnu est rejeté
 * plutôt qu'ignoré, sinon une faute de frappe côté client produit
 * silencieusement un rapport qui ne filtre rien.
 */

const SECTION_TYPES = [
    'TASKS_ASSIGNED', 'TASKS_COMPLETED', 'TASKS_OVERDUE', 'TASKS_DUE_SOON', 'TASKS_STATUS_CHANGED',
    'EVENTS_UPCOMING', 'EVENTS_NEW_INVITES', 'EVENTS_PENDING_RSVP',
    'FILES_ADDED', 'MESSAGE_ACTIVITY', 'MENTIONS', 'MISSED_CALLS', 'TAG_ACTIVITY',
] as const;

const MINUTES_IN_DAY = 24 * 60;

const SectionFiltersSchema = z.object({
    assignee: z.enum(['me', 'anyone']).optional(),
    tagIds: z.array(z.string()).max(50).optional(),
    todoListIds: z.array(z.string()).max(50).optional(),
    spaceIds: z.array(z.string()).max(50).optional(),
    userIds: z.array(z.string()).max(100).optional(),
    threadIds: z.array(z.string()).max(50).optional(),
    withinDays: z.number().int().min(1).max(365).optional(),
    mimeTypes: z.array(z.string()).max(20).optional(),
}).strict();

export const SectionSchema = z.object({
    type: z.enum(SECTION_TYPES),
    position: z.number().int().min(0).max(100),
    enabled: z.boolean().default(true),
    customTitle: z.string().trim().max(80).nullable().optional(),
    displayMode: z.enum(['DETAILED', 'COMPACT', 'COUNT_ONLY']).default('DETAILED'),
    itemLimit: z.number().int().min(1).max(50).default(10),
    hideWhenEmpty: z.boolean().default(true),
    filters: SectionFiltersSchema.default({}),
});

// Exportée : réutilisée tel quel par l'outil IA 'create_email_report'
// (services/ai/toolRegistry.ts), qui doit accepter exactement les mêmes
// champs de planification que la création manuelle — pas une schéma
// parallèle qui dériverait en silence de celle-ci.
export const ScheduleShape = {
    rhythm: z.enum(['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY']).default('DAILY'),
    /** Minutes depuis minuit ; plusieurs valeurs = plusieurs envois par jour. */
    sendTimes: z.array(z.number().int().min(0).max(MINUTES_IN_DAY - 1)).min(1).max(6).default([510]),
    /** 1 = lundi ... 7 = dimanche. Vide = tous les jours. */
    activeWeekdays: z.array(z.number().int().min(1).max(7)).max(7).default([]),
    intervalHours: z.number().int().min(1).max(23).nullable().optional(),
    activeFromMinute: z.number().int().min(0).max(MINUTES_IN_DAY - 1).nullable().optional(),
    activeUntilMinute: z.number().int().min(0).max(MINUTES_IN_DAY - 1).nullable().optional(),
    /** Quantième, ou -1 pour « dernier jour du mois ». */
    dayOfMonth: z.number().int().min(-1).max(31).nullable().optional(),
    timezone: z.string().min(1).max(64).default('Europe/Paris'),
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
};

/** Un fuseau invalide ferait échouer chaque tick du poller, pas la requête. */
function isValidTimezone(tz: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/**
 * Contraintes croisées, partagées par la création et la mise à jour.
 *
 * Appliquées via superRefine plutôt qu'un helper générique : un wrapper
 * `<T extends ZodTypeAny>` effacerait l'inférence du type de sortie, et
 * `validated` retomberait sur un type inutilisable côté route.
 */
interface ScheduleLike {
    rhythm: 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY';
    timezone: string;
    activeWeekdays: number[];
    intervalHours?: number | null;
    activeFromMinute?: number | null;
    activeUntilMinute?: number | null;
    dayOfMonth?: number | null;
    startsAt?: Date | null;
    endsAt?: Date | null;
}

export function checkSchedule(v: ScheduleLike, ctx: z.RefinementCtx): void {
    if (!isValidTimezone(v.timezone)) {
        ctx.addIssue({ code: 'custom', message: 'Fuseau horaire inconnu', path: ['timezone'] });
    }
    if (v.activeFromMinute != null && v.activeUntilMinute != null && v.activeFromMinute >= v.activeUntilMinute) {
        ctx.addIssue({ code: 'custom', message: 'La fin de plage doit suivre son début', path: ['activeUntilMinute'] });
    }
    if (v.startsAt && v.endsAt && v.startsAt >= v.endsAt) {
        ctx.addIssue({ code: 'custom', message: 'La date de fin doit suivre la date de début', path: ['endsAt'] });
    }
    if (v.rhythm === 'HOURLY' && v.intervalHours == null) {
        ctx.addIssue({ code: 'custom', message: 'Un rythme horaire demande un intervalle', path: ['intervalHours'] });
    }
    if (v.rhythm === 'WEEKLY' && v.activeWeekdays.length === 0) {
        ctx.addIssue({ code: 'custom', message: 'Un rythme hebdomadaire demande au moins un jour', path: ['activeWeekdays'] });
    }
    if (v.rhythm === 'MONTHLY' && v.dayOfMonth == null) {
        ctx.addIssue({ code: 'custom', message: 'Un rythme mensuel demande un quantième', path: ['dayOfMonth'] });
    }
}

export const CreateReportSchema = z.object({
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean().default(true),
    organizationId: z.string().min(1),
    spaceId: z.string().min(1).nullable().optional(),
    ...ScheduleShape,
    windowMode: z.enum(['WATERMARK', 'FIXED']).default('WATERMARK'),
    windowCapDays: z.number().int().min(1).max(90).default(7),
    sendIfEmpty: z.boolean().default(false),
    minItems: z.number().int().min(0).max(100).default(1),
    introText: z.string().trim().max(1000).nullable().optional(),
    sections: z.array(SectionSchema).min(1).max(20),
}).superRefine(checkSchedule);

/** Mise à jour complète : le client renvoie l'objet entier, sections comprises. */
export const UpdateReportSchema = z.object({
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean(),
    spaceId: z.string().min(1).nullable().optional(),
    ...ScheduleShape,
    windowMode: z.enum(['WATERMARK', 'FIXED']),
    windowCapDays: z.number().int().min(1).max(90),
    sendIfEmpty: z.boolean(),
    minItems: z.number().int().min(0).max(100),
    introText: z.string().trim().max(1000).nullable().optional(),
    sections: z.array(SectionSchema).min(1).max(20),
}).superRefine(checkSchedule);

/** Bascule seule, pour l'interrupteur de la liste — pas besoin du reste. */
export const ToggleReportSchema = z.object({
    enabled: z.boolean(),
});

export type CreateReportInput = z.infer<typeof CreateReportSchema>;
export type UpdateReportInput = z.infer<typeof UpdateReportSchema>;
