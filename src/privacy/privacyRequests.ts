import { createHash } from 'node:crypto';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { SUPER_ADMIN_ID } from '@/config/admin.config.js';
import { SUBJECT_FILE_ACTIONS, logAdminAction } from './adminLog.js';
import { OPEN_STATUSES } from './overview.js';
import {
    REQUEST_TYPE_LABEL,
    buildIdentityConfirmEmail,
    buildRequestClosedEmail,
    buildRequestExtendedEmail,
    buildRequestReceivedEmail,
    buildSubjectFileOpenedEmail,
} from './privacyEmails.js';
import type { PrivacyMessenger } from './privacyMessenger.js';
import { startExport, type ExportDeps } from './exportService.js';
import { buildInventory, type InventoryItem } from './subjectData.js';

/**
 * Demandes des personnes (R4, C2 §10) : enregistrement, délais, transitions, fiche personne (48 h),
 * prévenir la personne à chaque étape, effacement.
 *
 * - Pas de note libre : `statusCode`, `extensionReason` sont des codes d'une liste fermée.
 * - Délai : 1 mois (art. 12.3), prolongeable une fois de 2 mois, la personne étant informée.
 * - Demande par l'app : identifiée par le compte (`IN_PROGRESS`). Reçue par e-mail ou courrier :
 *   `IDENTITY_PENDING` jusqu'à ce que la personne la confirme DEPUIS SON COMPTE (aucun admin ne peut
 *   la confirmer à sa place quand un compte existe).
 * - Un utilisateur ne voit jamais la demande d'un autre : toutes les lectures « personne » filtrent
 *   sur `subjectUserId`.
 */

export const REQUEST_TYPES = ['ACCESS', 'PORTABILITY', 'ERASURE', 'RECTIFICATION', 'OPPOSITION', 'RESTRICTION'] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];
export const ADMIN_CHANNELS = ['EMAIL', 'MAIL'] as const;
export type RequestStatus = 'RECEIVED' | 'IDENTITY_PENDING' | 'IN_PROGRESS' | 'BLOCKED' | 'DONE' | 'REFUSED';

export const STATUS_CODES = ['org_owner', 'identity_unconfirmed', 'legal_hold', 'manifestly_unfounded', 'excessive', 'erase_incomplete', 'other'] as const;
export const EXTENSION_REASONS = ['complexity', 'volume'] as const;
/** Fiche personne : 48 h (C2 §6). */
export const SUBJECT_FILE_MS = 48 * 60 * 60 * 1000;
/** Au plus ce nombre de demandes ouvertes par personne et par type (pas d'inondation). */
export const OPEN_PER_TYPE_LIMIT = 1;

export type RequestErrorCode =
    | 'not_found'
    | 'invalid_input'
    | 'invalid_transition'
    | 'user_unknown'
    | 'identity_not_confirmed'
    | 'not_open'
    | 'no_account'
    | 'subject_file_open'
    | 'subject_file_closed'
    | 'reason_required'
    | 'already_open'
    | 'extension_used'
    | 'wrong_type'
    | 'confirm_phrase'
    | 'org_owner'
    | 'super_admin'
    | 'identity_failed'
    | 'notify_failed';

export class RequestRefused extends Error {
    constructor(readonly code: RequestErrorCode) {
        super(code);
        this.name = 'RequestRefused';
    }
}

export interface RequestDeps {
    db: Db;
    now(): Date;
    messenger: PrivacyMessenger;
}

const TRANSITIONS: Readonly<Record<RequestStatus, readonly RequestStatus[]>> = {
    RECEIVED: ['IDENTITY_PENDING', 'IN_PROGRESS', 'REFUSED'],
    IDENTITY_PENDING: ['IN_PROGRESS', 'REFUSED'],
    IN_PROGRESS: ['BLOCKED', 'DONE', 'REFUSED'],
    BLOCKED: ['IN_PROGRESS', 'DONE', 'REFUSED'],
    DONE: [],
    REFUSED: [],
};

