import { Router, Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import getPermission from '../utils/getPermission.js';
import https from 'https';
import http from 'http';
import { validateProxyUrl } from '../utils/ssrfGuard.js';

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
      select: { activeModules: true, aiApiKey: true }
    });

    if (!org) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const activeModules = org.activeModules as any || {};
    const aiConfig = activeModules.aiConfig || { provider: 'local' };
    const provider = aiConfig.provider;
    let apiKey = org.aiApiKey || '';

    if (provider === 'local') {
      res.status(400).json({ error: 'Local AI does not use backend proxy' });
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

    if (req.headers['content-length']) {
        headers['content-length'] = req.headers['content-length'] as string;
    }

    if (provider !== 'gemini' && apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
    }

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
        
        res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
    });

    proxyReq.on('error', (err) => {
        console.error('[AI Proxy Error]:', err);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Proxy request failed' });
        }
    });

    // Pipe directly from the original request to the proxy request.
    // This ensures zero-data parsing on the backend server.
    req.pipe(proxyReq, { end: true });

  } catch (err) {
      console.error(err);
      if (!res.headersSent) {
          res.status(500).json({ error: 'Internal Server Error' });
      }
  }
});

export default router;
