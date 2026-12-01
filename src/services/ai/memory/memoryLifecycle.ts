import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';

/**
 * Cycle de vie de la mémoire (15 §4.6, 07 §12) : aucun `@relation` vers `User` ni `Organization`, donc des suppressions
 * EXPLICITES (testées) au départ de l'org, à la suppression du compte et de l'org, et la purge à 1 an.
 */

type MemoryDb = Pick<Db, 'aiMemoryEntry' | 'aiMemoryKey'>;

/** Départ ou expulsion d'une org (`revokeOrgMembership`, dans sa transaction) : souvenirs et clé de la personne dans CETTE org. */
export async function deleteMemoryOf(db: MemoryDb, orgId: string, userId: string): Promise<void> {
    await db.aiMemoryEntry.deleteMany({ where: { orgId, userId } });
    await db.aiMemoryKey.deleteMany({ where: { orgId, userId } });
}

/** Suppression du compte : souvenirs et clés de la personne dans TOUTES ses orgs. */
export async function deleteMemoryOfUser(db: MemoryDb, userId: string): Promise<void> {
    await db.aiMemoryEntry.deleteMany({ where: { userId } });
    await db.aiMemoryKey.deleteMany({ where: { userId } });
}

/** Suppression de l'org : tous les souvenirs et toutes les clés de l'org. */
export async function deleteMemoryOfOrg(db: MemoryDb, orgId: string): Promise<void> {
    await db.aiMemoryEntry.deleteMany({ where: { orgId } });
    await db.aiMemoryKey.deleteMany({ where: { orgId } });
}

/**
 * Retire l'entrée `memory` des délégations ACTIVES de la personne dans l'org (« Tout effacer ») et prévient le runtime
 * (`delegation.entries_removed`, comme le retrait d'un salon, 03 §8). Les délégations closes sont vidées par leur purge.
 */
export async function removeMemoryDelegationEntries(ctx: ServiceCtx, userId: string, orgId: string): Promise<void> {
    const delegations = await ctx.db.aiRuntimeDelegation.findMany({
        where: { userId, orgId, status: 'active' },
        select: { id: true, runtimeId: true },
    });
    for (const d of delegations) {
        const where = { delegationId: d.id, kind: 'memory', ref: userId };
        const gone = await ctx.db.aiRuntimeDelegationEntry.findMany({ where, select: { kind: true, ref: true, version: true } });
        if (!gone.length) continue;
        await ctx.db.aiRuntimeDelegationEntry.deleteMany({ where });
        await ctx.deps.notifyRuntime(d.runtimeId, {
            type: 'delegation.entries_removed',
            delegationId: d.id,
            entries: gone.map((g) => ({ kind: 'memory' as const, ref: g.ref, version: g.version })),
        });
    }
}
