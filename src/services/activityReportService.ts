import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { isSpaceMember } from '@/utils/access.js';
import { computeNextRunAt, type ReportSchedule } from './activityReport/schedule.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import { CreateReportSchema, UpdateReportSchema, type CreateReportInput, type UpdateReportInput } from '../schemas/activityReports.js';
import { takeTestSlot } from './outboundTestLimit.js';
import { generateReport, generateAndSend, loadReport } from './activityReport/generate.js';

/**
 * Logique partagée entre POST /api/activity-reports (routes/activityReports.ts)
 * et l'outil IA 'create_email_report' (services/ai/toolRegistry.ts) : les deux
 * doivent appliquer exactement les mêmes règles (quota, portée, planification).
 */

/** Un utilisateur ne peut pas transformer son compte en générateur d'e-mails. */
export const MAX_REPORTS_PER_USER = 5;

export const reportInclude = {
    sections: { orderBy: { position: 'asc' } },
    organization: { select: { id: true, name: true } },
    space: { select: { id: true, name: true } },
} as const;

export function scheduleOf(input: {
    rhythm: string;
    sendTimes: number[];
    activeWeekdays: number[];
    intervalHours?: number | null;
    activeFromMinute?: number | null;
    activeUntilMinute?: number | null;
    dayOfMonth?: number | null;
    timezone: string;
    startsAt?: Date | null;
    endsAt?: Date | null;
}): ReportSchedule {
    return {
        rhythm: input.rhythm as ReportSchedule['rhythm'],
        sendTimes: input.sendTimes,
        activeWeekdays: input.activeWeekdays,
        intervalHours: input.intervalHours ?? null,
        activeFromMinute: input.activeFromMinute ?? null,
        activeUntilMinute: input.activeUntilMinute ?? null,
        dayOfMonth: input.dayOfMonth ?? null,
        timezone: input.timezone,
        startsAt: input.startsAt ?? null,
        endsAt: input.endsAt ?? null,
    };
}

/**
 * La portée demandée doit être accessible à l'appelant au moment où il la
 * choisit. Ça ne dispense pas du contrôle par élément à la génération : une
 * permission peut être retirée entre-temps.
 */
export async function canUseScope(userId: string, orgId: string, spaceId?: string | null): Promise<boolean> {
    const permission = await getPermission(userId, {
        orgId,
        ...(spaceId ? { spaceId } : {}),
    });
    // Membre de l'espace, pas seulement de l'org (audit QA8).
    return permission !== null && (!spaceId || await isSpaceMember(userId, spaceId, permission));
}

/**
 * Crée un rapport pour `userId`. `orgId` est la portée réelle, imposée par
 * l'appelant (paramètre d'URL pour la route, org active de la session IA
 * pour l'outil) — jamais une valeur `organizationId` fournie par le client
 * ou par le modèle, qui pourrait viser une autre organisation.
 *
 * `input` est supposé déjà validé par CreateReportSchema (c'est le cas pour
 * les deux appelants : la route le fait avant d'appeler cette fonction,
 * createActivityReportFromToolArgs le fait elle-même juste avant).
 */
export async function createActivityReport(
    userId: string,
    orgId: string,
    input: CreateReportInput
): Promise<ServiceResult<any>> {
    const existingCount = await prisma.activityReport.count({ where: { userId } });
    if (existingCount >= MAX_REPORTS_PER_USER) {
        return fail(409, `Vous ne pouvez pas dépasser ${MAX_REPORTS_PER_USER} rapports.`);
    }

    if (!(await canUseScope(userId, orgId, input.spaceId))) {
        return fail(403, "Vous n'avez pas accès à cette portée.");
    }

    const { sections, ...reportData } = input;

    const report = await prisma.activityReport.create({
        data: {
            ...reportData,
            organizationId: orgId,
            userId,
            nextRunAt: computeNextRunAt(scheduleOf(input), new Date()),
            sections: {
                create: sections.map(s => ({
                    type: s.type,
                    position: s.position,
                    enabled: s.enabled,
                    customTitle: s.customTitle ?? null,
                    displayMode: s.displayMode,
                    itemLimit: s.itemLimit,
                    hideWhenEmpty: s.hideWhenEmpty,
                    filters: s.filters,
                })),
            },
        },
        include: reportInclude,
    });

    return ok(report);
}

/**
 * Point d'entrée de l'outil IA 'create_email_report' : contrairement à la
 * route, les arguments viennent tels quels d'un tool-call JSON du modèle
 * (aiTurnRunner.ts appelle `execute` sans jamais les faire passer par le
 * zod schema déclaré dans le ToolSpec, qui ne sert qu'à décrire la forme
 * attendue aux providers). On les valide donc ici avant d'écrire quoi que
 * ce soit, pour qu'un argument manquant ou mal formé produise une erreur
 * lisible par le modèle plutôt qu'une exception Prisma non rattrapée.
 */
