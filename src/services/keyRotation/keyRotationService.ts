import { prisma } from '@/lib/prisma.js';
import { io } from '@/websocket/ws.js';
import { renewBoardKeys } from '@/websocket/board/boardEvents.js';
import { requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { CHAIN_PATTERN, commitPlan, currentAccess, parseKeyVersion, writeVerdict, type AccessResource } from '@/services/keyRotation/logic.js';
import { deleteStaleIndexForThread } from '@/services/searchIndexCleanup.js';
import { lockThreadRow } from './rowLocks.js';
import { excludedFromNewKeys } from './newKeyRecipients.js';
import { migrationDeadlinePassed } from '@/utils/e2eeMigration.js';
import { isPqSealed } from '@/utils/sealFormat.js';
import { SIGNATURE_B64_MAX } from '../../validators/index.js';

/**
 * Rotation des clés de salon et d'espace après un retrait (synco_ai_runtime/docs/plan/14 §4–§5).
 *
 * L'API ne voit jamais une clé : elle tient la rotation EXIGÉE, le bail de l'appareil qui renouvelle, les copies
 * scellées préparées et le maillon `skc1`, qu'elle ne peut ni ouvrir ni vérifier. Aucune requête brute : le bail
 * est un `updateMany` conditionné (règle maison).
 */

export type RotationKind = 'thread' | 'space';
export type RotationReason = 'member_removed' | 'space_removed' | 'member_left' | 'account_deleted' | 'manual' | 'pq_upgrade';

/** Bail de rotation : 120 s, renouvelé à chaque dépôt de copies (14 §4.3). */
export const CLAIM_TTL_MS = 120_000;
/** Destinataires par page (14 §4.4) et copies par requête. */
export const PAGE_SIZE = 500;
export const MAX_ENCRYPTED_KEY_CHARS = 4096;
export const MAX_PENDING_LIST = 5000;

/**
 * Interrupteur serveur (D3 : tant que la version minimale de l'app n'est pas relevée, aucune rotation n'est exigée).
 * Recoupé avec des rotations en attente : personne ne pourrait les faire, donc elles ne suspendent plus l'écriture et ne sont
 * plus proposées. Le retrait redevient une révocation applicative ; elles repartent dès que le réglage revient.
 * Exception : `manual`, une nouvelle clé qu'une personne a demandée (seule issue d'un salon dont plus aucun appareil ne
 * peut prouver la clé). Elle suspend l'écriture et se reprend, réglage coupé ou non.
 */
export function rotationEnabled(): boolean {
    return process.env.E2EE_KEY_ROTATION === 'on';
}

/** Rotations qui suspendent l'écriture : jamais `pq_upgrade` ; réglage coupé, seulement une demande explicite. */
const blockingReason = () => (rotationEnabled() ? { not: 'pq_upgrade' } : 'manual');

export type RotationFailure = { ok: false; status: number; error: string; retryAfter?: number };
export type RotationResult<T> = { ok: true; data: T } | RotationFailure;
const fail = (status: number, error: string, retryAfter?: number): RotationFailure => ({ ok: false, status, error, ...(retryAfter === undefined ? {} : { retryAfter }) });
const ok = <T>(data: T): RotationResult<T> => ({ ok: true, data });

// ---------------------------------------------------------------------------
// Création de la rotation exigée (dans la transaction du retrait)
// ---------------------------------------------------------------------------

export interface RotationRequirement {
    kind: RotationKind;
    ref: string;
    orgId: string;
    fromVersion: number;
    reason: RotationReason;
}

/** Client d'une transaction interactive (celui que reçoit le rappel de `prisma.$transaction`). */
export type TxClient = Parameters<Extract<Parameters<typeof prisma.$transaction>[0], (...args: never[]) => unknown>>[0];

/** Client Prisma ou client de transaction (sous-ensemble des modèles utilisés ici). */
export type RotationDb = Pick<typeof prisma, 'thread' | 'workSpace' | 'threadKey' | 'workspaceKey' | 'e2eeKeyRotation' | 'e2eeKeyRotationCopy' | 'e2eeKeyChainLink' | 'user' | 'orgMember' | 'organization'>;
type RotationWriter = Pick<typeof prisma, 'e2eeKeyRotation'>;

/**
 * Requête (non attendue) qui crée les rotations exigées : unique par `(kind, ref, fromVersion)`, un second retrait avant
 * le commit ne crée rien de plus (`skipDuplicates`). Interrupteur coupé : aucune écriture (`null`). Les retraits passent
 * par `requireRotationsLocked`, qui verrouille d'abord les lignes ; ceci ne sert qu'aux tests.
 */
export function requireRotationsOp(db: RotationWriter, reqs: RotationRequirement[]) {
    if (!rotationEnabled() || reqs.length === 0) return null;
    return db.e2eeKeyRotation.createMany({ data: reqs, skipDuplicates: true });
}

// ---------------------------------------------------------------------------
// Verrou de ligne (PC118, 14 §4.6)
// ---------------------------------------------------------------------------

// `lockThreadRow` vit dans `rowLocks.ts` (sans dépendance) : la suppression de message le prend aussi (L20 SR4).
export { lockThreadRow };

/** Même verrou pour un espace, sur son époque de clé (`WorkSpace.keyEpoch`). */
export async function lockSpaceRow(db: RotationDb, spaceId: string): Promise<boolean> {
    const r = await db.workSpace.updateMany({ where: { id: spaceId }, data: { keyEpoch: { increment: 0 } } });
    return r.count === 1;
}

/** Ordre global des verrous (espaces, puis salons, chacun par identifiant) : deux retraits ne s'interbloquent pas. */
async function lockAll(db: RotationDb, kind: RotationKind, ids: Iterable<string>, done: Set<string>): Promise<void> {
    for (const id of [...new Set(ids)].sort()) {
        if (done.has(id)) continue;
        done.add(id);
        if (kind === 'thread') await lockThreadRow(db, id); else await lockSpaceRow(db, id);
    }
}

async function heldThreads(db: RotationDb, threadIds: string[], userIds: string[]): Promise<string[]> {
    if (threadIds.length === 0) return [];
    const rows = await db.threadKey.findMany({ where: { threadId: { in: threadIds }, userId: { in: userIds } }, select: { threadId: true }, distinct: ['threadId'] });
    return rows.map((r) => r.threadId);
}

async function heldSpaces(db: RotationDb, spaceIds: string[], userIds: string[]): Promise<string[]> {
    if (spaceIds.length === 0) return [];
    const rows = await db.workspaceKey.findMany({ where: { workspaceId: { in: spaceIds }, userId: { in: userIds } }, select: { workspaceId: true }, distinct: ['workspaceId'] });
    return rows.map((r) => r.workspaceId);
}

/**
 * À appeler EN PREMIER dans la transaction interactive d'un retrait (PC118) : verrouille les espaces et les salons dont un
 * retiré détient une copie, relit sous la transaction leur version et leurs détenteurs, puis crée les rotations exigées.
 * Les copies du retiré sont supprimées ensuite, dans la même transaction. Un commit concurrent attend ce retrait (sa
 * relecture des détenteurs ne voit plus le retiré) ou le précède (le retrait voit alors la nouvelle version et exige
 * la rotation suivante).
 */
export async function requireRotationsLocked(
    db: RotationDb,
    input: { spaceIds: string[]; threadIds: string[]; userIds: string[]; reason: RotationReason },
): Promise<RotationRequirement[]> {
    if (!rotationEnabled() || input.userIds.length === 0) return [];
    const lockedSpaces = new Set<string>();
    const lockedThreads = new Set<string>();
    await lockAll(db, 'space', await heldSpaces(db, input.spaceIds, input.userIds), lockedSpaces);
    await lockAll(db, 'thread', await heldThreads(db, input.threadIds, input.userIds), lockedThreads);
    // Relecture sous verrou : une copie apparue entre la première lecture et le verrou (ajout concurrent) est verrouillée aussi.
    const spaces = await heldSpaces(db, input.spaceIds, input.userIds);
    const threads = await heldThreads(db, input.threadIds, input.userIds);
    await lockAll(db, 'space', spaces, lockedSpaces);
    await lockAll(db, 'thread', threads, lockedThreads);
    const reqs = [
        ...(await spaceRequirements(db, spaces, input.reason)),
        ...(await threadRequirements(db, threads, input.reason)),
    ];
    if (reqs.length > 0) {
        await db.e2eeKeyRotation.createMany({ data: reqs, skipDuplicates: true });
        // Une rotation `pq_upgrade` déjà demandée occupe la même ligne sans bloquer les écritures : le retrait, lui, doit bloquer.
        await db.e2eeKeyRotation.updateMany({
            where: { completedAt: null, reason: 'pq_upgrade', OR: reqs.map(({ kind, ref, fromVersion }) => ({ kind, ref, fromVersion })) },
            data: { reason: input.reason },
        });
    }
    return reqs;
}

/** Une rotation par salon de `threadIds` (déjà verrouillés), à `Thread.keyVersion` relu sous la transaction. */
async function threadRequirements(db: RotationDb, threadIds: string[], reason: RotationReason): Promise<RotationRequirement[]> {
    if (threadIds.length === 0) return [];
    const threads = await db.thread.findMany({
        where: { id: { in: threadIds } },
        select: { id: true, keyVersion: true, organizationId: true, workspace: { select: { orgId: true } } },
    });
    return threads.flatMap((t) => {
        const orgId = t.organizationId ?? t.workspace?.orgId;
        return orgId ? [{ kind: 'thread' as const, ref: t.id, orgId, fromVersion: t.keyVersion, reason }] : [];
    });
}

/** Une rotation par espace de `spaceIds` (déjà verrouillés), à la version la plus haute relue sous la transaction. */
async function spaceRequirements(db: RotationDb, spaceIds: string[], reason: RotationReason): Promise<RotationRequirement[]> {
    const out: RotationRequirement[] = [];
    for (const workspaceId of spaceIds) {
        const top = await db.workspaceKey.aggregate({ where: { workspaceId }, _max: { version: true } });
        const space = await db.workSpace.findUnique({ where: { id: workspaceId }, select: { orgId: true } });
        if (space && top._max.version) out.push({ kind: 'space', ref: workspaceId, orgId: space.orgId, fromVersion: top._max.version, reason });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Garde d'écriture (14 §4.2)
// ---------------------------------------------------------------------------

export type WriteGuardFailure = { ok: false; status: 400 | 409; error: 'invalid_body' | 'key_rotation_required' | 'key_rotated' };
export type WriteGuard = { ok: true; version: number } | WriteGuardFailure;

/**
 * Garde d'un salon SOUS la transaction de l'écriture (I1) : verrou de ligne, puis version et rotation exigée relues
 * par `db`. L'écriture qui suit dans la même transaction ne peut plus croiser un retrait ni un commit.
 */
export async function guardThreadWriteTx(db: RotationDb, threadId: string, keyVersion: unknown): Promise<WriteGuard> {
    if (!(await lockThreadRow(db, threadId))) {
        const parsed = parseKeyVersion(keyVersion);
        return parsed.ok ? { ok: true, version: 1 } : { ok: false, status: 400, error: 'invalid_body' };
    }
    const t = await db.thread.findUniqueOrThrow({ where: { id: threadId }, select: { keyVersion: true } });
    const pending = await db.e2eeKeyRotation.findFirst({
        where: { kind: 'thread', ref: threadId, fromVersion: t.keyVersion, completedAt: null, reason: blockingReason() },
        select: { id: true },
    });
    const verdict = writeVerdict({ current: t.keyVersion, pending: pending !== null, keyVersion });
    if (verdict !== 'ok') return { ok: false, status: verdict === 'invalid_body' ? 400 : 409, error: verdict };
    return { ok: true, version: t.keyVersion };
}

/** Garde d'un espace sous la transaction de l'écriture (fichier ou dossier chiffré par `resolveFileKek`). */
export async function guardSpaceWriteTx(db: RotationDb, spaceId: string, keyVersion: unknown): Promise<WriteGuard> {
    await lockSpaceRow(db, spaceId);
    const top = await db.workspaceKey.aggregate({ where: { workspaceId: spaceId }, _max: { version: true } });
    // Espace sans aucune copie de clé (jamais initialisée) : rien à renouveler, la règle ne s'applique pas encore.
    if (top._max.version === null) {
        const parsed = parseKeyVersion(keyVersion);
        return parsed.ok ? { ok: true, version: parsed.version ?? 1 } : { ok: false, status: 400, error: 'invalid_body' };
    }
    const current = top._max.version;
    const pending = await db.e2eeKeyRotation.findFirst({
        where: { kind: 'space', ref: spaceId, fromVersion: current, completedAt: null, reason: blockingReason() },
        select: { id: true },
    });
    const verdict = writeVerdict({ current, pending: pending !== null, keyVersion });
    if (verdict !== 'ok') return { ok: false, status: verdict === 'invalid_body' ? 400 : 409, error: verdict };
    return { ok: true, version: current };
}

/** Refus de la garde levé depuis une transaction d'écriture : annule tout (aucune ligne écrite). */
export class WriteRefused extends Error {
    constructor(public readonly guard: WriteGuardFailure) { super(guard.error); }
}

/** Garde puis écriture dans UNE transaction interactive (I1). Le refus de la garde n'écrit rien. */
export async function inGuardedWrite<T>(
    kind: RotationKind, ref: string, keyVersion: unknown,
    write: (db: TxClient, version: number) => Promise<T>,
): Promise<{ ok: true; value: T; version: number } | WriteGuardFailure> {
    try {
        return await prisma.$transaction(async (tx) => {
            const guard = kind === 'thread' ? await guardThreadWriteTx(tx, ref, keyVersion) : await guardSpaceWriteTx(tx, ref, keyVersion);
            if (!guard.ok) throw new WriteRefused(guard);
            return { ok: true as const, value: await write(tx, guard.version), version: guard.version };
        });
    } catch (e) {
        if (e instanceof WriteRefused) return e.guard;
        throw e;
    }
}

/** Contrôle seul (aucune écriture à protéger : jeton d'appel, prévalidation). */
export async function guardThreadWrite(threadId: string, keyVersion: unknown): Promise<WriteGuard> {
    return prisma.$transaction((tx) => guardThreadWriteTx(tx, threadId, keyVersion));
}

export async function guardSpaceWrite(spaceId: string, keyVersion: unknown): Promise<WriteGuard> {
    return prisma.$transaction((tx) => guardSpaceWriteTx(tx, spaceId, keyVersion));
}

export { parseKeyVersion };

// ---------------------------------------------------------------------------
// Ressource : accès, détenteurs, version courante
// ---------------------------------------------------------------------------

async function access(userId: string, kind: RotationKind, ref: string) {
    const r = kind === 'thread' ? await requireThreadAccess(userId, ref) : await requireSpaceAccess(userId, ref);
    return r.ok ? r : null;
}

/** Version courante de la ressource ; `null` si elle n'existe pas. */
async function currentVersion(db: RotationDb, kind: RotationKind, ref: string): Promise<number | null> {
    if (kind === 'thread') return (await db.thread.findUnique({ where: { id: ref }, select: { keyVersion: true } }))?.keyVersion ?? null;
    const top = await db.workspaceKey.aggregate({ where: { workspaceId: ref }, _max: { version: true } });
    return top._max.version;
}

/** L'appelant détient-il la copie de la version courante ? */
async function holdsCurrent(userId: string, kind: RotationKind, ref: string, version: number): Promise<boolean> {
    if (kind === 'thread') {
        const row = await prisma.threadKey.findUnique({ where: { threadId_userId: { threadId: ref, userId } }, select: { version: true } });
        return row?.version === version;
    }
    const row = await prisma.workspaceKey.findUnique({ where: { workspaceId_userId_version: { workspaceId: ref, userId, version } }, select: { id: true } });
    return row !== null;
}

/** Détenteurs de la clé `version` (copie présente), triés, paginés. */
async function holders(db: RotationDb, kind: RotationKind, ref: string, version: number, after?: string, take?: number): Promise<string[]> {
    const rows = kind === 'thread'
        ? await db.threadKey.findMany({ where: { threadId: ref, version, ...(after ? { userId: { gt: after } } : {}) }, select: { userId: true }, orderBy: { userId: 'asc' }, ...(take ? { take } : {}) })
        : await db.workspaceKey.findMany({ where: { workspaceId: ref, version, ...(after ? { userId: { gt: after } } : {}) }, select: { userId: true }, orderBy: { userId: 'asc' }, ...(take ? { take } : {}) });
    return rows.map((r) => r.userId);
}

/**
 * Détenteurs ∩ accès actuel (PC119, I3) : même règle que `requireThreadAccess` / `requireSpaceAccess`, évaluée en lot
 * (`currentAccess`, pure). Une copie restée chez un ex-membre (retrait sans suppression de copie, réinitialisation
 * partielle) ne lui vaut ni d'être destinataire, ni d'être exigé au commit.
 */
async function withCurrentAccess(db: RotationDb, kind: RotationKind, ref: string, candidates: string[]): Promise<string[]> {
    if (candidates.length === 0) return [];
    let resource: AccessResource;
    let orgId: string | null;
    if (kind === 'thread') {
        const t = await db.thread.findUnique({
            where: { id: ref },
            select: { isPrivate: true, membersId: true, organizationId: true, workspaceId: true, workspace: { select: { orgId: true, membersId: true } } },
        });
        if (!t) return [];
        orgId = t.organizationId ?? t.workspace?.orgId ?? null;
        resource = { kind: 'thread', isPrivate: t.isPrivate, threadMembers: t.membersId, spaceMembers: t.workspaceId ? (t.workspace?.membersId ?? []) : null };
    } else {
        const s = await db.workSpace.findUnique({ where: { id: ref }, select: { orgId: true, membersId: true } });
        if (!s) return [];
        orgId = s.orgId;
        resource = { kind: 'space', spaceMembers: s.membersId };
    }
    if (!orgId) return [];
    const [org, members] = await Promise.all([
        db.organization.findUnique({ where: { id: orgId }, select: { ownerId: true } }),
        db.orgMember.findMany({ where: { organizationId: orgId, userId: { in: candidates } }, select: { userId: true } }),
    ]);
    const orgMembers = new Set(members.map((m) => m.userId));
    return candidates.filter((uid) => currentAccess(uid, { ...resource, orgMembers, orgOwnerId: org?.ownerId ?? null }));
}

/** Destinataires de la nouvelle clé : détenteurs ∩ accès actuel, sans les comptes non migrés une fois l'échéance passée (D11). */
async function newKeyRecipients(db: RotationDb, kind: RotationKind, ref: string, candidates: string[]): Promise<string[]> {
    const ids = await withCurrentAccess(db, kind, ref, candidates);
    const out = await excludedFromNewKeys(db, ids);
    return ids.filter((id) => !out.has(id));
}

async function canRotateManually(userId: string, kind: RotationKind, ref: string, perm: { isOwner: boolean; permissions: Record<string, boolean> }): Promise<boolean> {
    if (perm.isOwner) return true;
    if (kind === 'space') return Boolean(perm.permissions['SPACE_MANAGE']);
    // Mêmes personnes que pour modifier le salon (threadsService.updateThread), privé ou non.
    const t = await prisma.thread.findUnique({ where: { id: ref }, select: { ownerId: true } });
    return Boolean(t && (t.ownerId === userId || perm.permissions['THREAD_MANAGE']));
}

async function orgOf(kind: RotationKind, ref: string): Promise<string | null> {
    if (kind === 'space') return (await prisma.workSpace.findUnique({ where: { id: ref }, select: { orgId: true } }))?.orgId ?? null;
    const t = await prisma.thread.findUnique({ where: { id: ref }, select: { organizationId: true, workspace: { select: { orgId: true } } } });
    return t?.organizationId ?? t?.workspace?.orgId ?? null;
}

// ---------------------------------------------------------------------------
// Bail (14 §4.3)
// ---------------------------------------------------------------------------

export interface ClaimResult {
    rotationId: string;
    epoch: number;
    fromVersion: number;
    toVersion: number;
    claimExpiresAt: string;
    recipientCount: number;
}

export async function claimRotation(userId: string, kind: RotationKind, ref: string, manual: boolean, now = new Date()): Promise<RotationResult<ClaimResult>> {
    // Interrupteur coupé (PC115) : rien n'est exigé automatiquement. Reste permis ce qu'une personne demande explicitement
    // (`manual`), et la reprise d'une telle demande : sans elle, une demande interrompue bloquerait l'écriture de tout le monde.
    const acc = await access(userId, kind, ref);
    if (!acc) return fail(403, 'forbidden');
    const version = await currentVersion(prisma, kind, ref);
    if (version === null || !(await holdsCurrent(userId, kind, ref, version))) return fail(403, 'forbidden');

    // Échéance passée : un compte non migré tirerait une clé qu'il ne pourrait pas recevoir.
    if ((await excludedFromNewKeys(prisma, [userId])).size > 0) return fail(403, 'v5_required');

    let rotation = await prisma.e2eeKeyRotation.findUnique({ where: { kind_ref_fromVersion: { kind, ref, fromVersion: version } } });
    if (!rotation) {
        if (!manual || !(await canRotateManually(userId, kind, ref, acc.perm))) return fail(404, 'no_rotation');
        const orgId = await orgOf(kind, ref);
        if (!orgId) return fail(403, 'forbidden');
        await prisma.e2eeKeyRotation.createMany({ data: [{ kind, ref, orgId, fromVersion: version, reason: 'manual' }], skipDuplicates: true });
        rotation = await prisma.e2eeKeyRotation.findUnique({ where: { kind_ref_fromVersion: { kind, ref, fromVersion: version } } });
        if (!rotation) return fail(404, 'no_rotation');
    }
    if (rotation.completedAt) return fail(404, 'no_rotation');
    if (rotation.reason !== 'manual' && (!rotationEnabled() || rotation.reason === 'pq_upgrade')
        && manual && (await canRotateManually(userId, kind, ref, acc.perm))) {
        // La ligne existe déjà (une seule par version) : la demande explicite la reprend à son compte.
        await prisma.e2eeKeyRotation.updateMany({ where: { id: rotation.id, completedAt: null }, data: { reason: 'manual' } });
        rotation = { ...rotation, reason: 'manual' };
    }
    if (!rotationEnabled() && rotation.reason !== 'manual') return fail(404, 'no_rotation');
    if (rotation.reason === 'pq_upgrade' && !migrationDeadlinePassed()) {
        // Un membre en v4 est arrivé depuis la demande : la nouvelle clé lui serait scellée en RSA. Demande retirée ; le
        // planificateur la refera quand tout le monde sera en v5, ou à l'échéance.
        const ids = await withCurrentAccess(prisma, kind, ref, await holders(prisma, kind, ref, version));
        if ((await prisma.user.count({ where: { id: { in: ids }, e2eeV5At: null } })) > 0) {
            await prisma.e2eeKeyRotation.deleteMany({ where: { id: rotation.id, reason: 'pq_upgrade', completedAt: null } });
            return fail(404, 'no_rotation');
        }
    }

    const expires = new Date(now.getTime() + CLAIM_TTL_MS);
    const taken = await prisma.e2eeKeyRotation.updateMany({
        where: { id: rotation.id, completedAt: null, OR: [{ claimExpiresAt: null }, { claimExpiresAt: { lt: now } }] },
        data: { claimedBy: userId, claimEpoch: { increment: 1 }, claimExpiresAt: expires },
    });
    if (taken.count !== 1) {
        const holder = await prisma.e2eeKeyRotation.findUnique({ where: { id: rotation.id }, select: { claimExpiresAt: true } });
        const wait = holder?.claimExpiresAt ? Math.max(1, Math.ceil((holder.claimExpiresAt.getTime() - now.getTime()) / 1000)) : 1;
        return fail(409, 'rotation_claimed', wait);
    }
    const mine = await prisma.e2eeKeyRotation.findUnique({ where: { id: rotation.id }, select: { claimEpoch: true, claimedBy: true } });
    if (!mine || mine.claimedBy !== userId) return fail(409, 'rotation_claimed', 1);
    // Les copies des époques précédentes sont effacées à la prise, jamais mélangées.
    await prisma.e2eeKeyRotationCopy.deleteMany({ where: { rotationId: rotation.id, epoch: { lt: mine.claimEpoch } } });
    const recipients = await newKeyRecipients(prisma, kind, ref, await holders(prisma, kind, ref, version));
    return ok({
        rotationId: rotation.id,
        epoch: mine.claimEpoch,
        fromVersion: version,
        toVersion: version + 1,
        claimExpiresAt: expires.toISOString(),
        recipientCount: recipients.length,
    });
}

/** Rotation dont l'appelant tient un bail valide, avec l'époque donnée (sinon `rotation_lost`). */
async function ownedRotation(userId: string, rotationId: string, epoch: number | null, now: Date) {
    const r = await prisma.e2eeKeyRotation.findUnique({ where: { id: rotationId } });
    if (!r || r.completedAt || r.claimedBy !== userId || !r.claimExpiresAt || r.claimExpiresAt <= now) return null;
    if (epoch !== null && r.claimEpoch !== epoch) return null;
    return r;
}

export interface RecipientPage { recipients: Array<{ userId: string; publicKey: string }>; next: string | null }

export async function listRecipients(userId: string, rotationId: string, cursor: string | undefined, now = new Date()): Promise<RotationResult<RecipientPage>> {
    const r = await ownedRotation(userId, rotationId, null, now);
    if (!r) return fail(409, 'rotation_lost');
    const kind = r.kind as RotationKind;
    if (!(await access(userId, kind, r.ref))) return fail(403, 'forbidden');
    const page = await holders(prisma, kind, r.ref, r.fromVersion, cursor, PAGE_SIZE);
    // Détenteurs ∩ accès actuel (PC119) ; le curseur avance sur les détenteurs bruts.
    const ids = await newKeyRecipients(prisma, kind, r.ref, page);
    const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, publicKey: true } });
    const keys = new Map(users.map((u) => [u.id, u.publicKey]));
    const recipients = ids.flatMap((id) => { const k = keys.get(id); return k ? [{ userId: id, publicKey: k }] : []; });
    return ok({ recipients, next: page.length === PAGE_SIZE ? page[page.length - 1]! : null });
}

