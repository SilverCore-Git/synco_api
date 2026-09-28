/**
 * Génération et envoi d'un rapport d'activité.
 *
 * Point d'entrée unique partagé par le poller (envoi planifié), la route de
 * test et la route d'aperçu — pour qu'un aperçu montre exactement ce qui
 * partira, et non une approximation.
 */

import type { ActivityReportSectionType } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { sendEmail } from '../emailService.js';
import { computeWindowStart, type Rhythm } from './schedule.js';
import { renderReport, type RenderSection } from './render.js';
import { SECTION_LABEL, emptySection, type CollectContext, type SectionResult } from './types.js';
import {
    collectTasksAssigned,
    collectTasksCompleted,
    collectTasksOverdue,
    collectTasksDueSoon,
    collectTasksStatusChanged,
} from './collectors/tasks.js';

type Collector = (ctx: CollectContext) => Promise<SectionResult>;

/**
 * Les collecteurs non encore écrits rendent une section vide plutôt que de
 * faire échouer tout le rapport : une section ajoutée par l'utilisateur mais
 * pas encore implémentée se signale par « Rien à signaler », et le reste part.
 */
const COLLECTORS: Partial<Record<ActivityReportSectionType, Collector>> = {
    TASKS_ASSIGNED: collectTasksAssigned,
    TASKS_COMPLETED: collectTasksCompleted,
    TASKS_OVERDUE: collectTasksOverdue,
    TASKS_DUE_SOON: collectTasksDueSoon,
    TASKS_STATUS_CHANGED: collectTasksStatusChanged,
};

export function appDomain(): string {
    // Slash final retiré : les routes stockées commencent déjà par '/'.
    return (process.env.APP_URL || process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
}

const REPORT_INCLUDE = {
    sections: { orderBy: { position: 'asc' } },
    organization: { select: { name: true } },
    space: { select: { name: true } },
    user: { select: { email: true, notificationPreferences: true } },
} as const;

type ReportWithRelations = Awaited<ReturnType<typeof loadReport>>;

export async function loadReport(reportId: string) {
    return prisma.activityReport.findUnique({
        where: { id: reportId },
        include: REPORT_INCLUDE,
    });
}

function makeFormatters(timezone: string) {
    return {
        day: new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', timeZone: timezone }),
        time: new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: timezone }),
    };
}

/** Période couverte, exprimée dans le fuseau du rapport et non celui du serveur. */
function periodLabel(start: Date, end: Date, timezone: string): string {
    const fmt = makeFormatters(timezone);
    const sameDay = fmt.day.format(start) === fmt.day.format(end);

    return sameDay
        ? `${fmt.day.format(start)}, de ${fmt.time.format(start)} à ${fmt.time.format(end)}`
        : `du ${fmt.day.format(start)} ${fmt.time.format(start)} au ${fmt.day.format(end)} ${fmt.time.format(end)}`;
}

export interface GeneratedReport {
    subject: string;
    html: string;
    text: string;
    /** Somme des éléments toutes sections confondues, avant limite d'affichage. */
    totalItems: number;
    window: { start: Date; end: Date };
}

/**
 * Collecte et met en forme, sans envoyer. `now` est injectable pour que
 * l'aperçu et le test produisent un résultat reproductible.
 */
export async function generateReport(
    report: NonNullable<ReportWithRelations>,
    now: Date = new Date()
): Promise<GeneratedReport> {
    const start = computeWindowStart({
        windowMode: report.windowMode,
        windowCapDays: report.windowCapDays,
        lastSentAt: report.lastSentAt,
        rhythm: report.rhythm as Rhythm,
    }, now);

    const window = { start, end: now };
    const scope = { orgId: report.organizationId, spaceId: report.spaceId };

    const sections: RenderSection[] = [];

    for (const section of report.sections) {
        if (!section.enabled) continue;

        const collector = COLLECTORS[section.type];
        const ctx: CollectContext = {
            userId: report.userId,
            scope,
            window,
            displayMode: section.displayMode,
            itemLimit: section.itemLimit,
            filters: (section.filters as Record<string, unknown>) ?? {},
        };

        let result: SectionResult;
        try {
            result = collector ? await collector(ctx) : emptySection();
        } catch (error) {
            // Une section qui échoue ne doit pas emporter tout le rapport.
            console.error(`[activityReport] Section ${section.type} en échec pour ${report.id}:`, error);
            result = emptySection();
        }

        if (result.total === 0 && section.hideWhenEmpty) continue;

        sections.push({
            type: section.type,
            title: section.customTitle?.trim() || SECTION_LABEL[section.type],
            displayMode: section.displayMode,
            result,
        });
    }

    const scopeLabel = report.space?.name
        ? `${report.organization.name} › ${report.space.name}`
        : report.organization.name;

    const domain = appDomain();
    const ctaLink = report.spaceId
        ? `${domain}/${report.organizationId}/${report.spaceId}`
        : `${domain}/${report.organizationId}/home`;

    const rendered = renderReport({
        reportName: report.name,
        introText: report.introText,
        scopeLabel,
        periodLabel: periodLabel(start, now, report.timezone),
        sections,
        appDomain: domain,
        ctaLink,
    });

    return {
        ...rendered,
        totalItems: sections.reduce((sum, s) => sum + s.result.total, 0),
        window,
    };
}

export type SendOutcome = 'SENT' | 'SKIPPED_EMPTY' | 'SKIPPED_BELOW_THRESHOLD' | 'SKIPPED_NO_EMAIL' | 'FAILED';

/**
 * Génère puis envoie, en appliquant la politique d'envoi à vide.
 *
 * `force` court-circuite cette politique : un envoi de test doit partir même
 * quand il n'y a rien à dire, sinon l'utilisateur croit que ça ne marche pas.
 */
export async function generateAndSend(
    reportId: string,
    opts: { force?: boolean; now?: Date } = {}
): Promise<{ outcome: SendOutcome; totalItems: number }> {
    const report = await loadReport(reportId);
    if (!report) return { outcome: 'FAILED', totalItems: 0 };
    if (!report.user.email) return { outcome: 'SKIPPED_NO_EMAIL', totalItems: 0 };

    const now = opts.now ?? new Date();
    const generated = await generateReport(report, now);

    if (!opts.force) {
        if (generated.totalItems === 0 && !report.sendIfEmpty) {
            return { outcome: 'SKIPPED_EMPTY', totalItems: 0 };
        }
        if (generated.totalItems < report.minItems && !report.sendIfEmpty) {
            return { outcome: 'SKIPPED_BELOW_THRESHOLD', totalItems: generated.totalItems };
        }
    }

    const ok = await sendEmail({
        to: report.user.email,
        subject: generated.subject,
        html: generated.html,
        text: generated.text,
    });

    return { outcome: ok ? 'SENT' : 'FAILED', totalItems: generated.totalItems };
}
