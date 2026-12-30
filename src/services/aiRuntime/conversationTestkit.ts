import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import type { Db } from './conversationDeps.js';

/**
 * Base en mémoire pour les tests de L03 (le worktree n'a pas de base de données).
 *
 * Imite le sous-ensemble du query builder Prisma utilisé par les services de L03 : filtres
 * (égalité, null, in, notIn, not, lt/lte/gt/gte, has, OR/AND/NOT), `select` à plat, `orderBy`,
 * `take`, incréments, contraintes d'unicité (erreur `P2002`), `createMany({ skipDuplicates })`,
 * transactions interactives avec annulation. `updateMany` évalue sa condition et écrit en une
 * seule étape synchrone : comme le `UPDATE … WHERE` de PostgreSQL, deux appels concurrents ne
 * peuvent pas réussir tous les deux sur une condition exclusive.
 *
 * Ce n'est PAS un fichier de test (pas de suffixe .test.ts) : il est importé par les tests.
 */

export type Row = Record<string, unknown>;

interface ModelDef {
    defaults: () => Row;
    uniques: string[][];
    id?: () => string | number;
}

let seq = 0;
let requestSeq = 0;
/** Remet à zéro la séquence « R-n » des demandes RGPD (une base en mémoire par test). */
export function resetRequestSequence(): void {
    requestSeq = 0;
}
const nextCuid = (): string => `c${String(++seq).padStart(10, '0')}`;
let segmentSeq = 0;
const nextSegmentId = (): number => ++segmentSeq;