export interface CopyInput { userId: string; encryptedKey: string }

export async function stageCopies(userId: string, rotationId: string, epoch: number, copies: CopyInput[], now = new Date()): Promise<RotationResult<{ staged: number }>> {
    if (!Number.isSafeInteger(epoch) || copies.length < 1 || copies.length > PAGE_SIZE) return fail(400, 'invalid_body');
    if (copies.some((c) => !c.userId || c.userId.length > 128 || c.encryptedKey.length === 0 || c.encryptedKey.length > MAX_ENCRYPTED_KEY_CHARS)) return fail(400, 'invalid_body');
    if (new Set(copies.map((c) => c.userId)).size !== copies.length) return fail(400, 'invalid_body');
    const r = await ownedRotation(userId, rotationId, epoch, now);
    if (!r) return fail(409, 'rotation_lost');
    await prisma.$transaction([
        prisma.e2eeKeyRotationCopy.deleteMany({ where: { rotationId, userId: { in: copies.map((c) => c.userId) } } }),
        prisma.e2eeKeyRotationCopy.createMany({ data: copies.map((c) => ({ rotationId, epoch, userId: c.userId, encryptedKey: c.encryptedKey })) }),
    ]);
    // Chaque dépôt renouvelle le bail ; conditionné à la même époque (un bail repris entre-temps n'est pas renouvelé).
    const renewed = await prisma.e2eeKeyRotation.updateMany({
        where: { id: rotationId, claimedBy: userId, claimEpoch: epoch, completedAt: null },
        data: { claimExpiresAt: new Date(now.getTime() + CLAIM_TTL_MS) },
    });
    if (renewed.count !== 1) return fail(409, 'rotation_lost');
    return ok({ staged: copies.length });
}

