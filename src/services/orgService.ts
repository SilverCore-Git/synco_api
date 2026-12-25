import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { publicProfileFields } from '@/utils/userProfile.js';
import { applyAiConfigUpdate, AiConfigError, type NormalizedAiConfig } from '@/services/ai/orgAiConfig.js';
import { pruneAlwaysGrants } from '@/services/ai/modelGrants.js';
import { withdrawDisallowedKinds } from '@/services/ai/personalProviders.js';
import { ORG_MEMBER_LIMIT } from '@/config/orgLimits.js';
import { svcFail, svcOk } from '@/services/roleService.js';
import { OFFICE_MODULE, clampOfficeModule } from '@/middleware/officeModule.js';

/**
 * Organisation : lecture et modification, partagées par `routes/orgs.ts`, `routes/users.ts` et les outils
 * de l'agent (`services/ai/tools/members.ts`, L15d). Les outils ne touchent ni à la configuration IA ni aux
 * modules (EX-5), ni à la création / suppression d'org (EX-6) : ils n'appellent que ce qui est borné ici.
 */

/**
 * `PATCH /api/orgs/:orgId` : nom, logo et modules. La configuration IA (`activeModules.aiConfig`) exige en
 * plus ORG_AI. Les outils de l'agent n'appellent cette fonction qu'avec `name` et `logo`. La vue complète de
 * l'org, la diffusion temps réel des modules et la révocation des délégations IA restent à la charge de la route.
 */
export async function updateOrganization(
  userId: string,
  orgId: string,
  input: { name?: string; logo?: string; activeModules?: Record<string, any> },
) {
  const { name, logo, activeModules } = input;

  const perm = await getPermission(userId, { orgId });
  if (!perm) return svcFail(403, 'Unauthorized');
  if (!perm.isOwner && !perm.permissions['ORG_GENERAL']) return svcFail(403, 'Unauthorized');

  let aiKeysUpdate: { aiProviderKeys: string | null; webSearchKeys: string | null; transcriptionKeys: string | null; clearLegacyKey: boolean } | undefined = undefined;
  let writtenAiConfig: NormalizedAiConfig | undefined = undefined;

  if (activeModules && activeModules.aiConfig) {
    // ORG_AI figurait au registre mais n'était évaluée nulle part : la config IA — clé API comprise — était
    // modifiable avec ORG_GENERAL seul (même classe que P8).
    if (!perm.isOwner && !perm.permissions['ORG_AI']) {
      return svcFail(403, 'Forbidden: permission ORG_AI requise pour configurer Synco IA');
    }

    // Plusieurs providers peuvent être activés en même temps, chacun avec sa propre clé : les clés vont dans
    // une colonne chiffrée dédiée, jamais dans activeModules (lisible par tous les membres).
    const stored = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { activeModules: true, aiApiKey: true, aiProviderKeys: true, webSearchKeys: true, transcriptionKeys: true },
    });
    let update: ReturnType<typeof applyAiConfigUpdate>;
    try {
      update = applyAiConfigUpdate(activeModules.aiConfig, {
        activeModulesAiConfig: (stored?.activeModules as any)?.aiConfig,
        aiApiKey: stored?.aiApiKey,
        aiProviderKeys: stored?.aiProviderKeys,
        webSearchKeys: stored?.webSearchKeys,
        transcriptionKeys: stored?.transcriptionKeys,
      });
    } catch (e) {
      if (e instanceof AiConfigError) return svcFail(400, e.message, e.code ? { code: e.code } : {});
      throw e;
    }
    activeModules.aiConfig = update.storedConfig;
    writtenAiConfig = update.normalized;
    aiKeysUpdate = {
      aiProviderKeys: update.providerKeysJson, webSearchKeys: update.webSearchKeysJson,
      transcriptionKeys: update.transcriptionKeysJson, clearLegacyKey: !!stored?.aiApiKey,
    };
  }

  const currentOrg = await prisma.organization.findUnique({ where: { id: orgId } });
  const features = (currentOrg?.features as string[]) || [];

  // Fusion côté serveur (relecture m5) : une clé absente de la requête garde sa valeur. Changer les modules
  // (`ORG_GENERAL`) n'efface donc plus `aiConfig` et n'oblige pas à le renvoyer (ce qui exigerait `ORG_AI`).
  if (activeModules && !('aiConfig' in activeModules)) {
    const stored = currentOrg?.activeModules;
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [k, v] of Object.entries(stored as Record<string, unknown>)) if (!(k in activeModules)) activeModules[k] = v;
    }
  }

  if (activeModules) {
    if (!features.includes('todo')) activeModules.todo = false;
    if (!features.includes('files')) activeModules.files = false;
    if (!features.includes('ai')) activeModules.ai = false;
    if (!features.includes('agenda')) activeModules.agenda = false;
    if (!features.includes('whiteboard')) activeModules.whiteboard = false;
    activeModules[OFFICE_MODULE] = clampOfficeModule(features, activeModules);
  }

  // PC151 : les accords « toujours autoriser » dont le fournisseur est désactivé ou le modèle retiré de la liste sont
  // effacés dans la MÊME transaction que l'écriture d'aiConfig (aucune fenêtre où l'accord serait encore servi).
  const org = await prisma.$transaction(async (tx) => {
    const updated = await tx.organization.update({
      where: { id: orgId },
      data: {
        ...(name && { name }),
        ...(logo && { logo }),
        ...(activeModules && { activeModules }),
        ...(aiKeysUpdate && {
          aiProviderKeys: aiKeysUpdate.aiProviderKeys,
          webSearchKeys: aiKeysUpdate.webSearchKeys,
          transcriptionKeys: aiKeysUpdate.transcriptionKeys,
          ...(aiKeysUpdate.clearLegacyKey && { aiApiKey: null }),
        }),
      },
      select: { id: true, name: true, logo: true },
    });
    if (writtenAiConfig) {
      await pruneAlwaysGrants(tx, orgId, writtenAiConfig);
      // m5 : un type retiré des types permis efface les clés de ses lignes (PC145).
      await withdrawDisallowedKinds(tx, new Date(), orgId, writtenAiConfig);
    }
    return updated;
  });

  return svcOk(org);
}