const MODELS: Record<string, ModelDef> = {
    aiChatSession: {
        defaults: () => ({
            title: 'Nouvelle session', messages: '[]', status: 'idle', pendingToolCall: null, encryptionScheme: null,
            regime: null, runtimeId: null, rev: 0, leaseHolder: null, leaseEpoch: 0, leaseExpiresAt: null,
            lastErrorCode: null, awaitingKey: null, statusChangedAt: null, artifactCount: 0,
        }),
        uniques: [['id']],
    },
    aiRuntime: {
        defaults: () => ({ status: 'active', certSerial: 1, revokedAt: null, lastSeenAt: null, certificate: {} }),
        uniques: [['id'], ['activeOrgId']],
    },
    aiRuntimeDelegation: {
        defaults: () => ({ status: 'active', activeKey: null, revokedAt: null, revokedReason: null, runtimeStatus: null, mandateVersion: 1, mode: 'plan', ownerRsaSpkiHex: null, wrapPurgedAt: null }),
        uniques: [['id'], ['activeKey']],
    },
    aiRuntimeDelegationEntry: {
        defaults: () => ({}),
        uniques: [['id'], ['delegationId', 'kind', 'ref', 'version']],
        id: nextCuid,
    },
    aiSessionAuthorization: {
        defaults: () => ({ activeSessionId: null, revokedAt: null, revokedReason: null }),
        uniques: [['id'], ['activeSessionId']],
    },
    aiConversationKey: {
        defaults: () => ({ version: 1, creatorId: null, commitment: null, signature: null, envelopeCtxVersion: null }),
        uniques: [['id'], ['sessionId', 'userId', 'version']],
    },
    aiChatInboxItem: { defaults: () => ({ consumedAt: null }), uniques: [['sessionId', 'id']] },
    aiChatSessionEvent: { defaults: () => ({ fromState: null, toState: null, code: null }), uniques: [['id']], id: nextCuid },
    aiActionPlan: {
        defaults: () => ({
            serverDigests: {}, devicePhases: 0, agentPhases: 0, agentResults: {}, decidedAt: null,
            claimDeviceId: null, claimPhase: null, claimExpiresAt: null,
        }),
        uniques: [['id']],
    },
    // Mémoire de l'agent (L17-mem-api) ; `userId_orgId_mkVersion` = clé primaire composite de `AiMemoryKey`.
    aiMemoryKey: { defaults: () => ({}), uniques: [['userId', 'orgId', 'mkVersion']] },
    aiMemoryCounter: { defaults: () => ({}), uniques: [['userId', 'orgId']] },
    aiMemoryEntry: { defaults: () => ({}), uniques: [['id']] },
    whiteboardKey: { defaults: () => ({ signature: null }), uniques: [['userId', 'orgId', 'wkVersion']] },
    whiteboard: { defaults: () => ({}), uniques: [['id']] },
    aiMemoryPreference: { defaults: () => ({ disabled: false }), uniques: [['userId']] },
    aiChatArtifact: { defaults: () => ({}), uniques: [['sessionId', 'artifactId']], id: nextCuid },
    aiActionPlanAction: { defaults: () => ({ after: [], accepted: false, state: 'pending', output: null }), uniques: [['planId', 'n']], id: nextCuid },
    aiFeaturePolicy: { defaults: () => ({}), uniques: [['orgId', 'feature']] },
    aiFeaturePolicyMember: { defaults: () => ({}), uniques: [['orgId', 'feature', 'userId']] },
    aiFeatureOptIn: { defaults: () => ({}), uniques: [['orgId', 'userId', 'feature']] },
    aiFeaturePolicyEvent: { defaults: () => ({ userId: null, fromMode: null, toMode: null }), uniques: [['id']], id: nextCuid },
    // L17-model+byok (07 §13 et §14)
    aiPersonalProvider: { defaults: () => ({ apiKey: null, blockedAt: null, blockedBy: null, withdrawnAt: null }), uniques: [['id']], id: nextCuid },
    aiModelGrant: { defaults: () => ({ sessionId: null, consumedAt: null }), uniques: [['id']], id: randomUUID },
    aiThreadEnvelopeEvent: { defaults: () => ({ delegationId: null }), uniques: [['id']], id: nextCuid },
    organization: { defaults: () => ({ features: [], activeModules: {} }), uniques: [['id']] },
    orgMember: { defaults: () => ({}), uniques: [['id'], ['organizationId', 'userId']] },
    workSpace: { defaults: () => ({ membersId: [] }), uniques: [['id']] },
    storedFile: {
        defaults: () => ({
            orgId: null, workspaceId: null, messageId: null, dmMessageId: null, taskId: null, folderId: null,
            supportMessageId: null, supportTicketId: null, threadId: null, keyVersion: 1,
        }),
        uniques: [['id']],
    },
    thread: {
        defaults: () => ({
            organizationId: null, workspaceId: null, membersId: [], isPrivate: false, isReadOnly: false, writersId: [],
            index: 0, type: 'text', name: 'salon', ownerId: null, categoryId: null, keyVersion: 1,
        }),
        uniques: [['id']],
        id: nextCuid,
    },
    // Transcription des appels (L19a)
    callTranscript: {
        defaults: () => ({ endedAt: null, endedBy: null, status: 'active', activeKey: null, folderId: null, pendingFolderId: null, finalizerUserId: null, finalizerLeaseUntil: null, segmentCount: 0, pausedAt: null }),
        uniques: [['id'], ['activeKey']],
    },
    callTranscriptParticipant: { defaults: () => ({ lastLeftAt: null, consent: 'pending', consentAt: null, deviceUnable: false, firstJoinedAt: new Date() }), uniques: [['id'], ['transcriptId', 'userId']] },
    callTranscriptSegment: { defaults: () => ({}), uniques: [['id'], ['transcriptId', 'speakerUserId', 'seq']], id: nextSegmentId },
    folder: { defaults: () => ({ parentId: null, workspaceId: null }), uniques: [['id']], id: nextCuid },
    role: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    category: { defaults: () => ({ organizationId: null, workspaceId: null, index: 0 }), uniques: [['id']], id: nextCuid },
    threadKey: { defaults: () => ({ version: 1, creatorId: null, commitment: null, signature: null, envelopeResetAt: null, envelopeResetBy: null, envelopeDelegationId: null }), uniques: [['id'], ['threadId', 'userId']] },
    threadKeyRequest: { defaults: () => ({ createdAt: new Date() }), uniques: [['threadId', 'requesterId']] },
    // Rotation des clés (docs/plan/14 §9)
    e2eeKeyRotation: {
        defaults: () => ({ claimedBy: null, claimEpoch: 0, claimExpiresAt: null, completedAt: null }),
        uniques: [['id'], ['kind', 'ref', 'fromVersion']],
    },
    e2eeKeyRotationCopy: { defaults: () => ({}), uniques: [['rotationId', 'userId']] },
    e2eeKeyChainLink: { defaults: () => ({ createdBy: null }), uniques: [['kind', 'ref', 'version']] },
    workspaceKey: { defaults: () => ({ version: 1, creatorId: null }), uniques: [['id'], ['workspaceId', 'userId', 'version']] },
    user: { defaults: () => ({ publicKey: null, publicSignKey: null, deletedAt: null, erasedAt: null }), uniques: [['id']] },
    identityTransition: { defaults: () => ({}), uniques: [['id'], ['userId', 'seq']], id: nextCuid },
    messageKeyCertificate: { defaults: () => ({ revokedAt: null }), uniques: [['id']] },
    message: { defaults: () => ({ senderId: null }), uniques: [['id']], id: nextCuid },
    encryptedSearchIndex: { defaults: () => ({ threadId: null, userId: null }), uniques: [['id']] },
    // Purges RGPD (R1)
    deletedSubject: { defaults: () => ({}), uniques: [['subjectHash']] },
    spacePermission: { defaults: () => ({ userId: null, roleId: null }), uniques: [['id']], id: nextCuid },
    folderPermission: { defaults: () => ({ userId: null, roleId: null }), uniques: [['id']], id: nextCuid },
    filePermission: { defaults: () => ({ userId: null, roleId: null }), uniques: [['id']], id: nextCuid },
    adminGrant: { defaults: () => ({}), uniques: [['userId']] },
    moderatorGrant: { defaults: () => ({}), uniques: [['userId']] },
    externalCalendarConnection: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    privacyJobRun: {
        defaults: () => ({ leaseUntil: null, leaseHolder: null, lastStartedAt: null, lastSuccessAt: null, lastDeleted: 0, lastErrorCode: null, consecutiveFailures: 0, backlog: 0 }),
        uniques: [['jobId']],
    },
    // Droits, journal, demandes, exports RGPD (R3, R4)
    privacyGrant: { defaults: () => ({ grantedAt: new Date('2026-11-18T10:00:00.000Z') }), uniques: [['userId']] },
    privacyAdminLog: {
        defaults: () => ({ dataTypeId: null, orgId: null, requestId: null, subjectRef: null, reason: null, count: null }),
        uniques: [['id']],
        id: nextCuid,
    },
    privacySizeSnapshot: { defaults: () => ({ oldestAt: null, sampled: 0 }), uniques: [['id']], id: nextCuid },
    privacySizeStudy: {
        defaults: () => ({ status: 'RUNNING', finishedAt: null, heartbeatAt: new Date('2026-11-18T10:00:00.000Z'), cancelRequested: false, currentType: null, typesDone: 0, typesTotal: 0, rowsMeasured: 0n, bytesMeasured: 0n, results: null, errorCode: null, startedAt: new Date('2026-11-18T10:00:00.000Z') }),
        uniques: [['id']],
        id: nextCuid,
    },
    privacyRequest: {
        defaults: () => ({
            number: ++requestSeq, status: 'RECEIVED', statusCode: null, subjectUserId: null, subjectEmailHash: null, contactEmail: null,
            extendedDueAt: null, extensionReason: null, closedAt: null, handledById: null, subjectAccessUntil: null, subjectAccessById: null,
            receivedAt: new Date('2026-11-18T10:00:00.000Z'),
        }),
        uniques: [['id'], ['number']],
        id: nextCuid,
    },
    privacyExport: {
        defaults: () => ({ requestId: null, status: 'PENDING', archive: null, sizeBytes: null, errorCode: null, readyAt: null, downloadedAt: null }),
        uniques: [['id']],
        id: nextCuid,
    },
    privacyRetentionOverride: { defaults: () => ({ orgId: null }), uniques: [['id'], ['dataTypeId', 'orgId']] },
    notification: { defaults: () => ({ isRead: false, readAt: null, isSent: false }), uniques: [['id']] },
    notificationToken: { defaults: () => ({ isActive: true, lastUsedAt: null, deviceId: null }), uniques: [['id']] },
    webhookMessage: { defaults: () => ({ status: 'pending', senderIp: null, userAgent: null, receivedAt: new Date(), processedAt: null }), uniques: [['id']] },
    webhookAuditLog: { defaults: () => ({}), uniques: [['id']] },
    deviceLinkRequest: { defaults: () => ({}), uniques: [['id']] },
    pinResetRequest: { defaults: () => ({ attempts: 0, verifiedAt: null }), uniques: [['userId']] },
    orgInvite: { defaults: () => ({ expiresAt: null, maxUses: null, uses: 0 }), uniques: [['id']] },
    threadInvite: { defaults: () => ({ maxUses: null, uses: 0 }), uniques: [['id']] },
    eventReminder: { defaults: () => ({ remindAt: null, sent: false }), uniques: [['id']] },
    calendarEvent: { defaults: () => ({}), uniques: [['id']] },
    externalCalendarOAuthState: { defaults: () => ({}), uniques: [['id']] },
    taskEvent: { defaults: () => ({}), uniques: [['id']] },
    supportTicket: { defaults: () => ({ status: 'PENDING', closedAt: null }), uniques: [['id']] },
    calendarAccessGrant: { defaults: () => ({ status: 'PENDING', respondedAt: null }), uniques: [['id']] },
    // Effacement de compte (privacy/accountDeletion.ts) : données personnelles supprimées explicitement.
    userDevice: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    pinRecovery: { defaults: () => ({}), uniques: [['userId']] },
    accountRecovery: { defaults: () => ({}), uniques: [['userId']] },
    userPinSecret: { defaults: () => ({}), uniques: [['userId']] },
    orgKey: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    dMConversationKey: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    cdnTransfer: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    pinnedMessagesSeen: { defaults: () => ({}), uniques: [['userId', 'conversationKey']] },
    taskOrder: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    todoList: { defaults: () => ({ assigneeId: null }), uniques: [['id']], id: nextCuid },
    activityReport: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    aiSessionKey: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    agendaFeedToken: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    supportStaffKeyShare: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    supportTicketKey: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    supportMessageReaction: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    shareLink: { defaults: () => ({ revokedAt: null }), uniques: [['id']], id: nextCuid },
    shareLinkRecipient: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
    dMMessage: { defaults: () => ({}), uniques: [['id']], id: nextCuid },
};

