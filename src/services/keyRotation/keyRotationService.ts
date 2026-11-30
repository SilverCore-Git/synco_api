import { prisma } from '@/lib/prisma.js';
import { io } from '@/websocket/ws.js';
import { requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { CHAIN_PATTERN, commitPlan, parseKeyVersion, writeVerdict } from '@/services/keyRotation/logic.js';

/**
 * Rotation des clés de salon et d'espace après un retrait (synco_ai_runtime/docs/plan/14 §4–§5).
 *
 * L'API ne voit jamais une clé : elle tient la rotation EXIGÉE, le bail de l'appareil qui renouvelle, les copies
 * scellées préparées et le maillon `skc1`, qu'elle ne peut ni ouvrir ni vérifier. Aucune requête brute : le bail
 * est un `updateMany` conditionné (règle maison).
 */

export type RotationKind = 'thread' | 'space';
export type RotationReason = 'member_removed' | 'space_removed' | 'member_left' | 'account_deleted' | 'manual';

/** Bail de rotation : 120 s, renouvelé à chaque dépôt de copies (14 §4.3). */
export const CLAIM_TTL_MS = 120_000;
/** Destinataires par page (14 §4.4) et copies par requête. */
export const PAGE_SIZE = 500;
export const MAX_ENCRYPTED_KEY_CHARS = 4096;
export const MAX_PENDING_LIST = 5000;

/** Interrupteur serveur (D3 : tant que la version minimale de l'app n'est pas relevée, aucune rotation n'est exigée). */
export function rotationEnabled(): boolean {
    return process.env.E2EE_KEY_ROTATION === 'on';
}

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

/** Client Prisma ou client de transaction : seul `e2eeKeyRotation.createMany` est utilisé. */
type RotationWriter = Pick<typeof prisma, 'e2eeKeyRotation'>;

/**
 * Requête (non attendue) qui crée les rotations exigées : unique par `(kind, ref, fromVersion)`, un second retrait avant
 * le commit ne crée rien de plus (`skipDuplicates`). À placer DANS la transaction du retrait. Interrupteur coupé : aucune
 * écriture (`null`).
 */
export function requireRotationsOp(db: RotationWriter, reqs: RotationRequirement[]) {
    if (!rotationEnabled() || reqs.length === 0) return null;
    return db.e2eeKeyRotation.createMany({ data: reqs, skipDuplicates: true });
}

/** Salons de `threadIds` dont un des `userIds` détenait une copie : une rotation par salon, à `Thread.keyVersion`. */
export async function threadRequirements(threadIds: string[], userIds: string[], reason: RotationReason): Promise<RotationRequirement[]> {
    if (!rotationEnabled() || threadIds.length === 0 || userIds.length === 0) return [];
    const held = await prisma.threadKey.findMany({
        where: { threadId: { in: threadIds }, userId: { in: userIds } },
        select: { threadId: true },
        distinct: ['threadId'],
    });
    if (held.length === 0) return [];
    const threads = await prisma.thread.findMany({
        where: { id: { in: held.map((h) => h.threadId) } },
        select: { id: true, keyVersion: true, organizationId: true, workspace: { select: { orgId: true } } },
    });
    return threads.flatMap((t) => {
        const orgId = t.organizationId ?? t.workspace?.orgId;
        return orgId ? [{ kind: 'thread' as const, ref: t.id, orgId, fromVersion: t.keyVersion, reason }] : [];
    });
}

/** Espaces de `spaceIds` dont un des `userIds` détenait une copie : une rotation par espace, à la version la plus haute. */
export async function spaceRequirements(spaceIds: string[], userIds: string[], reason: RotationReason): Promise<RotationRequirement[]> {
    if (!rotationEnabled() || spaceIds.length === 0 || userIds.length === 0) return [];
    const held = await prisma.workspaceKey.findMany({
        where: { workspaceId: { in: spaceIds }, userId: { in: userIds } },
        select: { workspaceId: true },
        distinct: ['workspaceId'],
    });
    const out: RotationRequirement[] = [];
    for (const { workspaceId } of held) {
        const [top, space] = await Promise.all([
            prisma.workspaceKey.aggregate({ where: { workspaceId }, _max: { version: true } }),
            prisma.workSpace.findUnique({ where: { id: workspaceId }, select: { orgId: true } }),
        ]);
        if (space && top._max.version) out.push({ kind: 'space', ref: workspaceId, orgId: space.orgId, fromVersion: top._max.version, reason });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Garde d'écriture (14 §4.2)
// ---------------------------------------------------------------------------

export type WriteGuard = { ok: true; version: number } | { ok: false; status: 400 | 409; error: 'invalid_body' | 'key_rotation_required' | 'key_rotated' };

/** Version courante d'un salon et rotation exigée non commitée. */
async function threadState(threadId: string): Promise<{ current: number; pending: boolean } | null> {
    const t = await prisma.thread.findUnique({ where: { id: threadId }, select: { keyVersion: true } });
    if (!t) return null;
    const pending = await prisma.e2eeKeyRotation.findFirst({
        where: { kind: 'thread', ref: threadId, fromVersion: t.keyVersion, completedAt: null },
        select: { id: true },
    });
    return { current: t.keyVersion, pending: pending !== null };
}

/** Écriture sous la clé d'un salon : message, pièce jointe, ajout de membres, appel chiffré. `keyVersion` brut du client. */
export async function guardThreadWrite(threadId: string, keyVersion: unknown): Promise<WriteGuard> {
    const state = await threadState(threadId);
    if (!state) return { ok: true, version: 1 };
    const verdict = writeVerdict({ ...state, keyVersion });
    if (verdict !== 'ok') return { ok: false, status: verdict === 'invalid_body' ? 400 : 409, error: verdict };
    return { ok: true, version: state.current };
}

/** Écriture sous la clé d'un espace (fichier ou dossier chiffré par `resolveFileKek`). */
export async function guardSpaceWrite(spaceId: string, keyVersion: unknown): Promise<WriteGuard> {
    const top = await prisma.workspaceKey.aggregate({ where: { workspaceId: spaceId }, _max: { version: true } });
    // Espace sans aucune copie de clé (jamais initialisée) : rien à renouveler, la règle ne s'applique pas encore.
    if (top._max.version === null) {
        const parsed = parseKeyVersion(keyVersion);
        return parsed.ok ? { ok: true, version: parsed.version ?? 1 } : { ok: false, status: 400, error: 'invalid_body' };
    }
    const current = top._max.version;
    const pending = await prisma.e2eeKeyRotation.findFirst({
        where: { kind: 'space', ref: spaceId, fromVersion: current, completedAt: null },
        select: { id: true },
    });
    const verdict = writeVerdict({ current, pending: pending !== null, keyVersion });
    if (verdict !== 'ok') return { ok: false, status: verdict === 'invalid_body' ? 400 : 409, error: verdict };
    return { ok: true, version: current };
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
async function currentVersion(kind: RotationKind, ref: string): Promise<number | null> {
    if (kind === 'thread') return (await prisma.thread.findUnique({ where: { id: ref }, select: { keyVersion: true } }))?.keyVersion ?? null;
    const top = await prisma.workspaceKey.aggregate({ where: { workspaceId: ref }, _max: { version: true } });
    return top._max.version;
}

/** L'appelant détient-il la copie de la version courante ? */
async function holdsCurrent(userId: string, kind: RotationKind, ref: string, version: number): Promise<boolean> {
    const row = kind === 'thread'
        ? await prisma.threadKey.findUnique({ where: { threadId_userId: { threadId: ref, userId } }, select: { version: true } })
        : await prisma.workspaceKey.findUnique({ where: { workspaceId_userId_version: { workspaceId: ref, userId, version } }, select: { id: true } });
    if (!row) return false;
    return kind === 'thread' ? (row as { version: number }).version === version : true;
}

/** Détenteurs actuels de la clé courante (membres qui la détiennent encore), triés, paginés. */
async function holders(kind: RotationKind, ref: string, version: number, after?: string, take?: number): Promise<string[]> {
    const rows = kind === 'thread'
        ? await prisma.threadKey.findMany({ where: { threadId: ref, version, ...(after ? { userId: { gt: after } } : {}) }, select: { userId: true }, orderBy: { userId: 'asc' }, ...(take ? { take } : {}) })
        : await prisma.workspaceKey.findMany({ where: { workspaceId: ref, version, ...(after ? { userId: { gt: after } } : {}) }, select: { userId: true }, orderBy: { userId: 'asc' }, ...(take ? { take } : {}) });
    return rows.map((r) => r.userId);
}

async function holderCount(kind: RotationKind, ref: string, version: number): Promise<number> {
    return kind === 'thread'
        ? prisma.threadKey.count({ where: { threadId: ref, version } })
        : prisma.workspaceKey.count({ where: { workspaceId: ref, version } });
}

async function canRotateManually(userId: string, kind: RotationKind, ref: string, perm: { isOwner: boolean; permissions: Record<string, boolean> }): Promise<boolean> {
    if (perm.isOwner) return true;
    if (kind === 'space') return Boolean(perm.permissions['SPACE_MANAGE']);
    const t = await prisma.thread.findUnique({ where: { id: ref }, select: { ownerId: true, isPrivate: true } });
    return Boolean(t && t.isPrivate && (t.ownerId === userId || perm.permissions['THREAD_MANAGE']));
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
    const acc = await access(userId, kind, ref);
    if (!acc) return fail(403, 'forbidden');
    const version = await currentVersion(kind, ref);
    if (version === null || !(await holdsCurrent(userId, kind, ref, version))) return fail(403, 'forbidden');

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
    return ok({
        rotationId: rotation.id,
        epoch: mine.claimEpoch,
        fromVersion: version,
        toVersion: version + 1,
        claimExpiresAt: expires.toISOString(),
        recipientCount: await holderCount(kind, ref, version),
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
    const ids = await holders(kind, r.ref, r.fromVersion, cursor, PAGE_SIZE);
    const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, publicKey: true } });
    const keys = new Map(users.map((u) => [u.id, u.publicKey]));
    const recipients = ids.flatMap((id) => { const k = keys.get(id); return k ? [{ userId: id, publicKey: k }] : []; });
    return ok({ recipients, next: ids.length === PAGE_SIZE ? ids[ids.length - 1]! : null });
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

export async function commitRotation(userId: string, rotationId: string, input: CommitInput, now = new Date()): Promise<RotationResult<{ version: number }>> {
    const { commitment, signature, chain, epoch } = input;
    if (!Number.isSafeInteger(epoch)) return fail(400, 'invalid_body');
    if (typeof commitment !== 'string' || commitment.length === 0 || commitment.length > 200) return fail(400, 'invalid_body');
    if (typeof signature !== 'string' || signature.length === 0 || signature.length > 200) return fail(400, 'invalid_body');
    if (typeof chain !== 'string' || !CHAIN_PATTERN.test(chain)) return fail(400, 'invalid_body');

    let committed: { kind: RotationKind; ref: string; version: number } | null = null;
    try {
        committed = await prisma.$transaction(async (tx) => {
            // Bail et époque valides : la complétion est atomique (updateMany conditionné), un commit tardif échoue.
            const done = await tx.e2eeKeyRotation.updateMany({
                where: { id: rotationId, claimedBy: userId, claimEpoch: epoch, completedAt: null, claimExpiresAt: { gt: now } },
                data: { completedAt: now },
            });
            if (done.count !== 1) throw new CommitAbort(fail(409, 'rotation_lost'));
            const r = await tx.e2eeKeyRotation.findUniqueOrThrow({ where: { id: rotationId } });
            const kind = r.kind as RotationKind;
            const next = r.fromVersion + 1;

            // Membres relus SOUS la transaction : un retiré pendant la préparation n'est plus détenteur.
            const holderRows = kind === 'thread'
                ? await tx.threadKey.findMany({ where: { threadId: r.ref, version: r.fromVersion }, select: { userId: true } })
                : await tx.workspaceKey.findMany({ where: { workspaceId: r.ref, version: r.fromVersion }, select: { userId: true } });
            const members = holderRows.map((h) => h.userId);
            const users = await tx.user.findMany({ where: { id: { in: members } }, select: { id: true, publicKey: true } });
            const withoutPublicKey = users.filter((u) => !u.publicKey).map((u) => u.id);
            const staged = await tx.e2eeKeyRotationCopy.findMany({ where: { rotationId, epoch }, select: { userId: true, encryptedKey: true } });
            const plan = commitPlan({ members, withoutPublicKey, copies: staged.map((s) => s.userId) });
            if (!plan.ok) throw new CommitAbort(fail(400, plan.error));
            const sealed = new Map(staged.map((s) => [s.userId, s.encryptedKey]));
            const data = plan.written.map((uid) => ({ userId: uid, encryptedKey: sealed.get(uid)! }));

            if (kind === 'thread') {
                await tx.threadKey.deleteMany({ where: { threadId: r.ref } });
                await tx.threadKey.createMany({ data: data.map((d) => ({ threadId: r.ref, ...d, version: next, creatorId: userId, commitment, signature })) });
                await tx.thread.update({ where: { id: r.ref }, data: { keyVersion: next } });
            } else {
                await tx.workspaceKey.createMany({ data: data.map((d) => ({ workspaceId: r.ref, ...d, version: next, creatorId: userId, commitment, signature })) });
                await tx.workspaceKey.deleteMany({ where: { workspaceId: r.ref, version: r.fromVersion } });
            }
            await tx.e2eeKeyChainLink.create({ data: { kind, ref: r.ref, version: next, chain, createdBy: userId } });
            await tx.e2eeKeyRotationCopy.deleteMany({ where: { rotationId } });
            return { kind, ref: r.ref, version: next };
        });
    } catch (e) {
        if (e instanceof CommitAbort) return e.failure;
        // Maillon déjà présent (unicité) : un autre commit a eu lieu, ce bail est perdu.
        if ((e as { code?: string })?.code === 'P2002') return fail(409, 'rotation_lost');
        throw e;
    }
    if (committed.kind === 'thread') io.to(`thread:${committed.ref}`).emit('thread:key-rotated', { threadId: committed.ref, version: committed.version });
    else io.to(`space:${committed.ref}`).emit('space:key-rotated', { spaceId: committed.ref, version: committed.version });
    return ok({ version: committed.version });
}

// ---------------------------------------------------------------------------
// Lecture : chaîne et file des rotations en attente (14 §5.1)
// ---------------------------------------------------------------------------

export interface ChainPage { links: Array<{ version: number; chain: string }>; next: number | null }

export async function listChain(userId: string, kind: RotationKind, ref: string, from: number | undefined, limit: number): Promise<RotationResult<ChainPage>> {
    if (!(await access(userId, kind, ref))) return fail(403, 'forbidden');
    const current = await currentVersion(kind, ref);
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

export async function listPending(userId: string, orgId: string): Promise<RotationResult<{ pending: Array<{ kind: RotationKind; ref: string; fromVersion: number }> }>> {
    const member = await prisma.orgMember.findUnique({ where: { organizationId_userId: { organizationId: orgId, userId } }, select: { id: true } });
    if (!member) return fail(403, 'forbidden');
    const rows = await prisma.e2eeKeyRotation.findMany({
        where: { orgId, completedAt: null },
        orderBy: { requiredAt: 'asc' },
        take: MAX_PENDING_LIST,
        select: { kind: true, ref: true, fromVersion: true },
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
            .map((r) => ({ kind: r.kind as RotationKind, ref: r.ref, fromVersion: r.fromVersion })),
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