// ---------------------------------------------------------------------------
// Commit (14 §4.4)
// ---------------------------------------------------------------------------

export interface CommitInput { epoch: number; commitment: unknown; signature: unknown; chain: unknown }

class CommitAbort extends Error {
    constructor(public readonly failure: RotationFailure) { super(failure.error); }
}

/** Délai de la transaction du commit : jusqu'à 1 000 copies et l'attente d'un verrou de ligne. */
const COMMIT_TX_TIMEOUT_MS = 20_000;

export async function commitRotation(userId: string, rotationId: string, input: CommitInput, now = new Date()): Promise<RotationResult<{ version: number }>> {
    const { commitment, signature, chain, epoch } = input;
    if (!Number.isSafeInteger(epoch)) return fail(400, 'invalid_body');
    if (typeof commitment !== 'string' || commitment.length === 0 || commitment.length > 200) return fail(400, 'invalid_body');
    if (typeof signature !== 'string' || signature.length === 0 || signature.length > SIGNATURE_B64_MAX) return fail(400, 'invalid_body');
    if (typeof chain !== 'string' || !CHAIN_PATTERN.test(chain)) return fail(400, 'invalid_body');

    let committed: { kind: RotationKind; ref: string; version: number } | null = null;
    try {
        committed = await prisma.$transaction(async (tx) => {
            const r = await tx.e2eeKeyRotation.findUnique({ where: { id: rotationId } });
            if (!r) throw new CommitAbort(fail(409, 'rotation_lost'));
            const kind = r.kind as RotationKind;
            const next = r.fromVersion + 1;

            // PC118 : le verrou de la ressource D'ABORD. Salon : compare-and-set de la version (count = 1 exigé), qui
            // verrouille la ligne ; un retrait ou une écriture concurrents attendent la fin de ce commit, ou l'ont précédé
            // et sont visibles dans les relectures qui suivent. Espace : l'époque est incrémentée, puis la version relue.
            if (kind === 'thread') {
                const cas = await tx.thread.updateMany({ where: { id: r.ref, keyVersion: r.fromVersion }, data: { keyVersion: next } });
                if (cas.count !== 1) throw new CommitAbort(fail(409, 'rotation_lost'));
            } else {
                const bumped = await tx.workSpace.updateMany({ where: { id: r.ref }, data: { keyEpoch: { increment: 1 } } });
                if (bumped.count !== 1 || (await currentVersion(tx, 'space', r.ref)) !== r.fromVersion) throw new CommitAbort(fail(409, 'rotation_lost'));
            }

            // Bail et époque valides : la complétion est atomique (updateMany conditionné), un commit tardif échoue.
            const done = await tx.e2eeKeyRotation.updateMany({
                where: { id: rotationId, claimedBy: userId, claimEpoch: epoch, completedAt: null, claimExpiresAt: { gt: now } },
                data: { completedAt: now },
            });
            if (done.count !== 1) throw new CommitAbort(fail(409, 'rotation_lost'));

            // Destinataires relus SOUS la transaction, après le verrou : détenteurs ∩ accès actuel (PC119). Un retiré pendant
            // la préparation n'est plus détenteur ni membre : sa copie préparée est écartée.
            const members = await newKeyRecipients(tx, kind, r.ref, await holders(tx, kind, r.ref, r.fromVersion));
            const users = await tx.user.findMany({ where: { id: { in: members } }, select: { id: true, publicKey: true } });
            const withoutPublicKey = users.filter((u) => !u.publicKey).map((u) => u.id);
            const staged = await tx.e2eeKeyRotationCopy.findMany({ where: { rotationId, epoch }, select: { userId: true, encryptedKey: true } });
            const plan = commitPlan({ members, withoutPublicKey, copies: staged.map((s) => s.userId) });
            if (!plan.ok) throw new CommitAbort(fail(400, plan.error));
            const sealed = new Map(staged.map((s) => [s.userId, s.encryptedKey]));
            const data = plan.written.map((uid) => ({ userId: uid, encryptedKey: sealed.get(uid)!, pq: isPqSealed(sealed.get(uid)) }));

            if (kind === 'thread') {
                // Index de recherche chiffré sous une version antérieure : illisible avec la nouvelle clé, les clients
                // réindexent (lot R7). Même transaction que le changement de version.
                await deleteStaleIndexForThread(tx, r.ref, next);
                await tx.threadKey.deleteMany({ where: { threadId: r.ref } });
                await tx.threadKey.createMany({ data: data.map((d) => ({ threadId: r.ref, ...d, version: next, creatorId: userId, commitment, signature })) });
            } else {
                await tx.workspaceKey.createMany({ data: data.map((d) => ({ workspaceId: r.ref, ...d, version: next, creatorId: userId, commitment, signature })) });
                await tx.workspaceKey.deleteMany({ where: { workspaceId: r.ref, version: r.fromVersion } });
            }
            await tx.e2eeKeyChainLink.create({ data: { kind, ref: r.ref, version: next, chain, createdBy: userId } });
            await tx.e2eeKeyRotationCopy.deleteMany({ where: { rotationId } });
            return { kind, ref: r.ref, version: next };
        }, { timeout: COMMIT_TX_TIMEOUT_MS });
    } catch (e) {
        if (e instanceof CommitAbort) return e.failure;
        // Maillon déjà présent (unicité) : un autre commit a eu lieu, ce bail est perdu.
        if ((e as { code?: string })?.code === 'P2002') return fail(409, 'rotation_lost');
        throw e;
    }
    if (committed.kind === 'thread') io.to(`thread:${committed.ref}`).emit('thread:key-rotated', { threadId: committed.ref, version: committed.version });
    else io.to(`space:${committed.ref}`).emit('space:key-rotated', { spaceId: committed.ref, version: committed.version });
    // Tableaux blancs du space/salon : nouvelle session, donc nouvelle clé de session (board/boardHub.ts).
    renewBoardKeys(committed.kind === 'thread' ? 'thread' : 'space', committed.ref);
    return ok({ version: committed.version });
}