export async function createActivityReportFromToolArgs(
    userId: string,
    orgId: string,
    rawArgs: unknown
): Promise<ServiceResult<any>> {
    const parsed = CreateReportSchema.safeParse({
        ...(typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}),
        // La portée vient de la session IA, jamais d'un champ que le modèle
        // pourrait renseigner : même raison que pour `orgId` ci-dessus.
        organizationId: orgId,
    });

    if (!parsed.success) {
        const details = parsed.error.issues
            .map(i => `${i.path.join('.') || '(racine)'} : ${i.message}`)
            .join(' | ');
        return fail(400, `Paramètres invalides — ${details}`);
    }

    return createActivityReport(userId, orgId, parsed.data);
}

/** Résumé léger pour l'outil IA 'list_email_reports' : pas besoin des sections complètes. */
export async function listActivityReportsForAgent(userId: string, orgId?: string): Promise<ServiceResult<any>> {
    const reports = await prisma.activityReport.findMany({
        // Hors d'une conversation d'org (orgId absent) : tous les rapports de l'utilisateur, comme avant.
        where: { userId, ...(orgId ? { organizationId: orgId } : {}) },
        take: MAX_REPORTS_PER_USER,
        select: {
            id: true,
            name: true,
            enabled: true,
            rhythm: true,
            nextRunAt: true,
            lastSentAt: true,
            space: { select: { id: true, name: true } },
            _count: { select: { sections: true } },
        },
        orderBy: { createdAt: 'asc' },
    });
    return ok(reports);
}

/** Charge un rapport en vérifiant qu'il appartient à `userId` (et à l'org `orgId` quand l'appelant la connaît). */
export async function ownedReport(reportId: string, userId: string, orgId?: string) {
    return prisma.activityReport.findFirst({
        where: { id: reportId, userId, ...(orgId ? { organizationId: orgId } : {}) },
        include: reportInclude,
    });
}

type OwnedReport = NonNullable<Awaited<ReturnType<typeof ownedReport>>>;

const NOT_FOUND = () => fail(404, 'Rapport introuvable.');

const sectionData = (s: UpdateReportInput['sections'][number]) => ({
    type: s.type,
    position: s.position,
    enabled: s.enabled,
    customTitle: s.customTitle ?? null,
    displayMode: s.displayMode,
    itemLimit: s.itemLimit,
    hideWhenEmpty: s.hideWhenEmpty,
    filters: s.filters,
});

/**
 * Mise à jour complète d'un rapport déjà chargé par `ownedReport` (PUT /activity-reports/:id et outil
 * 'update_email_report'). Les sections sont remplacées en bloc : le client renvoie l'ordre complet.
 */
export async function updateActivityReport(existing: OwnedReport, validated: UpdateReportInput): Promise<ServiceResult<OwnedReport>> {
    if (validated.spaceId !== undefined
        && !(await canUseScope(existing.userId, existing.organizationId, validated.spaceId))) {
        return fail(403, "Vous n'avez pas accès à cette portée.");
    }

    const { sections, ...reportData } = validated;

    const report = await prisma.$transaction(async tx => {
        await tx.activityReportSection.deleteMany({ where: { reportId: existing.id } });
        return tx.activityReport.update({
            where: { id: existing.id },
            data: {
                ...reportData,
                nextRunAt: validated.enabled
                    ? computeNextRunAt(scheduleOf(validated), new Date())
                    : null,
                sections: { create: sections.map(sectionData) },
            },
            include: reportInclude,
        });
    });
    return ok(report);
}

/** Interrupteur (PATCH /:id/enabled et 'set_email_report_enabled'). */
export async function setActivityReportEnabled(existing: OwnedReport, enabled: boolean) {
    const report = await prisma.activityReport.update({
        where: { id: existing.id },
        data: {
            enabled,
            // Réactiver repart de maintenant : on ne rattrape pas les envois de la période de suspension.
            nextRunAt: enabled ? computeNextRunAt(scheduleOf(existing), new Date()) : null,
            ...(enabled ? { lastSentAt: new Date() } : {}),
        },
        include: reportInclude,
    });
    return report;
}

/** Forme lisible d'un rapport pour le modèle : pas de relations brutes, pas de champs internes du poller. */
function reportView(r: OwnedReport) {
    return {
        id: r.id,
        name: r.name,
        enabled: r.enabled,
        organizationId: r.organizationId,
        space: r.space ? { id: r.space.id, name: r.space.name } : null,
        rhythm: r.rhythm,
        sendTimes: r.sendTimes,
        activeWeekdays: r.activeWeekdays,
        intervalHours: r.intervalHours,
        activeFromMinute: r.activeFromMinute,
        activeUntilMinute: r.activeUntilMinute,
        dayOfMonth: r.dayOfMonth,
        timezone: r.timezone,
        windowMode: r.windowMode,
        windowCapDays: r.windowCapDays,
        sendIfEmpty: r.sendIfEmpty,
        minItems: r.minItems,
        introText: r.introText,
        nextRunAt: r.nextRunAt,
        lastSentAt: r.lastSentAt,
        // Les e-mails partent toujours à l'adresse du compte de l'auteur : aucun destinataire n'est configurable.
        recipient: 'adresse e-mail du compte',
        sections: r.sections.map(s => ({
            type: s.type,
            position: s.position,
            enabled: s.enabled,
            customTitle: s.customTitle,
            displayMode: s.displayMode,
            itemLimit: s.itemLimit,
            hideWhenEmpty: s.hideWhenEmpty,
            filters: s.filters,
        })),
    };
}

