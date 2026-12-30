import { LRUCache } from 'lru-cache';
import { isKeyUpgrade } from './runtimeFormats.js';
import type { PermissionResult } from '@/utils/getPermission.js';

/**
 * Accès aux données du lot L02 (registre des runtimes, second verrou, présence), derrière des
 * interfaces étroites : les services et routeurs reçoivent un `RuntimeStore` injectable, les tests
 * le remplacent par une implémentation en mémoire (pas de base dans les tests unitaires).
 *
 * L'implémentation par défaut charge `@/lib/prisma.js` et `getPermission` PARESSEUSEMENT : ces
 * modules ouvrent une connexion (et lèvent sans DATABASE_URL) dès leur import, or les routeurs de
 * la refonte sont importés par index.ts et par aiRuntimeMounts.test.ts.
 *
 * Règle maison : uniquement le query builder Prisma, jamais de SQL brut ; exclusivités par colonne
 * `@unique` nullable et `updateMany` conditionné.
 */

export interface RuntimeAuthRow {
    id: string;
    orgId: string;
    status: string;
    sigPublicKey: string;
}

export interface RuntimeRecord extends RuntimeAuthRow {
    url: string;
    kexPublicKey: string;
    cskPublicKey: string;
    fingerprint: string;
    certificate: unknown;
    certSerial: number;
    pairedById: string;
    pairedAt: Date;
    registeredAt: Date | null;
    lastSeenAt: Date | null;
    softwareVersion: string | null;
}

export interface OrgAiState {
    /** `features` contient `ai` et `activeModules.ai === true`. */
    aiEnabled: boolean;
    banned: boolean;
    /** `activeModules.aiConfig` tel que stocké. */
    aiConfig: unknown;
}

export interface AuthorizationRow {
    id: string;
    userId: string;
    orgId: string;
    sessionId: string;
    runtimeId: string;
    delegationId: string;
    expiresAt: Date;
    revokedAt: Date | null;
}

export interface DelegationRow {
    id: string;
    runtimeId: string;
    orgId: string;
    userId: string;
    status: string;
    expiresAt: Date;
    /** Mandat v2 (03 §4.1) : absent ou `1` = `plan` (échec fermé). */
    mandateVersion?: number;
    mode?: string;
}

export interface SessionRow {
    id: string;
    userId: string;
    orgId: string;
    regime: string | null;
    runtimeId: string | null;
}

/** Données d'un appairage validé (certificat de 01 §6.2). */
export interface PairingInput {
    runtimeId: string;
    orgId: string;
    url: string;
    sigPublicKey: string;
    kexPublicKey: string;
    cskPublicKey: string;
    fingerprint: string;
    certificate: Record<string, unknown>;
    certSerial: number;
    pairedById: string;
}

export type PairingResult =
    | { ok: true; recertified: boolean }
    | { ok: false; code: 'runtime_exists' | 'runtime_already_paired' | 'runtime_id_conflict' };

export interface UnpairResult {
    runtimeId: string;
    orgId: string;
    /** Conversations repassées en régime local : (sessionId, userId). */
    sessions: Array<{ sessionId: string; userId: string }>;
}

