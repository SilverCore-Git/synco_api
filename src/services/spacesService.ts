import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import parsePrismaWorkSpace from '@/utils/parsePrismaWorkSpace.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

export interface CreateSpaceMetaInput {
    name: string;
    logo?: string;
    membersId?: string[];
}

/** Crée un WorkSpace (métadonnées + catégories par défaut) — ne crée aucun salon à l'intérieur. */
export async function createSpaceMeta(userId: string, orgId: string, input: CreateSpaceMetaInput): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm || !perm.permissions['SPACE_CREATE']) {
        return fail(403, 'Forbidden: you do not have permission to create workspaces');
    }

    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) return fail(404, 'Organization not found');

    const membersId = input.membersId || [];

    const workspace = await prisma.workSpace.create({
        data: {
            orgId,
            name: input.name,
            ownerId: userId,
            membersId,
            logo: input.logo || '',
            categories: {
                create: [
                    { name: 'Salons textuels', index: 0, ownerId: userId, membersId },
                    { name: 'Salons vocaux', index: 1, ownerId: userId, membersId }
                ]
            }
        },
        include: { categories: true }
    });

    return ok(parsePrismaWorkSpace(workspace));
}

export interface UpdateSpaceMetaInput {
    name?: string;
    logo?: string;
}

export async function updateSpaceMeta(userId: string, spaceId: string, input: UpdateSpaceMetaInput): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { spaceId });
    if (!perm || (perm.role !== 'OWNER' && perm.permissions['SPACE_MANAGE'] !== 'ALLOW')) {
        return fail(403, 'Forbidden: you do not have permission to update this workspace');
    }

    const workspace = await prisma.workSpace.update({
        where: { id: spaceId },
        data: {
            ...(input.name && { name: input.name }),
            ...(input.logo && { logo: input.logo }),
        },
        include: {
            categories: { orderBy: { index: 'asc' } },
            threads: {
                where: { OR: [{ isPrivate: false }, { membersId: { has: userId } }] },
                orderBy: { index: 'asc' },
            },
        },
    });

    return ok(parsePrismaWorkSpace(workspace));
}