/** Créations imbriquées prises en charge (`data: { e2eeKeys: { create: [...] } }`). */
const RELATIONS: Record<string, Record<string, { model: string; fk: string }>> = {
    thread: { e2eeKeys: { model: 'threadKey', fk: 'threadId' } },
};

const OPERATORS = new Set(['equals', 'not', 'in', 'notIn', 'lt', 'lte', 'gt', 'gte', 'has', 'hasSome', 'startsWith']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !(v instanceof Date) && !Array.isArray(v);
}

function isNullType(v: unknown): boolean {
    return v === Prisma.DbNull || v === Prisma.JsonNull || v === Prisma.AnyNull;
}

function same(a: unknown, b: unknown): boolean {
    // `Prisma.DbNull` / `JsonNull` / `AnyNull` filtrent ou valent « nul » (colonnes Json?).
    if (isNullType(a)) a = null;
    if (isNullType(b)) b = null;
    if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
    if (a === undefined) a = null;
    if (b === undefined) b = null;
    return a === b;
}

function cmp(a: unknown, b: unknown): number {
    const x = a instanceof Date ? a.getTime() : (a as number | string);
    const y = b instanceof Date ? b.getTime() : (b as number | string);
    return x < y ? -1 : x > y ? 1 : 0;
}

function matchOperators(value: unknown, ops: Record<string, unknown>): boolean {
    for (const [op, arg] of Object.entries(ops)) {
        if (!OPERATORS.has(op)) throw new Error(`testkit: filtre non pris en charge « ${op} »`);
        switch (op) {
            case 'equals': if (!same(value, arg)) return false; break;
            case 'not':
                if (isPlainObject(arg) && !isNullType(arg)) { if (matchOperators(value, arg)) return false; }
                else if (same(value, arg)) return false;
                break;
            case 'in': if (!(arg as unknown[]).some((a) => same(value, a))) return false; break;
            case 'notIn': if ((arg as unknown[]).some((a) => same(value, a))) return false; break;
            case 'lt': if (value == null || cmp(value, arg) >= 0) return false; break;
            case 'lte': if (value == null || cmp(value, arg) > 0) return false; break;
            case 'gt': if (value == null || cmp(value, arg) <= 0) return false; break;
            case 'gte': if (value == null || cmp(value, arg) < 0) return false; break;
            case 'has': if (!Array.isArray(value) || !value.includes(arg)) return false; break;
            case 'hasSome': if (!Array.isArray(value) || !(arg as unknown[]).some((a) => value.includes(a))) return false; break;
            case 'startsWith': if (typeof value !== 'string' || !value.startsWith(String(arg))) return false; break;
        }
    }
    return true;
}