/** Ajoute des mois civils (UTC), en gardant le dernier jour du mois si le jour n'existe pas (31 janvier + 1 mois = 28 février). */
export function addMonths(date: Date, months: number): Date {
    const out = new Date(date.getTime());
    const day = out.getUTCDate();
    out.setUTCDate(1);
    out.setUTCMonth(out.getUTCMonth() + months);
    const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
    out.setUTCDate(Math.min(day, last));
    return out;
}

export const emailHash = (email: string): string => createHash('sha256').update(`synco-privacy-email:v1:${email.trim().toLowerCase()}`, 'utf8').digest('hex');

export const displayId = (number: number): string => `R-${number}`;

interface RequestRow {
    id: string;
    number: number;
    type: RequestType;
    channel: 'APP' | 'EMAIL' | 'MAIL';
    status: RequestStatus;
    statusCode: string | null;
    subjectUserId: string | null;
    contactEmail: string | null;
    receivedAt: Date;
    dueAt: Date;
    extendedDueAt: Date | null;
    extensionReason: string | null;
    closedAt: Date | null;
    handledById: string | null;
    subjectAccessUntil: Date | null;
}

export interface RequestView {
    id: string;
    number: string;
    type: RequestType;
    channel: string;
    status: RequestStatus;
    statusCode: string | null;
    hasAccount: boolean;
    receivedAt: string;
    dueAt: string;
    extendedDueAt: string | null;
    extensionReason: string | null;
    closedAt: string | null;
    handledById: string | null;
    subjectFileOpenUntil: string | null;
}

export function requestView(row: RequestRow, now: Date): RequestView {
    return {
        id: row.id,
        number: displayId(row.number),
        type: row.type,
        channel: row.channel,
        status: row.status,
        statusCode: row.statusCode,
        hasAccount: row.subjectUserId !== null,
        receivedAt: row.receivedAt.toISOString(),
        dueAt: row.dueAt.toISOString(),
        extendedDueAt: row.extendedDueAt?.toISOString() ?? null,
        extensionReason: row.extensionReason,
        closedAt: row.closedAt?.toISOString() ?? null,
        handledById: row.handledById,
        subjectFileOpenUntil: row.subjectAccessUntil && row.subjectAccessUntil.getTime() > now.getTime() ? row.subjectAccessUntil.toISOString() : null,
    };
}

/** Ce qu'une personne voit de SA demande : pas de membre de l'équipe, pas de code interne autre que le statut. */
export interface OwnRequestView {
    id: string;
    number: string;
    type: RequestType;
    channel: string;
    status: RequestStatus;
    receivedAt: string;
    dueAt: string;
    extendedDueAt: string | null;
    closedAt: string | null;
    needsConfirmation: boolean;
}

export function ownRequestView(row: RequestRow): OwnRequestView {
    return {
        id: row.id,
        number: displayId(row.number),
        type: row.type,
        channel: row.channel,
        status: row.status,
        receivedAt: row.receivedAt.toISOString(),
        dueAt: row.dueAt.toISOString(),
        extendedDueAt: row.extendedDueAt?.toISOString() ?? null,
        closedAt: row.closedAt?.toISOString() ?? null,
        needsConfirmation: row.status === 'IDENTITY_PENDING' && row.subjectUserId !== null,
    };
}

const isType = (value: unknown): value is RequestType => typeof value === 'string' && (REQUEST_TYPES as readonly string[]).includes(value);

async function userEmail(db: Db, userId: string): Promise<string | null> {
    const user = await db.user.findUnique({ where: { id: userId }, select: { email: true } });
    return user?.email ?? null;
}

/** Prévenir la personne : notification (qui doit réussir si `strict`) puis e-mail au mieux. */
async function inform(deps: RequestDeps, row: RequestRow, title: string, body: string, mail: ReturnType<typeof buildRequestReceivedEmail>, strict: boolean): Promise<void> {
    if (row.subjectUserId) {
        try {
            await deps.messenger.notify(row.subjectUserId, title, body, { kind: 'privacy_request', request: displayId(row.number) });
        } catch {
            if (strict) throw new RequestRefused('notify_failed');
        }
    }
    // L'e-mail est au mieux : son échec ne défait ni ne fait échouer l'action déjà faite (il est journalisé, sans donnée).
    await bestEffortEmail(deps, row.subjectUserId, row.contactEmail, mail, `request:${displayId(row.number)}`);
}