export async function getActivityReportForAgent(userId: string, orgId: string, reportId: string): Promise<ServiceResult<ReturnType<typeof reportView>>> {
    const report = await ownedReport(reportId, userId, orgId);
    return report ? ok(reportView(report)) : NOT_FOUND();
}

/** Plafond du texte d'aperçu rendu au modèle : un rapport de 20 sections de 50 éléments est bien plus long. */
export const PREVIEW_TEXT_CAP = 6000;

export async function previewActivityReportForAgent(userId: string, orgId: string, reportId: string) {
    const owned = await ownedReport(reportId, userId, orgId);
    if (!owned) return NOT_FOUND();
    const report = await loadReport(owned.id);
    if (!report) return NOT_FOUND();
    const generated = await generateReport(report);
    return ok({
        subject: generated.subject,
        // Texte seul : le HTML de l'e-mail ne sert ni au modèle ni à l'affichage de la carte.
        text: generated.text.slice(0, PREVIEW_TEXT_CAP),
        truncated: generated.text.length > PREVIEW_TEXT_CAP,
        totalItems: generated.totalItems,
        window: generated.window,
    });
}

/** Envoi de test (POST /:id/test et 'send_test_email_report') : toujours à l'adresse du compte de l'auteur. */
export async function sendTestActivityReport(userId: string, orgId: string | undefined, reportId: string, opts: { rateLimited?: boolean } = {}): Promise<ServiceResult<{ outcome: string; totalItems: number }>> {
    const owned = await ownedReport(reportId, userId, orgId);
    if (!owned) return NOT_FOUND();
    // Limite de débit pour l'agent (pas pour la route) : posée après le contrôle de propriété.
    if (opts.rateLimited && !takeTestSlot(userId)) return fail(429, 'Trop de tests envoyés : réessayez dans une minute.');
    // `force` : un test doit partir même quand il n'y a rien à dire.
    const { outcome, totalItems } = await generateAndSend(owned.id, { force: true });
    if (outcome === 'SKIPPED_NO_EMAIL') return fail(409, 'Aucune adresse e-mail sur votre compte.');
    if (outcome === 'FAILED') return fail(502, "L'envoi a échoué.");
    return ok({ outcome, totalItems });
}

export async function deleteActivityReport(userId: string, orgId: string | undefined, reportId: string): Promise<ServiceResult<null>> {
    const existing = await ownedReport(reportId, userId, orgId);
    if (!existing) return NOT_FOUND();
    await prisma.activityReport.delete({ where: { id: existing.id } });
    return ok(null);
}

/** Modification partielle venue d'un tool-call : complète avec l'existant, puis valide comme la route PUT. */
export async function updateActivityReportFromToolArgs(userId: string, orgId: string, rawArgs: unknown): Promise<ServiceResult<ReturnType<typeof reportView>>> {
    const args: Record<string, unknown> = typeof rawArgs === 'object' && rawArgs !== null ? { ...(rawArgs as Record<string, unknown>) } : {};
    const reportId = args.reportId;
    if (typeof reportId !== 'string' || reportId === '') return fail(400, 'Paramètres invalides — reportId : requis');
    delete args.reportId;
    // Jamais modifiables par le modèle : la portée d'org est celle de la conversation.
    delete args.organizationId;
    delete args.startsAt;
    delete args.endsAt;

    const existing = await ownedReport(reportId, userId, orgId);
    if (!existing) return NOT_FOUND();

    const current = {
        name: existing.name,
        enabled: existing.enabled,
        rhythm: existing.rhythm,
        sendTimes: existing.sendTimes,
        activeWeekdays: existing.activeWeekdays,
        intervalHours: existing.intervalHours,
        activeFromMinute: existing.activeFromMinute,
        activeUntilMinute: existing.activeUntilMinute,
        dayOfMonth: existing.dayOfMonth,
        timezone: existing.timezone,
        startsAt: existing.startsAt,
        endsAt: existing.endsAt,
        windowMode: existing.windowMode,
        windowCapDays: existing.windowCapDays,
        sendIfEmpty: existing.sendIfEmpty,
        minItems: existing.minItems,
        introText: existing.introText,
        sections: existing.sections.map(s => ({
            type: s.type, position: s.position, enabled: s.enabled, customTitle: s.customTitle,
            displayMode: s.displayMode, itemLimit: s.itemLimit, hideWhenEmpty: s.hideWhenEmpty, filters: s.filters,
        })),
    };

    const parsed = UpdateReportSchema.safeParse({ ...current, ...args });
    if (!parsed.success) {
        const details = parsed.error.issues
            .map(i => `${i.path.join('.') || '(racine)'} : ${i.message}`)
            .join(' | ');
        return fail(400, `Paramètres invalides — ${details}`);
    }
    const result = await updateActivityReport(existing, parsed.data);
    return result.ok ? ok(reportView(result.data)) : result;
}
