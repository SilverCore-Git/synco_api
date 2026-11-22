import type { Db } from './conversationDeps.js';
import { errorTag } from './conversationResult.js';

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

/**
 * Version tolérante pour la suppression d'un compte : n'échoue jamais (le compte est déjà supprimé chez Keycloak).
 * TODO(L03h-db-push) : l'orchestrateur met `deleteUserPolicyRows` dans la transaction de suppression après
 * `prisma db push` ; le try/catch hors transaction n'existe que parce que les tables ne sont pas encore en base.
 */
export async function deleteUserPolicyRowsSafely(userId: string, db?: Pick<Db, 'aiFeaturePolicyMember' | 'aiFeatureOptIn'>): Promise<boolean> {
    try {
        const target = db ?? (await import('@/lib/prisma.js')).prisma;
        await deleteUserPolicyRows(target, userId);
        return true;
    } catch (error) {
        console.error('[aiRuntime] politiques IA du compte non supprimées:', errorTag(error));
        return false;
    }
}