async function bestEffortEmail(deps: RequestDeps, userId: string | null, contactEmail: string | null, mail: ReturnType<typeof buildRequestReceivedEmail>, what: string): Promise<void> {
    try {
        const address = userId ? await userEmail(deps.db, userId) : contactEmail;
        if (address && !(await deps.messenger.email(address, mail))) console.error(`[privacy] e-mail non envoyé (${what})`);
    } catch {
        console.error(`[privacy] e-mail non envoyé (${what})`);
    }
}

const load = async (db: Db, id: string): Promise<RequestRow> => {
    const row = await db.privacyRequest.findUnique({ where: { id } });
    if (!row) throw new RequestRefused('not_found');
    return row;
};

const isOpen = (status: RequestStatus): boolean => (OPEN_STATUSES as readonly string[]).includes(status);

// ───────────────────────── Création ─────────────────────────

export interface AdminCreateInput {
    type: unknown;
    channel: unknown;
    subjectUserId?: unknown;
    subjectEmail?: unknown;
    receivedAt?: unknown;
}

/** Un membre de l'équipe enregistre une demande reçue par e-mail ou courrier. */
export async function createRequestByAdmin(deps: RequestDeps, input: AdminCreateInput, actorId: string): Promise<RequestView> {
    const { db } = deps;
    if (!isType(input.type)) throw new RequestRefused('invalid_input');
    const channel = input.channel;
    if (channel !== 'EMAIL' && channel !== 'MAIL') throw new RequestRefused('invalid_input');
    const now = deps.now();
    let receivedAt = now;
    if (input.receivedAt !== undefined) {
        const parsed = typeof input.receivedAt === 'string' ? new Date(input.receivedAt) : null;
        if (!parsed || Number.isNaN(parsed.getTime()) || parsed.getTime() > now.getTime()) throw new RequestRefused('invalid_input');
        receivedAt = parsed;
    }
    let subjectUserId: string | null = null;
    let contactEmail: string | null = null;
    let subjectEmailHash: string | null = null;
    if (typeof input.subjectUserId === 'string' && input.subjectUserId.length > 0) {
        if (!(await db.user.findUnique({ where: { id: input.subjectUserId }, select: { id: true } }))) throw new RequestRefused('user_unknown');
        subjectUserId = input.subjectUserId;
    } else if (typeof input.subjectEmail === 'string' && /^[^@\s]{1,64}@[^@\s]{1,255}$/.test(input.subjectEmail.trim()) && input.subjectEmail.length <= 320) {
        contactEmail = input.subjectEmail.trim();
        subjectEmailHash = emailHash(contactEmail);
    } else {
        throw new RequestRefused('invalid_input');
    }
    const row = await db.privacyRequest.create({
        data: {
            type: input.type,
            channel,
            status: 'IDENTITY_PENDING',
            subjectUserId,
            subjectEmailHash,
            contactEmail,
            receivedAt,
            dueAt: addMonths(receivedAt, 1),
            handledById: actorId,
        },
    });
    await logAdminAction(db, { actorId, action: 'request.create', requestId: row.id, subjectRef: displayId(row.number) }, now);
    await inform(deps, row, 'Votre demande est enregistrée', `Demande ${displayId(row.number)} : nous vous répondrons avant le ${row.dueAt.toLocaleDateString('fr-FR')}.`, buildRequestReceivedEmail(row), false);
    // Pour confirmer son identité, la personne doit agir depuis son compte.
    if (subjectUserId) await bestEffortEmail(deps, subjectUserId, null, buildIdentityConfirmEmail(row), `identity:${displayId(row.number)}`);
    return requestView(row, now);
}

