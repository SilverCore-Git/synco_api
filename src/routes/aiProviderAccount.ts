import { Router, type Request, type Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { getProviderApiKey } from '@/services/ai/orgAiConfig.js';
import { isAccountProvider, providerAccountStatus, type UsageDb } from '@/services/ai/providerAccount.js';

/**
 * Compte d'un fournisseur IA de l'org, pour Paramètres > Synco AI (monté sous `/api/orgs/:orgId/ai/provider-account`,
 * derrière le contrôle d'appartenance de `aiChat.ts`) :
 *
 *   GET /?provider=openai → { provider, usage: [mois en cours, mois précédent], rateLimits, rateLimitsUnsupported }
 *
 * Réservé à qui configure Synco AI (propriétaire ou ORG_AI). La clé n'est lue que pour retrouver la mesure faite avec
 * elle ; elle ne sort jamais. Aucun appel au fournisseur : tout vient du compteur de Synco et de la dernière réponse.
 */

export interface AiProviderAccountDeps {
    db?: UsageDb;
    canConfigureAi?: (userId: string, orgId: string) => Promise<boolean>;
    /** Clé de l'org pour ce fournisseur (`null` si aucune). */
    orgKey?: (orgId: string, provider: string) => Promise<string | null>;
    now?: () => Date;
}

const defaultCanConfigureAi = async (userId: string, orgId: string): Promise<boolean> => {
    const perm = await getPermission(userId, { orgId });
    return !!perm && (perm.isOwner || perm.permissions['ORG_AI'] === true);
};

const defaultOrgKey = async (orgId: string, provider: string): Promise<string | null> => {
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { activeModules: true, aiApiKey: true, aiProviderKeys: true } });
    if (!org || !isAccountProvider(provider)) return null;
    const aiConfig = (org.activeModules as { aiConfig?: unknown } | null)?.aiConfig;
    return getProviderApiKey({ activeModulesAiConfig: aiConfig, aiApiKey: org.aiApiKey, aiProviderKeys: org.aiProviderKeys }, provider) ?? null;
};

export function createAiProviderAccountRouter(deps: AiProviderAccountDeps = {}): Router {
    const router = Router({ mergeParams: true });
    const db = deps.db ?? (prisma as unknown as UsageDb);
    const canConfigureAi = deps.canConfigureAi ?? defaultCanConfigureAi;
    const orgKey = deps.orgKey ?? defaultOrgKey;
    const now = deps.now ?? (() => new Date());

    router.get('/', async (req: Request, res: Response) => {
        try {
            const orgId = String(req.params.orgId);
            if (!(await canConfigureAi(req.user!.sub, orgId))) return void res.status(403).json({ error: 'forbidden' });
            const provider = req.query.provider;
            if (!isAccountProvider(provider)) return void res.status(400).json({ error: 'bad_provider' });
            res.json(await providerAccountStatus(db, orgId, provider, await orgKey(orgId, provider), now()));
        } catch {
            console.error('[ai] GET /provider-account : erreur interne');
            res.status(500).json({ error: 'internal' });
        }
    });

    return router;
}