export function matchWhere(row: Row, where: Record<string, unknown> | undefined): boolean {
    if (!where) return true;
    for (const [key, cond] of Object.entries(where)) {
        if (cond === undefined) continue;
        if (key === 'OR') { if (!(cond as Record<string, unknown>[]).some((w) => matchWhere(row, w))) return false; continue; }
        if (key === 'AND') {
            const list = Array.isArray(cond) ? cond : [cond];
            if (!(list as Record<string, unknown>[]).every((w) => matchWhere(row, w))) return false;
            continue;
        }
        if (key === 'NOT') {
            const list = Array.isArray(cond) ? cond : [cond];
            if ((list as Record<string, unknown>[]).some((w) => matchWhere(row, w))) return false;
            continue;
        }
        if (isPlainObject(cond) && !(key in row) && !Object.keys(cond).some((k) => OPERATORS.has(k))) {
            // clé composée (`sessionId_id: { sessionId, id }`)
            if (!matchWhere(row, cond)) return false;
            continue;
        }
        if (isPlainObject(cond)) {
            if (!Object.keys(cond).every((k) => OPERATORS.has(k))) {
                throw new Error(`testkit: filtre de relation non pris en charge sur « ${key} »`);
            }
            if (!matchOperators(row[key], cond)) return false;
            continue;
        }
        if (!same(row[key], cond)) return false;
    }
    return true;
}

