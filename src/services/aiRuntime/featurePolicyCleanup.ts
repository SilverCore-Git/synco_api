import { prisma } from '@/lib/prisma.js';

/**
 * Suppression d'une organisation avec ses politiques des fonctionnalités IA (07 §10 : ces modèles n'ont aucun
 * `@relation` vers `Organization`, la cascade ne les atteint pas). Une seule transaction : l'org et ses lignes
 * partent ensemble ou pas du tout. Le journal (`AiFeaturePolicyEvent`) suit sa purge à 1 an (PC48).
 */
export async function deleteOrganizationWithPolicies(orgId: string): Promise<void> {
    await prisma.$transaction([
        prisma.aiFeaturePolicy.deleteMany({ where: { orgId } }),
        prisma.aiFeaturePolicyMember.deleteMany({ where: { orgId } }),
        prisma.aiFeatureOptIn.deleteMany({ where: { orgId } }),
        prisma.organization.delete({ where: { id: orgId } }),
    ]);
}