/** `GET /api/users/me/organizations` : les organisations de l'appelant. */
export async function listMyOrganizations(userId: string) {
  const userWithOrgs = await prisma.user.findUnique({
    where: { id: userId },
    include: { orgMembers: { include: { organization: true } } },
  });
  if (!userWithOrgs) return svcFail(404, 'User not found');

  return svcOk(userWithOrgs.orgMembers.map(membership => ({
    id: membership.organization.id,
    name: membership.organization.name,
    logo: membership.organization.logo,
    role: membership.role,
    memberCount: membership.organization.memberCount,
  })));
}

/** Résumé borné de l'org courante pour l'agent : ni membres, ni configuration IA, ni clés. */
export async function getOrgSummary(userId: string, orgId: string) {
  const perm = await getPermission(userId, { orgId });
  if (!perm) return svcFail(403, 'Forbidden');
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true, name: true, logo: true, ownerId: true, features: true, activeModules: true, createdAt: true },
  });
  if (!org) return svcFail(404, 'Organization not found');
  const memberCount = await prisma.orgMember.count({ where: { organizationId: orgId } });
  // Seuls les interrupteurs de modules (booléens) : `aiConfig` et tout objet de configuration restent hors résultat.
  const modules = Object.fromEntries(
    Object.entries((org.activeModules ?? {}) as Record<string, unknown>).filter(([, v]) => typeof v === 'boolean'),
  );
  return svcOk({
    id: org.id,
    name: org.name,
    logo: org.logo,
    isOwner: org.ownerId === userId,
    memberCount,
    memberLimit: ORG_MEMBER_LIMIT,
    features: org.features,
    modules,
    createdAt: org.createdAt,
  });
}

export const MEMBERS_PAGE_MAX = 100;
export const MEMBERS_PAGE_DEFAULT = 50;

export interface MemberListInput { query?: string; roleId?: string; after?: string; limit?: number }

/**
 * Membres de l'org par pages triées par identifiant d'appartenance (orgs de 1 000 membres : jamais la liste
 * entière). `query` cherche dans le nom et le pseudo, colonnes chiffrées : filtre en mémoire sur au plus
 * `ORG_MEMBER_LIMIT` lignes, puis pagination.
 */
export async function listMembersPage(userId: string, orgId: string, input: MemberListInput = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!perm) return svcFail(403, "Vous n'êtes pas membre de cette organisation.");

  const limit = Math.min(Math.max(input.limit ?? MEMBERS_PAGE_DEFAULT, 1), MEMBERS_PAGE_MAX);
  const needle = input.query?.trim().toLowerCase();
  const where = {
    organizationId: orgId,
    ...(input.roleId ? { memberRoles: { some: { roleId: input.roleId } } } : {}),
  };
  const select = { id: true, user: { select: { id: true, name: true, pseudo: true, avatarUrl: true } } } as const;
  const cursor = input.after ? { cursor: { id: input.after }, skip: 1 } : {};

  let rows: Array<{ id: string; user: { id: string; name: string; pseudo: string | null; avatarUrl: string | null } }>;
  let next: string | null;
  if (needle) {
    const all = await prisma.orgMember.findMany({ where, select, orderBy: { id: 'asc' }, take: ORG_MEMBER_LIMIT, ...cursor });
    const hits = all.filter(m => m.user.name.toLowerCase().includes(needle) || (m.user.pseudo ?? '').toLowerCase().includes(needle));
    rows = hits.slice(0, limit);
    next = hits.length > limit ? rows[rows.length - 1]!.id : null;
  } else {
    const page = await prisma.orgMember.findMany({ where, select, orderBy: { id: 'asc' }, take: limit + 1, ...cursor });
    rows = page.slice(0, limit);
    next = page.length > limit ? rows[rows.length - 1]!.id : null;
  }
  return svcOk({
    members: rows.map(m => ({ id: m.user.id, name: m.user.name, pseudo: m.user.pseudo, avatarUrl: m.user.avatarUrl, cursor: m.id })),
    next,
  });
}

/** Profil d'un membre de l'org : blocs de profil visibles dans cette org et rôles ; jamais l'e-mail. */
export async function getMemberProfile(userId: string, orgId: string, targetUserId: string) {
  const perm = await getPermission(userId, { orgId });
  if (!perm) return svcFail(403, "Vous n'êtes pas membre de cette organisation.");
  const member = await prisma.orgMember.findUnique({
    where: { organizationId_userId: { organizationId: orgId, userId: targetUserId } },
    select: {
      memberRoles: { select: { role: { select: { id: true, name: true } } } },
      user: { select: { id: true, name: true, pseudo: true, avatarUrl: true, job: true, profile: true, description: true } },
    },
  });
  if (!member) return svcFail(404, "Ce membre n'existe pas dans cette organisation.");
  const { profile, job, ...user } = member.user;
  return svcOk({ ...user, ...publicProfileFields({ profile, job }, orgId), roles: member.memberRoles.map(mr => mr.role) });
}