function pick(row: Row, select: Record<string, unknown> | undefined): Row {
    const copy = structuredClone(row);
    if (!select) return copy;
    const out: Row = {};
    for (const [k, v] of Object.entries(select)) {
        if (v === true) out[k] = copy[k];
        else if (v) throw new Error(`testkit: select imbriqué non pris en charge « ${k} »`);
    }
    return out;
}

function sortRows(rows: Row[], orderBy: unknown): Row[] {
    if (!orderBy) return rows;
    const list = (Array.isArray(orderBy) ? orderBy : [orderBy]) as Record<string, 'asc' | 'desc'>[];
    return [...rows].sort((a, b) => {
        for (const o of list) {
            for (const [k, dir] of Object.entries(o)) {
                const c = cmp(a[k], b[k]);
                if (c !== 0) return dir === 'desc' ? -c : c;
            }
        }
        return 0;
    });
}

export class UniqueViolation extends Error {
    code = 'P2002';
    constructor(model: string, fields: string[]) {
        super(`testkit: contrainte d'unicité ${model}(${fields.join(', ')})`);
    }
}

interface FindArgs { where?: Record<string, unknown>; select?: Record<string, unknown>; orderBy?: unknown; take?: number; skip?: number; cursor?: Record<string, unknown>; distinct?: string[] }