/** Une personne fait une demande depuis l'app : identifiée par son compte. */
export async function createRequestByPerson(deps: RequestDeps, userId: string, type: unknown): Promise<OwnRequestView> {
    const { db } = deps;
    if (!isType(type)) throw new RequestRefused('invalid_input');
    const open = await db.privacyRequest.count({ where: { subjectUserId: userId, type, status: { in: [...OPEN_STATUSES] } } });
    if (open >= OPEN_PER_TYPE_LIMIT) throw new RequestRefused('already_open');
    const now = deps.now();
    const row = await db.privacyRequest.create({
        data: { type, channel: 'APP', status: 'IN_PROGRESS', subjectUserId: userId, receivedAt: now, dueAt: addMonths(now, 1) },
    });
    await inform(deps, row, 'Votre demande est enregistrée', `Demande ${displayId(row.number)} : nous vous répondrons avant le ${row.dueAt.toLocaleDateString('fr-FR')}.`, buildRequestReceivedEmail(row), false);
    return ownRequestView(row);
}

/** La personne confirme, depuis son compte, une demande reçue par e-mail ou courrier. */
export async function confirmIdentity(deps: RequestDeps, userId: string, requestId: string): Promise<OwnRequestView> {
    const row = await deps.db.privacyRequest.findUnique({ where: { id: requestId } });
    // Même réponse pour « n'existe pas » et « n'est pas à vous » : on ne révèle pas l'existence d'une demande d'autrui.
    if (!row || row.subjectUserId !== userId) throw new RequestRefused('not_found');
    if (row.status !== 'IDENTITY_PENDING') throw new RequestRefused('invalid_transition');
    const updated = await deps.db.privacyRequest.updateMany({ where: { id: row.id, status: 'IDENTITY_PENDING', subjectUserId: userId }, data: { status: 'IN_PROGRESS', statusCode: null } });
    if (updated.count !== 1) throw new RequestRefused('invalid_transition');
    return ownRequestView({ ...row, status: 'IN_PROGRESS', statusCode: null });
}

// ───────────────────────── Lecture ─────────────────────────

export const REQUEST_PAGE = 50;

export async function listRequests(
    db: Db,
    filter: { status?: unknown; cursor?: unknown },
    now: Date,
): Promise<{ items: RequestView[]; nextCursor: string | null }> {
    const status = typeof filter.status === 'string' && filter.status in TRANSITIONS ? (filter.status as RequestStatus) : undefined;
    const cursor = typeof filter.cursor === 'string' && filter.cursor.length > 0 ? filter.cursor : undefined;
    const rows = await db.privacyRequest.findMany({
        where: status ? { status } : {},
        orderBy: { number: 'desc' },
        take: REQUEST_PAGE + 1,
        ...(cursor ? { cursor: { id: cursor } } : {}),
    });
    return { items: rows.slice(0, REQUEST_PAGE).map((row) => requestView(row, now)), nextCursor: rows.length > REQUEST_PAGE ? rows[REQUEST_PAGE]!.id : null };
}

export async function getRequest(db: Db, id: string, now: Date): Promise<RequestView> {
    return requestView(await load(db, id), now);
}

/** Les demandes d'UNE personne, jamais celles d'une autre. */
export async function listOwnRequests(db: Db, userId: string): Promise<OwnRequestView[]> {
    const rows = await db.privacyRequest.findMany({ where: { subjectUserId: userId }, orderBy: { number: 'desc' }, take: 100 });
    return rows.map(ownRequestView);
}

// ───────────────────────── Mise à jour ─────────────────────────

export interface UpdateInput {
    status?: unknown;
    statusCode?: unknown;
    extend?: unknown;
}

