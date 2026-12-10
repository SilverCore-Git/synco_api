import type { Db } from '@/services/aiRuntime/conversationDeps.js';

/**
 * Journal des actions de l'équipe sur les données (R3, C2 §6) : `PrivacyAdminLog`.
 *
 * Jamais d'e-mail, d'IP ni de user-agent : `subjectRef` est le numéro de la demande (« R-12 »). Le
 * motif est un texte court saisi par l'équipe, jamais un contenu de la personne. Il n'existe aucune
 * route d'écriture ni de suppression : seule la durée du catalogue (`privacy.adminLog`) l'efface.
 */

export type PrivacyAdminAction =
    | 'purge.preview'
    | 'purge.execute'
    | 'retention.set'
    | 'retention.reset'
    | 'referent.grant'
    | 'referent.revoke'
    | 'request.create'
    | 'request.update'
    | 'subject.open'
    | 'subject.view'
    | 'export.start'
    | 'erase.execute'
    | 'erase.blocked'
    | 'retention.preview'
    | 'study.start'
    | 'study.cancel'
    | 'study.finish';

/** Ouvertures et lectures d'une fiche personne : conservées plus longtemps (3 ans, catalogue). */
export const SUBJECT_FILE_ACTIONS: readonly PrivacyAdminAction[] = ['subject.open', 'subject.view'];

export interface AdminLogEntry {
    /** Identifiant imposé : sert de verrou à usage unique (un jeton d'aperçu consommé). */
    id?: string;
    actorId: string;
    action: PrivacyAdminAction;
    dataTypeId?: string;
    orgId?: string;
    requestId?: string;
    subjectRef?: string;
    reason?: string;
    count?: number;
}

export async function logAdminAction(db: Pick<Db, 'privacyAdminLog'>, entry: AdminLogEntry, now: Date): Promise<void> {
    await db.privacyAdminLog.create({
        data: {
            ...(entry.id ? { id: entry.id } : {}),
            actorId: entry.actorId,
            action: entry.action,
            dataTypeId: entry.dataTypeId ?? null,
            orgId: entry.orgId ?? null,
            requestId: entry.requestId ?? null,
            subjectRef: entry.subjectRef ?? null,
            reason: entry.reason ?? null,
            count: entry.count ?? null,
            createdAt: now,
        },
    });
}

export interface AdminLogRow {
    id: string;
    at: string;
    actorId: string;
    action: string;
    dataTypeId: string | null;
    orgId: string | null;
    subjectRef: string | null;
    reason: string | null;
    count: number | null;
}

export const ADMIN_LOG_PAGE = 50;

/** Page du journal, la plus récente d'abord (lecture seule). */
export async function listAdminLog(
    db: Pick<Db, 'privacyAdminLog'>,
    cursor: string | undefined,
    limit = ADMIN_LOG_PAGE,
): Promise<{ items: AdminLogRow[]; nextCursor: string | null }> {
    const take = Math.min(Math.max(1, limit), 100);
    const rows = await db.privacyAdminLog.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: take + 1,
        ...(cursor ? { cursor: { id: cursor } } : {}),
    });
    const page = rows.slice(0, take);
    return {
        items: page.map((row) => ({
            id: row.id,
            at: row.createdAt.toISOString(),
            actorId: row.actorId,
            action: row.action,
            dataTypeId: row.dataTypeId,
            orgId: row.orgId,
            subjectRef: row.subjectRef,
            reason: row.reason,
            count: row.count,
        })),
        nextCursor: rows.length > take ? rows[take]!.id : null,
    };
}