// ---------------------------------------------------------------------------
// Lecture : chaîne et file des rotations en attente (14 §5.1)
// ---------------------------------------------------------------------------

export interface ChainPage { links: Array<{ version: number; chain: string }>; next: number | null }

export async function listChain(userId: string, kind: RotationKind, ref: string, from: number | undefined, limit: number): Promise<RotationResult<ChainPage>> {
    if (!(await access(userId, kind, ref))) return fail(403, 'forbidden');
    const current = await currentVersion(prisma, kind, ref);
    if (current === null || !(await holdsCurrent(userId, kind, ref, current))) return fail(403, 'forbidden');
    const top = Math.min(from ?? current, current);
    const rows = await prisma.e2eeKeyChainLink.findMany({
        where: { kind, ref, version: { lte: top } },
        orderBy: { version: 'desc' },
        take: limit,
        select: { version: true, chain: true },
    });
    const last = rows[rows.length - 1];
    return ok({ links: rows, next: rows.length === limit && last && last.version > 2 ? last.version - 1 : null });
}

export async function listPending(userId: string, orgId: string): Promise<RotationResult<{ pending: Array<{ kind: RotationKind; ref: string; fromVersion: number; background?: true }> }>> {
    const member = await prisma.orgMember.findUnique({ where: { organizationId_userId: { organizationId: orgId, userId } }, select: { id: true } });
    if (!member) return fail(403, 'forbidden');
    if (!rotationEnabled() || (await excludedFromNewKeys(prisma, [userId])).size > 0) return ok({ pending: [] });
    const rows = await prisma.e2eeKeyRotation.findMany({
        where: { orgId, completedAt: null },
        orderBy: { requiredAt: 'asc' },
        take: MAX_PENDING_LIST,
        select: { kind: true, ref: true, fromVersion: true, reason: true },
    });
    const threads = rows.filter((r) => r.kind === 'thread');
    const spaces = rows.filter((r) => r.kind === 'space');
    const [tk, sk] = await Promise.all([
        prisma.threadKey.findMany({ where: { userId, threadId: { in: threads.map((r) => r.ref) } }, select: { threadId: true, version: true } }),
        prisma.workspaceKey.findMany({ where: { userId, workspaceId: { in: spaces.map((r) => r.ref) } }, select: { workspaceId: true, version: true } }),
    ]);
    const held = new Set([...tk.map((k) => `thread:${k.threadId}:${k.version}`), ...sk.map((k) => `space:${k.workspaceId}:${k.version}`)]);
    return ok({
        pending: rows
            .filter((r) => held.has(`${r.kind}:${r.ref}:${r.fromVersion}`))
            // `background` : passage au post-quantique, sans urgence (l'app étale son travail).
            .map((r) => ({ kind: r.kind as RotationKind, ref: r.ref, fromVersion: r.fromVersion, ...(r.reason === 'pq_upgrade' ? { background: true as const } : {}) })),
    });
}

/** Suppression d'un salon ou d'un espace : ses rotations, copies et maillons (pas de @relation, 14 §9). */
export async function purgeRotationRows(kind: RotationKind, ref: string): Promise<void> {
    const rotations = await prisma.e2eeKeyRotation.findMany({ where: { kind, ref }, select: { id: true } });
    await prisma.$transaction([
        prisma.e2eeKeyRotationCopy.deleteMany({ where: { rotationId: { in: rotations.map((r) => r.id) } } }),
        prisma.e2eeKeyRotation.deleteMany({ where: { kind, ref } }),
        prisma.e2eeKeyChainLink.deleteMany({ where: { kind, ref } }),
    ]);
}
