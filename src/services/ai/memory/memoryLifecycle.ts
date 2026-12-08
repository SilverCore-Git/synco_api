import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';

/**
 * Cycle de vie de la mémoire (15 §4.6, 07 §12) : aucun `@relation` vers `User` ni `Organization`, donc des suppressions
 * EXPLICITES (testées) au départ de l'org, à la suppression du compte et de l'org, et la purge à 1 an.
 */

type MemoryDb = Pick<Db, 'aiMemoryEntry' | 'aiMemoryKey' | 'aiMemoryCounter'>;
type MemoryUserDb = MemoryDb & Pick<Db, 'aiMemoryPreference'>;

/**
 * Départ ou expulsion d'une org (`revokeOrgMembership`, dans sa transaction) : souvenirs et clé de la personne dans CETTE
 * org. Le COMPTEUR de versions reste (aucun secret, aucun contenu) : une réinscription repart à la version suivante, et
 * une ancienne enveloppe épinglée par un appareil ne peut jamais revenir sous le même numéro.
 */
export async function deleteMemoryOf(db: MemoryDb, orgId: string, userId: string): Promise<void> {
    await db.aiMemoryEntry.deleteMany({ where: { orgId, userId } });
    await db.aiMemoryKey.deleteMany({ where: { orgId, userId } });
}

/** Suppression du compte : souvenirs, clés, compteurs et réglage de la personne dans TOUTES ses orgs. */
export async function deleteMemoryOfUser(db: MemoryUserDb, userId: string): Promise<void> {
    await db.aiMemoryEntry.deleteMany({ where: { userId } });
    await db.aiMemoryKey.deleteMany({ where: { userId } });
    await db.aiMemoryCounter.deleteMany({ where: { userId } });
    await db.aiMemoryPreference.deleteMany({ where: { userId } });
}

/** Suppression de l'org : tous les souvenirs et toutes les clés de l'org. */
export async function deleteMemoryOfOrg(db: MemoryDb, orgId: string): Promise<void> {
    await db.aiMemoryEntry.deleteMany({ where: { orgId } });
    await db.aiMemoryKey.deleteMany({ where: { orgId } });
    await db.aiMemoryCounter.deleteMany({ where: { orgId } });
}

/**
 * Retire l'entrée `memory` des délégations ACTIVES de la personne (« Tout effacer » : dans l'org ; interrupteur
 * « Utiliser ma mémoire » éteint, PC160 : dans toutes ses orgs, `orgId` absent) et prévient le runtime
 * (`delegation.entries_removed`, comme le retrait d'un salon, 03 §8). Les délégations closes sont vidées par leur purge.
 */
export async function removeMemoryDelegationEntries(ctx: ServiceCtx, userId: string, orgId?: string): Promise<void> {
    const delegations = await ctx.db.aiRuntimeDelegation.findMany({
        where: { userId, ...(orgId === undefined ? {} : { orgId }), status: 'active' },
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

/**
 * Fermeture de la politique `agent_memory` pour des personnes (15 §4, PC146) : leur entrée `memory` sort des délégations
 * ACTIVES de l'org et le runtime est prévenu. Sans `userIds`, toute l'org sauf `exceptUserIds`. Un dépôt de délégation qui
 * contiendrait encore cette entrée est refusé (`delegation_entry_forbidden`, la clé n'est plus « détenue » politique fermée).
 * Les souvenirs eux-mêmes restent (lecture et effacement par la personne) jusqu'à la purge à 1 an.
 */
export async function withdrawMemoryDelegations(
    ctx: ServiceCtx,
    orgId: string,
    scope: { userIds?: readonly string[]; exceptUserIds?: readonly string[] },
): Promise<void> {
    const userFilter = scope.userIds
        ? { userId: { in: [...scope.userIds] } }
        : scope.exceptUserIds ? { userId: { notIn: [...scope.exceptUserIds] } } : {};
    const delegations = await ctx.db.aiRuntimeDelegation.findMany({
        where: { orgId, status: 'active', ...userFilter },
        select: { id: true, userId: true, runtimeId: true },
    });
    for (let i = 0; i < delegations.length; i += 100) {
        const chunk = delegations.slice(i, i + 100);
        const byId = new Map(chunk.map((d) => [d.id, d]));
        const gone = await ctx.db.aiRuntimeDelegationEntry.findMany({
            where: { delegationId: { in: chunk.map((d) => d.id) }, kind: 'memory' },
            select: { delegationId: true, ref: true, version: true },
        });
        // Seule l'entrée `memory` du délégant lui-même (ref = userId) existe ; toute autre est ignorée.
        const own = gone.filter((g) => byId.get(g.delegationId)?.userId === g.ref);
        if (!own.length) continue;
        await ctx.db.aiRuntimeDelegationEntry.deleteMany({ where: { delegationId: { in: own.map((g) => g.delegationId) }, kind: 'memory' } });
        for (const g of own) {
            await ctx.deps.notifyRuntime(byId.get(g.delegationId)!.runtimeId, {
                type: 'delegation.entries_removed',
                delegationId: g.delegationId,
                entries: [{ kind: 'memory' as const, ref: g.ref, version: g.version }],
            });
        }
    }
}
