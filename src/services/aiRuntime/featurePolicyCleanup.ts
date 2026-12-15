import type { Db } from './conversationDeps.js';

/**
 * Suppression d'une organisation avec ses politiques des fonctionnalités IA (07 §10 : ces modèles n'ont aucun
 * `@relation` vers `Organization`, la cascade ne les atteint pas). Une seule transaction : l'org et ses lignes
 * partent ensemble ou pas du tout. Le journal (`AiFeaturePolicyEvent`) suit sa purge à 1 an (PC48).
 */
export async function deleteOrganizationWithPolicies(orgId: string): Promise<void> {
    const { prisma } = await import('@/lib/prisma.js');
    await prisma.$transaction([
        prisma.aiFeaturePolicy.deleteMany({ where: { orgId } }),
        prisma.aiFeaturePolicyMember.deleteMany({ where: { orgId } }),
        prisma.aiFeatureOptIn.deleteMany({ where: { orgId } }),
        // Mémoire de l'agent (L17-mem-api, 15 §4.6) : sans @relation vers Organization, comme les politiques.
        prisma.aiMemoryEntry.deleteMany({ where: { orgId } }),
        prisma.aiMemoryKey.deleteMany({ where: { orgId } }),
        prisma.aiMemoryCounter.deleteMany({ where: { orgId } }),
        // L17-model+byok (07 §13, §14 : sans @relation vers Organization)
        prisma.aiPersonalProvider.deleteMany({ where: { orgId } }),
        prisma.aiModelGrant.deleteMany({ where: { orgId } }),
        // Tableaux blancs personnels (sans @relation vers Organization, comme la mémoire)
        prisma.whiteboard.deleteMany({ where: { orgId } }),
        prisma.whiteboardKey.deleteMany({ where: { orgId } }),
        prisma.organization.delete({ where: { id: orgId } }),
    ]);
}

/**
 * Lignes de politique d'une personne (07 §10 : sans `@relation` vers `User` ni `Organization`, aucune cascade ne les
 * atteint). Sans `orgId` : toutes les orgs (suppression du compte, RGPD) ; avec : cette org (expulsion).
 */
export async function deleteUserPolicyRows(
    db: Pick<Db, 'aiFeaturePolicyMember' | 'aiFeatureOptIn'>,
    userId: string,
    orgId?: string,
): Promise<void> {
    const where = orgId ? { orgId, userId } : { userId };
    await db.aiFeaturePolicyMember.deleteMany({ where });
    await db.aiFeatureOptIn.deleteMany({ where });
}
