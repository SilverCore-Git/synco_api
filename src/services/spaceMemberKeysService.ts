import type { PermissionResult } from '@/utils/getPermission.js';
import { fail, ok, type ServiceResult } from '@/services/ai/serviceResult.js';

/**
 * Clés publiques des membres d'un espace : logique de `GET /api/spaces/:spaceId/members-keys`
 * (routes/spaces.ts), partagée avec le canal du runtime Synco AI
 * (`GET /api/runtime/v1/e2ee/members/keys?spaceId=`, synco_ai_runtime/docs/plan/04 §4.3, L03d, Q23 b),
 * pour qu'un salon d'espace créé par le runtime soit scellé pour tous les membres de l'espace.
 *
 * Contrôles et messages : ceux de la route HTTP historique (inchangés). Le canal ajoute AVANT ses
 * propres contrôles de périmètre (espace de l'org de l'autorisation, utilisateur membre de l'espace).
 * Base et permissions injectables et chargées PARESSEUSEMENT : le module s'importe sans DATABASE_URL.
 */

type Db = typeof import('@/lib/prisma.js')['prisma'];

export interface SpaceMemberKeysDeps {
    db(): Promise<Db>;
    getPermission(userId: string, target: { spaceId: string }): Promise<PermissionResult | null>;
}

export const defaultSpaceMemberKeysDeps: SpaceMemberKeysDeps = {
    async db() {
        return (await import('@/lib/prisma.js')).prisma;
    },
    async getPermission(userId, target) {
        return (await import('@/utils/getPermission.js')).default(userId, target);
    },
};

export interface SpaceMemberKey {
    id: string;
    publicKey: string | null;
    publicSignKey: string | null;
}

export async function listSpaceMemberKeys(
    userId: string,
    spaceId: string,
    deps: SpaceMemberKeysDeps = defaultSpaceMemberKeysDeps,
): Promise<ServiceResult<SpaceMemberKey[]>> {
    const perm = await deps.getPermission(userId, { spaceId });
    if (!perm) return fail(403, 'Unauthorized');

    const db = await deps.db();
    const workspace = await db.workSpace.findFirst({ where: { id: spaceId }, select: { membersId: true } });
    if (!workspace) return fail(404, 'Workspace not found');

    const users = await db.user.findMany({
        where: { id: { in: workspace.membersId } },
        select: { id: true, publicKey: true, publicSignKey: true },
    });
    return ok(users.map((u) => ({ id: u.id, publicKey: u.publicKey ?? null, publicSignKey: u.publicSignKey ?? null })));
}
