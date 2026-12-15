import type { Db } from '@/services/aiRuntime/conversationDeps.js';

/**
 * Cycle de vie des tableaux blancs personnels : aucun `@relation` vers `User` ni `Organization` (comme la mémoire IA),
 * donc des suppressions EXPLICITES, testées, au départ de l'org, à la suppression du compte et de l'org.
 */
type WhiteboardDb = Pick<Db, 'whiteboard' | 'whiteboardKey'>;

/** Départ ou expulsion (`revokeOrgMembership`, dans sa transaction) : ses tableaux et sa clé dans CETTE org. */
export async function deleteWhiteboardsOf(db: WhiteboardDb, orgId: string, userId: string): Promise<void> {
    await db.whiteboard.deleteMany({ where: { orgId, userId } });
    await db.whiteboardKey.deleteMany({ where: { orgId, userId } });
}

/** Suppression du compte : ses tableaux et ses clés dans toutes ses orgs. */
export async function deleteWhiteboardsOfUser(db: WhiteboardDb, userId: string): Promise<void> {
    await db.whiteboard.deleteMany({ where: { userId } });
    await db.whiteboardKey.deleteMany({ where: { userId } });
}
