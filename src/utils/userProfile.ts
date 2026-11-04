import { z } from 'zod';

/**
 * Profil professionnel personnalisable d'un utilisateur.
 *
 * Remplace l'ancien champ libre `User.job` : l'utilisateur compose son profil
 * de blocs (postes, spécialités, projets…), chacun avec sa propre portée —
 * toutes ses organisations (`orgIds: null`) ou seulement certaines. Un
 * membre de l'org A ne doit jamais voir un bloc réservé à l'org B : il
 * apprendrait au passage que l'utilisateur en fait partie. D'où le filtrage
 * systématique par org (`profileForOrg`) avant tout envoi à un tiers ; seul
 * le propriétaire reçoit le profil complet (GET/PATCH /me).
 *
 * Stocké sérialisé en JSON dans `User.profile` (String chiffré : la
 * librairie prisma-field-encryption ne chiffre que des String).
 *
 * `User.job` reste en base comme « titre » dénormalisé : poste principal
 * parmi les blocs visibles partout, pour les surfaces sans contexte d'org
 * (messages privés, SAV). Dans une org, le titre est recalculé sur les blocs
 * visibles dans cette org.
 */

const MAX_TEXT = 120;
const MAX_LONG_TEXT = 500;

const text = (max = MAX_TEXT) => z.string().trim().min(1).max(max);
const optionalText = (max = MAX_TEXT) => z.string().trim().max(max)
  .transform((v) => (v ? v : undefined)).optional();

// Uniquement http(s) : la valeur finit dans un href côté client, un
// `javascript:` y serait exécuté au clic.
const httpUrl = z.string().trim().max(500).url().refine((v) => /^https?:\/\//i.test(v), {
  message: 'URL http(s) attendue',
});

const itemId = z.string().min(1).max(64);

export const SKILL_LEVELS = ['notions', 'confirme', 'expert'] as const;
export const LANGUAGE_LEVELS = ['notions', 'professionnel', 'courant', 'natif'] as const;

const positionItem = z.object({
  id: itemId,
  title: text(),
  team: optionalText(),
  since: z.string().regex(/^\d{4}(-\d{2})?$/).optional(),
  primary: z.boolean().optional(),
});

const skillItem = z.object({
  id: itemId,
  label: text(60),
  level: z.enum(SKILL_LEVELS).optional(),
});

const projectItem = z.object({
  id: itemId,
  name: text(),
  role: optionalText(),
  description: optionalText(MAX_LONG_TEXT),
  url: z.union([httpUrl, z.literal('')]).optional().transform((v) => (v ? v : undefined)),
});

const languageItem = z.object({
  id: itemId,
  label: text(60),
  level: z.enum(LANGUAGE_LEVELS).optional(),
});

const linkItem = z.object({
  id: itemId,
  label: text(60),
  url: httpUrl,
  // Nom d'icône Bootstrap Icons sans préfixe (« github »). Format strict :
  // la valeur finit dans un attribut class côté client.
  icon: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
});

const customItem = z.object({
  id: itemId,
  label: text(60),
  value: text(MAX_LONG_TEXT),
});

const blockBase = {
  id: itemId,
  title: optionalText(60),
  // null = visible dans toutes les organisations de l'utilisateur.
  orgIds: z.array(z.string().min(1).max(64)).max(50).nullable(),
};

const MAX_ITEMS = 30;

export const profileBlockSchema = z.discriminatedUnion('type', [
  z.object({ ...blockBase, type: z.literal('positions'), items: z.array(positionItem).max(MAX_ITEMS) }),
  z.object({ ...blockBase, type: z.literal('skills'), items: z.array(skillItem).max(MAX_ITEMS) }),
  z.object({ ...blockBase, type: z.literal('projects'), items: z.array(projectItem).max(MAX_ITEMS) }),
  z.object({ ...blockBase, type: z.literal('languages'), items: z.array(languageItem).max(MAX_ITEMS) }),
  z.object({ ...blockBase, type: z.literal('links'), items: z.array(linkItem).max(MAX_ITEMS) }),
  z.object({ ...blockBase, type: z.literal('custom'), items: z.array(customItem).max(MAX_ITEMS) }),
]);