export async function updateRequest(deps: RequestDeps, id: string, input: UpdateInput, actorId: string): Promise<RequestView> {
    const { db } = deps;
    const row = await load(db, id);
    const now = deps.now();
    const data: Record<string, unknown> = {};
    let closing: 'done' | 'refused' | null = null;
    let extended: Date | null = null;

    if (input.statusCode !== undefined) {
        if (typeof input.statusCode !== 'string' || !(STATUS_CODES as readonly string[]).includes(input.statusCode)) throw new RequestRefused('invalid_input');
        data.statusCode = input.statusCode;
    }
    if (input.status !== undefined) {
        if (typeof input.status !== 'string' || !(input.status in TRANSITIONS)) throw new RequestRefused('invalid_input');
        const next = input.status as RequestStatus;
        if (!TRANSITIONS[row.status].includes(next)) throw new RequestRefused('invalid_transition');
        // Avec un compte, seule la personne confirme son identité (depuis son compte) : jamais l'équipe à sa place.
        if ((row.status === 'IDENTITY_PENDING' || row.status === 'RECEIVED') && next === 'IN_PROGRESS' && row.subjectUserId !== null) throw new RequestRefused('identity_not_confirmed');
        if (next === 'REFUSED' && typeof (data.statusCode ?? row.statusCode) !== 'string') throw new RequestRefused('invalid_input');
        data.status = next;
        if (next === 'DONE' || next === 'REFUSED') {
            data.closedAt = now;
            data.subjectAccessUntil = null;
            closing = next === 'DONE' ? 'done' : 'refused';
        }
        data.handledById = actorId;
    }
    if (input.extend !== undefined) {
        if (!isOpen(row.status)) throw new RequestRefused('not_open');
        if (row.extendedDueAt !== null) throw new RequestRefused('extension_used');
        const reason = (input.extend as { reason?: unknown } | null)?.reason;
        if (typeof reason !== 'string' || !(EXTENSION_REASONS as readonly string[]).includes(reason)) throw new RequestRefused('invalid_input');
        extended = addMonths(row.dueAt, 2);
        data.extendedDueAt = extended;
        data.extensionReason = reason;
    }
    if (Object.keys(data).length === 0) throw new RequestRefused('invalid_input');

    // Garde de concurrence : la ligne n'a pas bougé depuis la lecture.
    const written = await db.privacyRequest.updateMany({ where: { id, status: row.status, extendedDueAt: row.extendedDueAt }, data });
    if (written.count !== 1) throw new RequestRefused('invalid_transition');
    const updated = { ...row, ...(data as Partial<RequestRow>) } as RequestRow;
    await logAdminAction(db, { actorId, action: 'request.update', requestId: id, subjectRef: displayId(row.number) }, now);
    if (extended) await inform(deps, updated, 'Délai prolongé', `Demande ${displayId(row.number)} : nouvelle échéance le ${extended.toLocaleDateString('fr-FR')}.`, buildRequestExtendedEmail({ number: row.number, newDueAt: extended }), false);
    if (closing) await inform(deps, updated, closing === 'done' ? 'Demande traitée' : 'Demande close', `Demande ${displayId(row.number)}.`, buildRequestClosedEmail({ number: row.number, outcome: closing }), false);
    return requestView(updated, now);
}

// ───────────────────────── Fiche personne (48 h) ─────────────────────────

function ensureWorkable(row: RequestRow): string {
    if (row.status !== 'IN_PROGRESS' && row.status !== 'BLOCKED') throw new RequestRefused(row.status === 'IDENTITY_PENDING' || row.status === 'RECEIVED' ? 'identity_not_confirmed' : 'not_open');
    if (!row.subjectUserId) throw new RequestRefused('no_account');
    return row.subjectUserId;
}

export interface SubjectFileOpened {
    until: string;
}

