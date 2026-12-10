import { prisma } from '../../lib/prisma.js';
import { readOrgRuntimePolicy } from '../aiRuntime/runtimePolicy.js';

/** Outils que l'org a mis en `deny` (politique du mode runtime). Illisible ou absente : aucun. */
export async function loadDeniedTools(orgId: string): Promise<ReadonlySet<string>> {
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { activeModules: true } });
    const modules = (org?.activeModules ?? {}) as Record<string, unknown>;
    const policy = readOrgRuntimePolicy(modules.aiConfig);
    return new Set(Object.entries(policy.toolPolicy).filter(([, v]) => v === 'deny').map(([k]) => k));
}
