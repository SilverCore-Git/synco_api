import { Router, Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import getPermission from '../utils/getPermission.js';
import https from 'https';
import http from 'http';
import { validateProxyUrl } from '../utils/ssrfGuard.js';
import { getProviderApiKey, resolveModel, resolveProvider } from '../services/ai/orgAiConfig.js';
import { isAccountProvider, observeProviderResponse, recordProviderUsage } from '../services/ai/providerAccount.js';

const router = Router();

// POST /api/orgs/:orgId/ai/proxy
router.post('/:orgId/ai/proxy', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const userId = req.user?.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { activeModules: true, aiApiKey: true, aiProviderKeys: true, features: true }
    });

    if (!org) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    // Cette route gagnait toujours contre la version de routes/ai.ts (montée
    // plus tard, jamais atteinte) sans jamais vérifier que le module IA est
    // actif, ni appliquer de permission — un GUEST y avait accès, et il
    // restait utilisable après désactivation par l'administrateur (audit QI11).
    const features = (org.features as string[]) || [];
    if (!features.includes('ai')) {
      res.status(403).json({ error: "Le module Synco AI n'est pas inclus dans l'abonnement de cette organisation." });
      return;
    }

    const activeModules = org.activeModules as any || {};
    if (activeModules.ai !== true) {
      res.status(403).json({ error: "Le module Synco AI n'est pas activé pour cette organisation." });
      return;
    }

    // Le provider vient du choix de l'utilisateur (?provider=), parmi ceux activés par l'org.
    const resolved = resolveProvider(activeModules.aiConfig, req.query.provider);
    if (!resolved.ok) {
      res.status(resolved.status).json({ error: resolved.error });
      return;
    }
    const provider = resolved.provider;
    // Modèle choisi par le membre (?model=), seulement parmi ceux que l'admin a ajoutés ; sinon le défaut.
    const modelId = resolveModel(resolved.entry, typeof req.query.model === 'string' ? req.query.model : undefined);
    if (!modelId) {
      res.status(400).json({ error: "Ce modèle n'est pas autorisé pour ce fournisseur." });
      return;
    }
    const aiConfig = { ...resolved.entry, modelId };
    const apiKey = getProviderApiKey(
      { activeModulesAiConfig: activeModules.aiConfig, aiApiKey: org.aiApiKey, aiProviderKeys: org.aiProviderKeys },
      provider,
    ) || '';

    // Claude passe par l'adaptateur de l'API Messages (aiChat) : ce relais enverrait sa clé à un autre fournisseur.
    if (provider === 'local' || provider === 'gateway' || provider === 'anthropic') {
      res.status(400).json({ error: `Le provider "${provider}" n'utilise pas le proxy backend` });
      return;
    }

    if (!apiKey && provider !== 'custom') {
      res.status(400).json({ error: 'API Key is missing for this AI provider' });
      return;
    }

    let targetUrlStr = 'https://api.openai.com/v1/chat/completions';
    if (provider === 'mistral') targetUrlStr = 'https://api.mistral.ai/v1/chat/completions';
    if (provider === 'custom') targetUrlStr = aiConfig.endpointUrl || '';
    if (provider === 'gemini') {
        targetUrlStr = `https://generativelanguage.googleapis.com/v1beta/models/${aiConfig.modelId}:streamGenerateContent?alt=sse&key=${apiKey}`;
    }

    if (!targetUrlStr) {
      res.status(400).json({ error: 'Endpoint URL is missing' });
      return;
    }

    const targetUrl = new URL(targetUrlStr);

    // SSRF Protection: validate the target URL before proxying
    const ssrfCheck = await validateProxyUrl(targetUrlStr);
    if (!ssrfCheck.safe) {
      res.status(400).json({ error: `Endpoint AI refusé: ${ssrfCheck.error}` });
      return;
    }
    
    const headers: Record<string, string> = {
        'content-type': 'application/json',
        'host': targetUrl.hostname
    };

    if (provider !== 'gemini' && apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
    }

    // Monté avant express.json() (relais en flux voulu, cf. P15) : req.body
    // n'existe pas ici, d'où la lecture manuelle. Sans ce plafond et cette
    // réécriture, le client choisissait librement model/max_tokens/n/tools
    // dans le corps relayé tel quel au fournisseur, avec la clé API de
    // l'organisation (audit QI11).
    const MAX_PROXY_BODY_BYTES = 256 * 1024;
    const chunks: Buffer[] = [];
    let total = 0;
    let bodyTooLarge = false;
    for await (const chunk of req) {
        total += (chunk as Buffer).length;
        if (total > MAX_PROXY_BODY_BYTES) { bodyTooLarge = true; break; }
        chunks.push(chunk as Buffer);
    }
    if (bodyTooLarge) {
        res.status(413).json({ error: 'Requête trop volumineuse.' });
        return;
    }

    let clientBody: any;
    try {
        clientBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
        res.status(400).json({ error: 'Corps de requête JSON invalide.' });
        return;
    }

    let forwardedBody: string;
    if (provider === 'gemini') {
        // Le modèle est déjà fixé côté serveur via targetUrlStr
        // (aiConfig.modelId : le défaut ou un modèle de la liste de l'admin) : rien à réécrire
        // ici au-delà du plafond de taille déjà appliqué ci-dessus.
        forwardedBody = JSON.stringify(clientBody);
    } else {
        forwardedBody = JSON.stringify({
            ...(typeof clientBody === 'object' && clientBody ? clientBody : {}),
            model: aiConfig.modelId,
            max_tokens: Math.min(Number(clientBody?.max_tokens) || 4096, 4096),
            n: 1,
        });
    }
    headers['content-length'] = String(Buffer.byteLength(forwardedBody));

    const options: Record<string, unknown> = {
        // Pin the connection to the IP already validated by validateProxyUrl:
        // prevents a DNS rebind between the check and this request (M1). Only
        // set for custom endpoints — allowlisted providers skip resolution.
        hostname: ssrfCheck.resolvedIp || targetUrl.hostname,
        servername: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        path: targetUrl.pathname + targetUrl.search,
        method: req.method,
        headers: headers
    };

    const client = targetUrl.protocol === 'https:' ? https : http;

    const proxyReq = client.request(options, (proxyRes) => {
        // Supprimer les headers de proxy qui pourraient interférer
        delete proxyRes.headers['access-control-allow-origin'];
        delete proxyRes.headers['access-control-allow-credentials'];

        // Compte du fournisseur de l'org (providerAccount.ts) : limites relevées, appel compté (jetons inconnus ici, le
        // flux est relayé tel quel).
        if (isAccountProvider(provider) && apiKey) {
            const h = new Headers();
            for (const [k, v] of Object.entries(proxyRes.headers)) if (typeof v === 'string') h.set(k, v);
            observeProviderResponse(orgId, provider, apiKey, h);
            const status = proxyRes.statusCode ?? 0;
            if (status >= 200 && status < 300) void recordProviderUsage(prisma, orgId, provider, null);
        }

        res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
    });

    proxyReq.on('error', (err) => {
        console.error('[AI Proxy Error]:', err);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Proxy request failed' });
        }
    });

    // Le corps a déjà été lu, plafonné et réécrit ci-dessus (QI11) : on ne
    // peut plus relayer req directement (son flux est déjà consommé), mais
    // la réponse du fournisseur reste relayée en flux sans parsing.
    proxyReq.end(forwardedBody);

  } catch (err) {
      console.error(err);
      if (!res.headersSent) {
          res.status(500).json({ error: 'Internal Server Error' });
      }
  }
});

export default router;