/** Ouvre la fiche 48 h : motif obligatoire, journalisé, et la personne en est PRÉVENUE avant l'ouverture. */
export async function openSubjectFile(deps: RequestDeps, id: string, reason: unknown, actorId: string): Promise<SubjectFileOpened> {
    const { db } = deps;
    const row = await load(db, id);
    const subjectUserId = ensureWorkable(row);
    const text = typeof reason === 'string' ? reason.trim() : '';
    if (text.length < 10 || text.length > 500) throw new RequestRefused('reason_required');
    const now = deps.now();
    if (row.subjectAccessUntil && row.subjectAccessUntil.getTime() > now.getTime()) throw new RequestRefused('subject_file_open');
    const until = new Date(now.getTime() + SUBJECT_FILE_MS);
    // On ouvre d'abord (garde de concurrence), puis la personne est prévenue : sans cette notification la fiche
    // se referme aussitôt. Ainsi deux ouvertures simultanées ne préviennent la personne qu'une fois.
    const opened = await db.privacyRequest.updateMany({
        where: { id, status: row.status, OR: [{ subjectAccessUntil: null }, { subjectAccessUntil: { lt: now } }] },
        data: { subjectAccessUntil: until, subjectAccessById: actorId },
    });
    if (opened.count !== 1) throw new RequestRefused('subject_file_open');
    try {
        await deps.messenger.notify(subjectUserId, 'Votre fiche a été ouverte', `Demande ${displayId(row.number)} : motif « ${text} ».`, { kind: 'privacy_subject_file', request: displayId(row.number) });
    } catch {
        await db.privacyRequest.updateMany({ where: { id, subjectAccessById: actorId, subjectAccessUntil: until }, data: { subjectAccessUntil: null, subjectAccessById: null } });
        throw new RequestRefused('notify_failed');
    }
    await logAdminAction(db, { actorId, action: 'subject.open', requestId: id, subjectRef: displayId(row.number), reason: text }, now);
    await bestEffortEmail(deps, subjectUserId, null, buildSubjectFileOpenedEmail({ number: row.number, reason: text, until }), `file:${displayId(row.number)}`);
    return { until: until.toISOString() };
}

export interface SubjectFile {
    request: RequestView;
    /** Comptes et durées par type : aucun contenu, aucune date d'activité. */
    types: InventoryItem[];
}

export async function readSubjectFile(deps: RequestDeps, id: string, actorId: string): Promise<SubjectFile> {
    const { db } = deps;
    const row = await load(db, id);
    const subjectUserId = ensureWorkable(row);
    const now = deps.now();
    if (!row.subjectAccessUntil || row.subjectAccessUntil.getTime() <= now.getTime()) throw new RequestRefused('subject_file_closed');
    await logAdminAction(db, { actorId, action: 'subject.view', requestId: id, subjectRef: displayId(row.number) }, now);
    const types = (await buildInventory(db, subjectUserId, { withNextDeletion: false })).filter((item) => !item.outside);
    return { request: requestView(row, now), types };
}

// ───────────────────────── Historique des accès (côté personne) ─────────────────────────

export interface AccessLogEntry {
    at: string;
    request: string;
    action: 'file_opened' | 'file_viewed' | 'export_started' | 'erasure';
    /** Motif donné par l'équipe (ouvertures de fiche seulement). Jamais l'identité de la personne qui a agi. */
    reason: string | null;
}

const LOGGED: Readonly<Record<string, AccessLogEntry['action']>> = {
    'subject.open': 'file_opened',
    'subject.view': 'file_viewed',
    'export.start': 'export_started',
    'erase.execute': 'erasure',
};

export async function accessLogFor(db: Db, userId: string): Promise<AccessLogEntry[]> {
    const requests = await db.privacyRequest.findMany({ where: { subjectUserId: userId }, select: { id: true, number: true }, take: 200 });
    if (requests.length === 0) return [];
    const numbers = new Map(requests.map((request) => [request.id, request.number]));
    const logs = await db.privacyAdminLog.findMany({
        where: { requestId: { in: [...numbers.keys()] }, action: { in: [...SUBJECT_FILE_ACTIONS, 'export.start', 'erase.execute'] } },
        orderBy: { createdAt: 'desc' },
        take: 200,
    });
    return logs.flatMap((log) => {
        const action = LOGGED[log.action];
        const number = log.requestId ? numbers.get(log.requestId) : undefined;
        if (!action || number === undefined) return [];
        return [{ at: log.createdAt.toISOString(), request: displayId(number), action, reason: action === 'file_opened' ? log.reason : null }];
    });
}

// ───────────────────────── Export à la demande ─────────────────────────

/** L'équipe lance l'export des données de la personne : il lui est LIVRÉ À ELLE (jamais à l'équipe). */
export async function exportForRequest(deps: RequestDeps & ExportDeps, id: string, actorId: string): Promise<{ exportId: string }> {
    const row = await load(deps.db, id);
    // L'export (art. 15 et 20) répond à une demande d'accès ou de portabilité, pas à un effacement ou une opposition.
    if (row.type !== 'ACCESS' && row.type !== 'PORTABILITY') throw new RequestRefused('wrong_type');
    const subjectUserId = ensureWorkable(row);
    const { id: exportId } = await startExport(deps, subjectUserId, id);
    await logAdminAction(deps.db, { actorId, action: 'export.start', requestId: id, subjectRef: displayId(row.number) }, deps.now());
    return { exportId };
}