export interface RuntimeStore {
    findRuntime(runtimeId: string): Promise<RuntimeRecord | null>;
    findActiveRuntimeForOrg(orgId: string): Promise<RuntimeRecord | null>;
    findOrgAiState(orgId: string): Promise<OrgAiState | null>;
    findAuthorization(authId: string): Promise<AuthorizationRow | null>;
    findActiveAuthorizationForSession(sessionId: string): Promise<AuthorizationRow | null>;
    findDelegation(delegationId: string): Promise<DelegationRow | null>;
    findSession(sessionId: string): Promise<SessionRow | null>;
    getPermission(userId: string, orgId: string): Promise<PermissionResult | null>;
    /** Compte banni de la plateforme (`User.bannedAt`, 00 §6 Q17). Un compte absent n'est membre de rien (getPermission). */
    isUserBanned(userId: string): Promise<boolean>;
    pairRuntime(input: PairingInput): Promise<PairingResult>;
    /** Transaction complète de 01 §9. null si aucun runtime actif ne correspond. */
    unpairRuntime(runtimeId: string, revokedById: string | null, expectedOrgId?: string): Promise<UnpairResult | null>;
    markRegistered(runtimeId: string, softwareVersion: string | null): Promise<void>;
    touchLastSeen(runtimeId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Implémentation Prisma
// ---------------------------------------------------------------------------

type PrismaClientLike = (typeof import('@/lib/prisma.js'))['prisma'];

let prismaPromise: Promise<PrismaClientLike> | undefined;
const db = (): Promise<PrismaClientLike> => {
    prismaPromise ??= import('@/lib/prisma.js').then(m => m.prisma);
    return prismaPromise;
};

const runtimeSelect = {
    id: true, orgId: true, status: true, sigPublicKey: true, url: true, kexPublicKey: true, cskPublicKey: true,
    fingerprint: true, certificate: true, certSerial: true, pairedById: true, pairedAt: true, registeredAt: true,
    lastSeenAt: true, softwareVersion: true,
} as const;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** État IA d'une org, mis en cache 5 s (lu à chaque requête du canal, 50 / s par runtime). */
const orgAiStateCache = new LRUCache<string, OrgAiState>({ max: 5000, ttl: 5000 });

export function invalidateOrgAiState(orgId: string): void {
    orgAiStateCache.delete(orgId);
}

/**
 * `findRuntime` est lu à CHAQUE requête signée, avant tout plafond : cache court (5 s, absence
 * comprise) pour qu'une requête ne coûte pas une lecture en base. Invalidé ici à l'appairage, à la
 * recertification et au désappairage ; ailleurs (autre instance) le TTL borne le retard.
 */
const NO_RUNTIME = Symbol('no-runtime');
const runtimeCache = new LRUCache<string, RuntimeRecord | typeof NO_RUNTIME>({ max: 10_000, ttl: 5000 });

export function invalidateRuntimeCache(runtimeId: string): void {
    runtimeCache.delete(runtimeId);
}

/** Erreur Prisma d'unicité (P2002) : course perdue sur `activeOrgId` ou sur l'id. */
const isUniqueViolation = (e: unknown): boolean => isRecord(e) && e.code === 'P2002';

export const prismaRuntimeStore: RuntimeStore = {
    async findRuntime(runtimeId) {
        const hit = runtimeCache.get(runtimeId);
        if (hit !== undefined) return hit === NO_RUNTIME ? null : hit;
        const row = await (await db()).aiRuntime.findUnique({ where: { id: runtimeId }, select: runtimeSelect });
        runtimeCache.set(runtimeId, row ?? NO_RUNTIME);
        return row;
    },

    async findActiveRuntimeForOrg(orgId) {
        return (await db()).aiRuntime.findUnique({ where: { activeOrgId: orgId }, select: runtimeSelect });
    },

    async findOrgAiState(orgId) {
        const hit = orgAiStateCache.get(orgId);
        if (hit) return hit;
        const org = await (await db()).organization.findUnique({
            where: { id: orgId },
            select: { features: true, activeModules: true, bannedAt: true },
        });
        if (!org) return null;
        const features = Array.isArray(org.features) ? org.features : [];
        const modules = isRecord(org.activeModules) ? org.activeModules : {};
        const state: OrgAiState = {
            aiEnabled: features.includes('ai') && modules.ai === true,
            banned: org.bannedAt !== null,
            aiConfig: modules.aiConfig,
        };
        orgAiStateCache.set(orgId, state);
        return state;
    },

    async findAuthorization(authId) {
        return (await db()).aiSessionAuthorization.findUnique({
            where: { id: authId },
            select: { id: true, userId: true, orgId: true, sessionId: true, runtimeId: true, delegationId: true, expiresAt: true, revokedAt: true },
        });
    },

    async findActiveAuthorizationForSession(sessionId) {
        return (await db()).aiSessionAuthorization.findUnique({
            where: { activeSessionId: sessionId },
            select: { id: true, userId: true, orgId: true, sessionId: true, runtimeId: true, delegationId: true, expiresAt: true, revokedAt: true },
        });
    },

    async findDelegation(delegationId) {
        return (await db()).aiRuntimeDelegation.findUnique({
            where: { id: delegationId },
            select: { id: true, runtimeId: true, orgId: true, userId: true, status: true, expiresAt: true, mandateVersion: true, mode: true },
        });
    },

    async findSession(sessionId) {
        return (await db()).aiChatSession.findUnique({
            where: { id: sessionId },
            select: { id: true, userId: true, orgId: true, regime: true, runtimeId: true },
        });
    },

    async getPermission(userId, orgId) {
        const { default: getPermission } = await import('@/utils/getPermission.js');
        return getPermission(userId, { orgId });
    },

    async isUserBanned(userId) {
        // Même source que banMiddleware (cache de 15 s, invalidé par le bannissement dans admin.ts).
        // Chargé paresseusement : banService importe Prisma dès son import.
        const { getBanState } = await import('@/services/banService.js');
        return (await getBanState(userId)).banned;
    },

    async pairRuntime(input) {
        invalidateRuntimeCache(input.runtimeId);
        try {
            return await pairRuntimeUncached(input);
        } finally {
            invalidateRuntimeCache(input.runtimeId);
        }
    },

    async unpairRuntime(runtimeId, revokedById, expectedOrgId) {
        try {
            return await unpairRuntimeUncached(runtimeId, revokedById, expectedOrgId);
        } finally {
            invalidateRuntimeCache(runtimeId);
        }
    },

    async markRegistered(runtimeId, softwareVersion) {
        const prisma = await db();
        const now = new Date();
        await prisma.aiRuntime.updateMany({ where: { id: runtimeId, status: 'active', registeredAt: null }, data: { registeredAt: now } });
        await prisma.aiRuntime.updateMany({
            where: { id: runtimeId, status: 'active' },
            data: { lastSeenAt: now, ...(softwareVersion !== null && { softwareVersion }) },
        });
        invalidateRuntimeCache(runtimeId);
    },

    async touchLastSeen(runtimeId) {
        await (await db()).aiRuntime.updateMany({ where: { id: runtimeId, status: 'active' }, data: { lastSeenAt: new Date() } });
    },
};

async function pairRuntimeUncached(input: PairingInput): Promise<PairingResult> {
    const prisma = await db();
    const data = {
        orgId: input.orgId, activeOrgId: input.orgId, url: input.url, sigPublicKey: input.sigPublicKey,
        kexPublicKey: input.kexPublicKey, cskPublicKey: input.cskPublicKey, fingerprint: input.fingerprint,
        certificate: input.certificate as object, certSerial: input.certSerial,
    };
    try {
        const existing = await prisma.aiRuntime.findUnique({ where: { id: input.runtimeId }, select: runtimeSelect });
        const active = await prisma.aiRuntime.findUnique({ where: { activeOrgId: input.orgId }, select: runtimeSelect });

        if (active) {
            // Recertification (01 §6.2) : même runtime, mêmes clés, serial plus grand (ex. nouvelle URL) ;
            // ou mise à niveau des clés v1 → v2 (D38) : même runtimeId et même `sig`.
            const sameKeys = active.id === input.runtimeId && active.sigPublicKey === input.sigPublicKey
                && active.kexPublicKey === input.kexPublicKey && active.cskPublicKey === input.cskPublicKey;
            const upgrade = active.id === input.runtimeId && isKeyUpgrade(active, input);
            if ((!sameKeys && !upgrade) || input.certSerial <= active.certSerial) return { ok: false, code: 'runtime_exists' };
            const w = await prisma.aiRuntime.updateMany({
                where: { id: active.id, status: 'active', activeOrgId: input.orgId, certSerial: active.certSerial },
                data: {
                    url: input.url, certificate: input.certificate as object, certSerial: input.certSerial,
                    ...(upgrade && { kexPublicKey: input.kexPublicKey, cskPublicKey: input.cskPublicKey, fingerprint: input.fingerprint }),
                },
            });
            return w.count === 1 ? { ok: true, recertified: true } : { ok: false, code: 'runtime_exists' };
        }

        if (existing) {
            if (existing.status === 'active') return { ok: false, code: 'runtime_already_paired' };
        // Un runtime désappairé ne revient qu'avec la MÊME org et les MÊMES clés (01 §9 : il garde ses
        // clés). Autre org ou autres clés → nouveau runtimeId obligatoire (reset-keys) : on ne
        // rattache jamais l'historique d'une ligne à une autre org ni à une autre identité.
        const sameIdentity = existing.sigPublicKey === input.sigPublicKey
            && ((existing.kexPublicKey === input.kexPublicKey && existing.cskPublicKey === input.cskPublicKey) || isKeyUpgrade(existing, input));
        if (existing.orgId !== input.orgId || !sameIdentity) {
            return { ok: false, code: 'runtime_id_conflict' };
        }
            // Runtime désappairé qui revient (mêmes runtimeId, 01 §9) : on réutilise la ligne. Ses
            // anciennes délégations et autorisations restent révoquées.
            const w = await prisma.aiRuntime.updateMany({
                where: {
                id: input.runtimeId, status: 'revoked', orgId: input.orgId, sigPublicKey: input.sigPublicKey,
                // Clés lues (celles de la ligne) : une mise à niveau v1 → v2 les remplace par `data`.
                kexPublicKey: existing.kexPublicKey, cskPublicKey: existing.cskPublicKey,
            },
                data: {
                    ...data, status: 'active', pairedById: input.pairedById, pairedAt: new Date(),
                    registeredAt: null, lastSeenAt: null, softwareVersion: null, revokedAt: null, revokedById: null,
                },
            });
            return w.count === 1 ? { ok: true, recertified: false } : { ok: false, code: 'runtime_already_paired' };
        }

        await prisma.aiRuntime.create({ data: { id: input.runtimeId, ...data, pairedById: input.pairedById } });
        return { ok: true, recertified: false };
    } catch (e) {
        if (isUniqueViolation(e)) return { ok: false, code: 'runtime_exists' };
        throw e;
    }
}

async function unpairRuntimeUncached(runtimeId: string, revokedById: string | null, expectedOrgId?: string): Promise<UnpairResult | null> {
    const prisma = await db();
    const now = new Date();
    return prisma.$transaction(async (tx) => {
        const runtime = await tx.aiRuntime.findUnique({ where: { id: runtimeId }, select: { id: true, orgId: true, status: true } });
        if (!runtime || runtime.status !== 'active' || (expectedOrgId !== undefined && runtime.orgId !== expectedOrgId)) return null;

        // 1. Runtime révoqué ; activeOrgId libéré (un nouvel appairage devient possible).
        const w = await tx.aiRuntime.updateMany({
            where: { id: runtimeId, status: 'active' },
            data: { status: 'revoked', revokedAt: now, revokedById, activeOrgId: null },
        });
        if (w.count !== 1) return null;

        // 2. Délégations et autorisations révoquées.
        await tx.aiRuntimeDelegation.updateMany({
            where: { runtimeId, status: 'active' },
            data: { status: 'revoked', revokedReason: 'runtime_unpaired', revokedAt: now, activeKey: null },
        });
        await tx.aiSessionAuthorization.updateMany({
            where: { runtimeId, revokedAt: null },
            data: { revokedAt: now, revokedReason: 'runtime_unpaired', activeSessionId: null },
        });
        // TOUTES les entrées (thread, space, conv) des délégations du runtime sont purgées : rien de
        // chiffré pour ce runtime ne survit au désappairage (08 §3 étape 2, relecture I3).
        await tx.aiRuntimeDelegationEntry.deleteMany({ where: { delegation: { runtimeId } } });

        // Conversations en régime runtime → régime local, statut idle, bail clos (08 §3).
        const sessions = await tx.aiChatSession.findMany({
            where: { runtimeId, regime: 'runtime' },
            select: { id: true, userId: true, status: true },
        });
        if (sessions.length) {
            await tx.aiChatSession.updateMany({
                where: { id: { in: sessions.map(s => s.id) } },
                data: { regime: 'client', status: 'idle', runtimeId: null, leaseHolder: null, leaseExpiresAt: null, statusChangedAt: now },
            });
            await tx.aiChatSessionEvent.createMany({
                data: sessions.map(s => ({
                    sessionId: s.id, type: 'switch_to_local', actor: 'api', fromState: s.status, toState: 'idle', code: 'runtime_unpaired',
                })),
            });
        }
        return { runtimeId, orgId: runtime.orgId, sessions: sessions.map(s => ({ sessionId: s.id, userId: s.userId })) };
    });
}