class FakeDelegate {
    constructor(private readonly db: FakeDb, private readonly model: string) {}

    private get def(): ModelDef {
        const def = MODELS[this.model];
        if (!def) throw new Error(`testkit: modèle inconnu ${this.model}`);
        return def;
    }

    private get rows(): Row[] {
        return this.db.table(this.model);
    }

    private applyData(row: Row, data: Record<string, unknown>): Row {
        const next = { ...row };
        for (const [k, v] of Object.entries(data)) {
            if (v === undefined) continue;
            if (isNullType(v)) next[k] = null;
            else if (isPlainObject(v) && 'increment' in v) next[k] = (next[k] as number) + (v.increment as number);
            else if (isPlainObject(v) && 'decrement' in v) next[k] = (next[k] as number) - (v.decrement as number);
            else if (isPlainObject(v) && 'set' in v) next[k] = v.set;
            else next[k] = structuredClone(v);
        }
        if (!('updatedAt' in data) && ('updatedAt' in row || this.model !== 'aiChatInboxItem')) next.updatedAt = this.db.now();
        return next;
    }

    private checkUnique(candidate: Row, ignore?: Row): void {
        for (const fields of this.def.uniques) {
            if (fields.some((f) => candidate[f] === null || candidate[f] === undefined)) continue;
            const clash = this.rows.find((r) => r !== ignore && fields.every((f) => same(r[f], candidate[f])));
            if (clash) throw new UniqueViolation(this.model, fields);
        }
    }

    private build(data: Record<string, unknown>): Row {
        const now = this.db.now();
        const base: Row = { ...this.def.defaults(), createdAt: now, updatedAt: now };
        if (!('id' in data) && this.model !== 'aiChatInboxItem') base.id = (this.def.id ?? randomUUID)();
        return this.applyData(base, data);
    }

    async findUnique(args: FindArgs): Promise<Row | null> {
        return this.findFirst(args);
    }

    async findUniqueOrThrow(args: FindArgs): Promise<Row> {
        const r = await this.findFirst(args);
        if (!r) throw new Error('testkit: introuvable');
        return r;
    }

    /** Lignes qui satisfont `where`, y compris le filtre de relation `plan: { … }` d'une ligne d'action (statut du plan parent). */
    private matching(where: Record<string, unknown> | undefined): Row[] {
        const { plan: planWhere, event: eventWhere, delegation: delegationWhere, ...own } = where ?? {};
        return this.rows.filter(
            (r) => matchWhere(r, own)
                && (eventWhere === undefined
                    || (this.model === 'eventReminder' && isPlainObject(eventWhere)
                        && this.db.table('calendarEvent').some((e) => e.id === r.eventId && matchWhere(e, eventWhere))))
                && (delegationWhere === undefined
                    || (this.model === 'aiRuntimeDelegationEntry' && isPlainObject(delegationWhere)
                        && this.db.table('aiRuntimeDelegation').some((d) => d.id === r.delegationId && matchWhere(d, delegationWhere))))
                && (planWhere === undefined
                    || (this.model === 'aiActionPlanAction' && isPlainObject(planWhere)
                        && this.db.table('aiActionPlan').some((p) => p.id === r.planId && matchWhere(p, planWhere)))),
        );
    }

    async findFirst(args: FindArgs = {}): Promise<Row | null> {
        const rows = sortRows(this.matching(args.where), args.orderBy);
        return rows[0] ? pick(rows[0], args.select) : null;
    }