// ───────────────────────── Effacement ─────────────────────────

export interface EraseDeps extends RequestDeps {
    /** `deleteAccount(userId, { identity: 'required' })` en production. */
    deleteAccount(userId: string): Promise<void>;
    /** Traduit les refus du service d'effacement. */
    classify(error: unknown): 'org_owner' | 'super_admin' | 'identity_failed' | 'incomplete' | 'other';
}

export type EraseOutcome = { status: 'erased' } | { status: 'incomplete' };

export function erasePhrase(number: number): string {
    return `EFFACER ${displayId(number)}`;
}

export async function eraseForRequest(deps: EraseDeps, id: string, input: { reason: unknown; confirmPhrase: unknown }, actorId: string): Promise<EraseOutcome> {
    const { db } = deps;
    const row = await load(db, id);
    if (row.type !== 'ERASURE') throw new RequestRefused('wrong_type');
    const subjectUserId = ensureWorkable(row);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 3 || reason.length > 500) throw new RequestRefused('reason_required');
    if (input.confirmPhrase !== erasePhrase(row.number)) throw new RequestRefused('confirm_phrase');
    if (subjectUserId === SUPER_ADMIN_ID) throw new RequestRefused('super_admin');
    const now = deps.now();
    // Adresse relevée AVANT l'effacement : c'est la seule façon d'informer la personne de la clôture.
    const account = await db.user.findUnique({ where: { id: subjectUserId }, select: { email: true } });
    const address = account?.email ?? null;
    if (!account) {
        // Relance après un effacement incomplet terminé par le rejeu : le compte n'existe plus, la demande se clôt proprement.
        await db.privacyRequest.updateMany({ where: { id, status: { in: ['IN_PROGRESS', 'BLOCKED'] } }, data: { status: 'DONE', statusCode: null, closedAt: now, handledById: actorId, subjectAccessUntil: null } });
        await logAdminAction(db, { actorId, action: 'erase.execute', requestId: id, subjectRef: displayId(row.number), reason }, now);
        return { status: 'erased' };
    }
    try {
        await deps.deleteAccount(subjectUserId);
    } catch (error) {
        const kind = deps.classify(error);
        if (kind === 'org_owner') {
            await db.privacyRequest.updateMany({ where: { id }, data: { status: 'BLOCKED', statusCode: 'org_owner', handledById: actorId } });
            await logAdminAction(db, { actorId, action: 'erase.blocked', requestId: id, subjectRef: displayId(row.number), reason }, now);
            throw new RequestRefused('org_owner');
        }
        if (kind === 'super_admin') throw new RequestRefused('super_admin');
        if (kind === 'identity_failed') throw new RequestRefused('identity_failed');
        if (kind === 'incomplete') {
            // Le rejeu des tombstones terminera l'effacement ; la demande reste ouverte avec son code.
            await db.privacyRequest.updateMany({ where: { id }, data: { status: 'BLOCKED', statusCode: 'erase_incomplete', handledById: actorId } });
            await logAdminAction(db, { actorId, action: 'erase.execute', requestId: id, subjectRef: displayId(row.number), reason }, now);
            return { status: 'incomplete' };
        }
        throw error;
    }
    await db.privacyRequest.updateMany({ where: { id }, data: { status: 'DONE', statusCode: null, closedAt: now, handledById: actorId, subjectAccessUntil: null } });
    await logAdminAction(db, { actorId, action: 'erase.execute', requestId: id, subjectRef: displayId(row.number), reason }, now);
    if (address) await deps.messenger.email(address, buildRequestClosedEmail({ number: row.number, outcome: 'done' }));
    return { status: 'erased' };
}

export { REQUEST_TYPE_LABEL };