export const userProfileSchema = z.object({
  version: z.literal(1),
  blocks: z.array(profileBlockSchema).max(20),
});

export type ProfileBlock = z.infer<typeof profileBlockSchema>;
export type UserProfile = z.infer<typeof userProfileSchema>;

const EMPTY_PROFILE: UserProfile = { version: 1, blocks: [] };

/**
 * Relit le profil stocké. Un compte sans profil mais avec un ancien `job`
 * reçoit à la volée un bloc « Poste » visible partout : rien n'est perdu
 * à la migration, et rien n'est écrit en base tant que l'utilisateur
 * n'enregistre pas.
 */
export function parseStoredProfile(raw: string | null | undefined, legacyJob?: string | null): UserProfile {
  if (raw) {
    try {
      const parsed = userProfileSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // Profil illisible : on retombe sur l'ancien poste plutôt que de
      // faire échouer le chargement de l'org entière.
    }
  }
  const job = legacyJob?.trim();
  if (!job) return { ...EMPTY_PROFILE, blocks: [] };
  return {
    version: 1,
    blocks: [{
      id: 'legacy-job',
      type: 'positions',
      orgIds: null,
      items: [{ id: 'legacy-job-0', title: job.slice(0, MAX_TEXT), primary: true }],
    }],
  };
}

/**
 * Blocs visibles depuis les orgs du lecteur. Les portées sont réduites à
 * ces orgs : un bloc partagé entre A et B, lu depuis A, ne doit pas révéler
 * l'identifiant de B.
 */
export function profileForOrgs(profile: UserProfile, orgIds: string[]): UserProfile {
  const viewer = new Set(orgIds);
  return {
    version: 1,
    blocks: profile.blocks.flatMap((b) => {
      if (b.orgIds === null) return [b];
      const shared = b.orgIds.filter((id) => viewer.has(id));
      return shared.length ? [{ ...b, orgIds: shared }] : [];
    }),
  };
}

/**
 * Blocs visibles depuis `orgId`. `orgId = null` : seulement les blocs
 * visibles partout (surfaces sans org — messages privés, SAV).
 */
export function profileForOrg(profile: UserProfile, orgId: string | null): UserProfile {
  return profileForOrgs(profile, orgId === null ? [] : [orgId]);
}

/** Poste principal (ou à défaut le premier poste) parmi les blocs donnés. */
export function profileHeadline(profile: UserProfile): string | null {
  const positions = profile.blocks.flatMap((b) => (b.type === 'positions' ? b.items : []));
  const main = positions.find((p) => p.primary) ?? positions[0];
  return main?.title ?? null;
}

/**
 * Ne garde dans les portées que les organisations dont l'utilisateur est
 * membre, et retire les blocs vides. Un bloc dont toutes les orgs ont été
 * retirées reste visible nulle part : il n'est pas promu à « partout ».
 */
export function sanitizeProfile(profile: UserProfile, memberOrgIds: string[]): UserProfile {
  const allowed = new Set(memberOrgIds);
  return {
    version: 1,
    blocks: profile.blocks
      .filter((b) => b.items.length > 0)
      .map((b) => ({ ...b, orgIds: b.orgIds === null ? null : [...new Set(b.orgIds)].filter((id) => allowed.has(id)) })),
  };
}

/** Champs de profil d'un utilisateur tels que les voit un membre de `orgId`. */
export function publicProfileFields(user: { profile?: string | null; job?: string | null }, orgId: string | null) {
  const visible = profileForOrg(parseStoredProfile(user.profile, user.job), orgId);
  return {
    profile: visible,
    job: profileHeadline(visible),
  };
}
