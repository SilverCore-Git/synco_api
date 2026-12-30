import type { PermissionResult } from '@/utils/getPermission.js';
import { isKeyUpgrade } from './runtimeFormats.js';
import type {
    AuthorizationRow,
    DelegationRow,
    OrgAiState,
    PairingInput,
    PairingResult,
    RuntimeRecord,
    RuntimeStore,
    SessionRow,
    UnpairResult,
} from './runtimeStore.js';

/**
 * `RuntimeStore` en mémoire, pour les tests sans base (même sémantique que l'implémentation Prisma :
 * un seul runtime actif par org, réutilisation d'une ligne révoquée, transaction de 01 §9).
 */

export interface MemorySessionRow extends SessionRow {
    status: string;
}

export interface MemoryDelegationRow extends DelegationRow {
    revokedReason?: string | null;
}

export interface MemoryAuthorizationRow extends AuthorizationRow {
    revokedReason?: string | null;
}

export class MemoryRuntimeStore implements RuntimeStore {
    runtimes = new Map<string, RuntimeRecord>();
    orgs = new Map<string, OrgAiState>();
    authorizations = new Map<string, MemoryAuthorizationRow>();
    delegations = new Map<string, MemoryDelegationRow>();
    sessions = new Map<string, MemorySessionRow>();
    /** `${userId}:${orgId}` → permission. */
    permissions = new Map<string, PermissionResult>();
    events: Array<{ sessionId: string; type: string; code: string }> = [];
    entries: Array<{ delegationId: string; kind: string; ref: string }> = [];

    addRuntime(r: Partial<RuntimeRecord> & Pick<RuntimeRecord, 'id' | 'orgId' | 'sigPublicKey'>): RuntimeRecord {
        const row: RuntimeRecord = {
            status: 'active', url: 'https://runtime.example.com', kexPublicKey: '{}', cskPublicKey: '{}', fingerprint: '0'.repeat(64),
            certificate: {}, certSerial: 1, pairedById: 'admin', pairedAt: new Date(0), registeredAt: null, lastSeenAt: null, softwareVersion: null,
            ...r,
        };
        this.runtimes.set(row.id, row);
        return row;
    }

    setMember(userId: string, orgId: string, opts: { isOwner?: boolean; permissions?: Record<string, boolean> } = {}): void {
        this.permissions.set(`${userId}:${orgId}`, {
            role: null, isOwner: opts.isOwner ?? false, canWrite: true, isTargetOwner: false,
            permissions: (opts.permissions ?? {}) as PermissionResult['permissions'],
        });
    }

    async findRuntime(runtimeId: string) {
        return this.runtimes.get(runtimeId) ?? null;
    }

    async findActiveRuntimeForOrg(orgId: string) {
        return [...this.runtimes.values()].find(r => r.status === 'active' && r.orgId === orgId) ?? null;
    }

    async findOrgAiState(orgId: string) {
        return this.orgs.get(orgId) ?? null;
    }

    async findAuthorization(authId: string) {
        return this.authorizations.get(authId) ?? null;
    }

    async findActiveAuthorizationForSession(sessionId: string) {
        return [...this.authorizations.values()].find(a => a.sessionId === sessionId && !a.revokedAt) ?? null;
    }

    async findDelegation(delegationId: string) {
        return this.delegations.get(delegationId) ?? null;
    }

    async findSession(sessionId: string) {
        return this.sessions.get(sessionId) ?? null;
    }

    async getPermission(userId: string, orgId: string) {
        return this.permissions.get(`${userId}:${orgId}`) ?? null;
    }

    /** Comptes bannis de la plateforme (`User.bannedAt`). */
    bannedUsers = new Set<string>();

    async isUserBanned(userId: string) {
        return this.bannedUsers.has(userId);
    }

    async pairRuntime(input: PairingInput): Promise<PairingResult> {
        const active = await this.findActiveRuntimeForOrg(input.orgId);
        if (active) {
            const sameKeys = active.id === input.runtimeId && active.sigPublicKey === input.sigPublicKey
                && active.kexPublicKey === input.kexPublicKey && active.cskPublicKey === input.cskPublicKey;
            const upgrade = active.id === input.runtimeId && isKeyUpgrade(active, input);
            if ((!sameKeys && !upgrade) || input.certSerial <= active.certSerial) return { ok: false, code: 'runtime_exists' };
            Object.assign(active, { url: input.url, certificate: input.certificate, certSerial: input.certSerial });
            if (upgrade) Object.assign(active, { kexPublicKey: input.kexPublicKey, cskPublicKey: input.cskPublicKey, fingerprint: input.fingerprint });
            return { ok: true, recertified: true };
        }
        const existing = this.runtimes.get(input.runtimeId);
        if (existing?.status === 'active') return { ok: false, code: 'runtime_already_paired' };
        const sameIdentity = (e: typeof existing & object) => e.sigPublicKey === input.sigPublicKey
            && ((e.kexPublicKey === input.kexPublicKey && e.cskPublicKey === input.cskPublicKey) || isKeyUpgrade(e, input));
        if (existing && (existing.orgId !== input.orgId || !sameIdentity(existing))) {
            return { ok: false, code: 'runtime_id_conflict' };
        }
        this.addRuntime({
            id: input.runtimeId, orgId: input.orgId, url: input.url, sigPublicKey: input.sigPublicKey, kexPublicKey: input.kexPublicKey,
            cskPublicKey: input.cskPublicKey, fingerprint: input.fingerprint, certificate: input.certificate, certSerial: input.certSerial,
            pairedById: input.pairedById, pairedAt: new Date(),
        });
        return { ok: true, recertified: false };
    }

    async unpairRuntime(runtimeId: string, _revokedById: string | null, expectedOrgId?: string): Promise<UnpairResult | null> {
        const runtime = this.runtimes.get(runtimeId);
        if (!runtime || runtime.status !== 'active' || (expectedOrgId !== undefined && runtime.orgId !== expectedOrgId)) return null;
        runtime.status = 'revoked';
        const now = new Date();
        for (const d of this.delegations.values()) {
            if (d.runtimeId === runtimeId && d.status === 'active') Object.assign(d, { status: 'revoked', revokedReason: 'runtime_unpaired' });
        }
        for (const a of this.authorizations.values()) {
            if (a.runtimeId === runtimeId && !a.revokedAt) Object.assign(a, { revokedAt: now, revokedReason: 'runtime_unpaired' });
        }
        const runtimeDelegations = new Set([...this.delegations.values()].filter(d => d.runtimeId === runtimeId).map(d => d.id));
        this.entries = this.entries.filter(e => !runtimeDelegations.has(e.delegationId));
        const sessions: UnpairResult['sessions'] = [];
        for (const s of this.sessions.values()) {
            if (s.runtimeId === runtimeId && s.regime === 'runtime') {
                Object.assign(s, { regime: 'client', status: 'idle', runtimeId: null });
                this.events.push({ sessionId: s.id, type: 'switch_to_local', code: 'runtime_unpaired' });
                sessions.push({ sessionId: s.id, userId: s.userId });
            }
        }
        return { runtimeId, orgId: runtime.orgId, sessions };
    }

    async markRegistered(runtimeId: string, softwareVersion: string | null) {
        const r = this.runtimes.get(runtimeId);
        if (!r) return;
        r.registeredAt ??= new Date();
        r.lastSeenAt = new Date();
        if (softwareVersion !== null) r.softwareVersion = softwareVersion;
    }

    async touchLastSeen(runtimeId: string) {
        const r = this.runtimes.get(runtimeId);
        if (r) r.lastSeenAt = new Date();
    }
}
