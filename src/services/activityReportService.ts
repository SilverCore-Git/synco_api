import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { isSpaceMember } from '@/utils/access.js';
import { computeNextRunAt, type ReportSchedule } from './activityReport/schedule.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import { CreateReportSchema, type CreateReportInput } from '../schemas/activityReports.js';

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
export async function listActivityReportsForAgent(userId: string): Promise<ServiceResult<any>> {
    const reports = await prisma.activityReport.findMany({
        where: { userId },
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