    async findMany(args: FindArgs = {}): Promise<Row[]> {
        let rows = sortRows(this.matching(args.where), args.orderBy);
        if (args.cursor) {
            const at = rows.findIndex((r) => matchWhere(r, args.cursor));
            rows = at < 0 ? [] : rows.slice(at);
        }
        if (args.distinct?.length) {
            const seen = new Set<string>();
            rows = rows.filter((r) => {
                const key = JSON.stringify(args.distinct!.map((f) => r[f]));
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        }
        if (args.skip) rows = rows.slice(args.skip);
        if (args.take !== undefined) rows = rows.slice(0, args.take);
        return rows.map((r) => pick(r, args.select));
    }

    /** Somme d'une colonne (`_sum`) : seul usage des tests RGPD (taille exacte des fichiers). */
    async aggregate(args: { where?: Record<string, unknown>; _sum: Record<string, boolean> }): Promise<{ _sum: Record<string, unknown> }> {
        const rows = this.matching(args.where);
        const sum: Record<string, unknown> = {};
        for (const field of Object.keys(args._sum)) {
            const values = rows.map((row) => row[field]).filter((value): value is number | bigint => typeof value === 'number' || typeof value === 'bigint');
            sum[field] = values.length === 0 ? null : values.every((value) => typeof value === 'bigint') ? values.reduce((a, b) => (a as bigint) + (b as bigint), 0n) : values.reduce((a, b) => Number(a) + Number(b), 0);
        }
        return { _sum: sum };
    }

    async count(args: { where?: Record<string, unknown> } = {}): Promise<number> {
        return this.matching(args.where).length;
    }

    async create(args: { data: Record<string, unknown>; select?: Record<string, unknown> }): Promise<Row> {
        const data = { ...args.data };
        const nested: Array<{ model: string; fk: string; items: Record<string, unknown>[] }> = [];
        for (const [field, rel] of Object.entries(RELATIONS[this.model] ?? {})) {
            const v = data[field];
            delete data[field];
            if (!isPlainObject(v) || v.create === undefined) continue;
            nested.push({ ...rel, items: (Array.isArray(v.create) ? v.create : [v.create]) as Record<string, unknown>[] });
        }
        const row = this.build(data);
        this.checkUnique(row);
        // Tout ou rien, comme la création imbriquée de Prisma.
        const children = nested.flatMap((n) => n.items.map((item) => [n.model, { ...item, [n.fk]: row.id }] as const));
        const built = children.map(([model, item]) => [model, this.db.delegate(model).buildRow(item)] as const);
        for (const [model, child] of built) this.db.delegate(model).assertUnique(child);
        this.rows.push(row);
        for (const [model, child] of built) this.db.table(model).push(child);
        return pick(row, args.select);
    }

    /** Ligne prête à insérer (valeurs par défaut, id), sans l'insérer. */
    buildRow(data: Record<string, unknown>): Row {
        return this.build(data);
    }

    assertUnique(row: Row): void {
        this.checkUnique(row);
    }

    async createMany(args: { data: Record<string, unknown>[]; skipDuplicates?: boolean }): Promise<{ count: number }> {
        let count = 0;
        for (const data of args.data) {
            const row = this.build(data);
            try {
                this.checkUnique(row);
            } catch (e) {
                if (args.skipDuplicates) continue;
                throw e;
            }
            this.rows.push(row);
            count++;
        }
        return { count };
    }

    async update(args: { where: Record<string, unknown>; data: Record<string, unknown>; select?: Record<string, unknown> }): Promise<Row> {
        const idx = this.rows.findIndex((r) => matchWhere(r, args.where));
        if (idx < 0) throw new Error(`testkit: ${this.model} introuvable pour update`);
        const next = this.applyData(this.rows[idx], args.data);
        this.checkUnique(next, this.rows[idx]);
        this.rows[idx] = next;
        return pick(next, args.select);
    }

    async updateMany(args: { where?: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }> {
        // Évaluation et écriture dans la même étape synchrone (pas d'await entre les deux).
        const table = this.rows;
        // Seul filtre de relation pris en charge : `plan: { … }` d'une ligne d'action (condition sur le statut du plan parent).
        const { plan: planWhere, ...own } = args.where ?? {};
        const matchesPlan = (r: Row): boolean =>
            planWhere === undefined
            || (this.model === 'aiActionPlanAction' && isPlainObject(planWhere)
                && this.db.table('aiActionPlan').some((p) => p.id === r.planId && matchWhere(p, planWhere)));
        const targets = table.map((r, i) => [r, i] as const).filter(([r]) => matchWhere(r, own) && matchesPlan(r));
        const updated = targets.map(([r, i]) => [this.applyData(r, args.data), i, r] as const);
        for (const [next, , prev] of updated) this.checkUnique(next, prev);
        for (const [next, i] of updated) table[i] = next;
        return { count: updated.length };
    }

    async upsert(args: { where: Record<string, unknown>; create: Record<string, unknown>; update: Record<string, unknown> }): Promise<Row> {
        const existing = this.rows.find((r) => matchWhere(r, args.where));
        if (existing) return this.update({ where: args.where, data: args.update });
        return this.create({ data: args.create });
    }

    async delete(args: { where: Record<string, unknown> }): Promise<Row> {
        const idx = this.rows.findIndex((r) => matchWhere(r, args.where));
        if (idx < 0) throw new Error(`testkit: ${this.model} introuvable pour delete`);
        const [row] = this.rows.splice(idx, 1);
        return row;
    }

    async deleteMany(args: { where?: Record<string, unknown> } = {}): Promise<{ count: number }> {
        const doomed = new Set(this.matching(args.where));
        const keep = this.rows.filter((r) => !doomed.has(r));
        const count = this.rows.length - keep.length;
        this.db.setTable(this.model, keep);
        return { count };
    }
}

export class FakeDb {
    private tables = new Map<string, Row[]>();
    private delegates = new Map<string, FakeDelegate>();
    /** Appelé une fois, au début de la prochaine transaction interactive (avant son instantané). */
    beforeTransaction: ((db: FakeDb) => void) | null = null;
    /** Horloge contrôlée par le test. */
    clock = new Date('2026-11-18T10:00:00.000Z');

    now(): Date {
        return new Date(this.clock.getTime());
    }

    advance(ms: number): void {
        this.clock = new Date(this.clock.getTime() + ms);
    }

    table(model: string): Row[] {
        let t = this.tables.get(model);
        if (!t) {
            t = [];
            this.tables.set(model, t);
        }
        return t;
    }

    setTable(model: string, rows: Row[]): void {
        this.tables.set(model, rows);
    }

    delegate(model: string): FakeDelegate {
        if (!MODELS[model]) throw new Error(`testkit: modèle inconnu ${model}`);
        let d = this.delegates.get(model);
        if (!d) {
            d = new FakeDelegate(this, model);
            this.delegates.set(model, d);
        }
        return d;
    }

    async $transaction<T>(fn: ((tx: FakeDb) => Promise<T>) | Promise<unknown>[]): Promise<T | unknown[]> {
        if (Array.isArray(fn)) return Promise.all(fn);
        // Écriture concurrente déjà validée au moment où la transaction commence (tests de course).
        const hook = this.beforeTransaction;
        this.beforeTransaction = null;
        hook?.(this);
        const snapshot = new Map([...this.tables].map(([k, v]) => [k, structuredClone(v)]));
        try {
            return await fn(this.asProxy());
        } catch (e) {
            this.tables = snapshot;
            throw e;
        }
    }

    /** Insère des lignes directement (préparation d'un test). */
    seed(model: string, data: Record<string, unknown>): Row {
        const d = this.delegate(model);
        let created: Row | undefined;
        void d.create({ data }).then((r) => { created = r; });
        // create est synchrone sous l'await : la ligne est déjà dans la table.
        const t = this.table(model);
        return created ?? (t[t.length - 1] as Row);
    }

    rows(model: string): Row[] {
        return this.table(model);
    }

    private proxy: FakeDb | null = null;

    asProxy(): FakeDb {
        if (!this.proxy) {
            const self = this;
            this.proxy = new Proxy(this, {
                get(target, prop, receiver) {
                    if (typeof prop === 'string' && MODELS[prop]) return self.delegate(prop);
                    return Reflect.get(target, prop, receiver);
                },
            });
        }
        return this.proxy;
    }

    /** Vue typée comme le client Prisma étendu, pour les services. */
    asDb(): Db {
        return this.asProxy() as unknown as Db;
    }
}
