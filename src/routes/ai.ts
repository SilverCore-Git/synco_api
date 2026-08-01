import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { getSystemPrompt } from '@/utils/aiPrompt.js';
import { validateProxyUrl } from '@/utils/ssrfGuard.js';

const router = Router();

// POST /api/orgs/:orgId/ai/proxy
router.post('/:orgId/ai/proxy', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;
    let { messages } = req.body;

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
      select: { activeModules: true, aiApiKey: true, features: true }
    });

    if (!org) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const features = (org.features as string[]) || [];
    if (!features.includes('ai')) {
      res.status(403).json({ error: 'Le module Synco AI a été désactivé par l\'administrateur pour cette organisation.' });
      return;
    }

    const activeModules = org.activeModules as any || {};
    if (activeModules.ai !== true) {
      res.status(403).json({ error: 'Le module Synco AI n\'est pas activé pour cette organisation.' });
      return;
    }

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

    // Prepend system prompt to the context
    const systemPrompt = getSystemPrompt();
    // Filter out existing system prompts from the client, if any
    messages = messages.filter((m: any) => m.role !== 'system');
    messages.unshift({ role: 'system', content: systemPrompt });

    let url = 'https://api.openai.com/v1/chat/completions';
    let headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    let body: any = {};

    if (provider === 'openai' || provider === 'mistral' || provider === 'custom') {
      if (provider === 'mistral') url = 'https://api.mistral.ai/v1/chat/completions';
      if (provider === 'custom') url = aiConfig.endpointUrl || '';

      if (!url) {
        res.status(400).json({ error: 'Endpoint URL is missing' });
        return;
      }

      if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }

      body = {
        model: aiConfig.modelId,
        messages: messages,
        stream: true,
        temperature: 0.7
      };

    } else if (provider === 'gemini') {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${aiConfig.modelId}:streamGenerateContent?alt=sse&key=${apiKey}`;
      
      const geminiMessages = messages
          .filter((m: any) => m.role !== 'system')
          .map((msg: any) => {
              let role = msg.role === 'assistant' ? 'model' : 'user';
              return { role, parts: [{ text: msg.content || '' }] };
          }).filter((m: any) => m.parts && m.parts[0] && m.parts[0].text && m.parts[0].text.trim() !== '');

      const systemMsgs = messages.filter((m: any) => m.role === 'system');
      const systemInstruction = systemMsgs.length > 0 ? {
          parts: [{ text: systemMsgs.map((m: any) => m.content).join('\n') }]
      } : undefined;

      const contents = geminiMessages.filter((m: any) => m.role !== 'system');

      body = {
        contents,
        systemInstruction,
        generationConfig: { temperature: 0.7 }
      };

    } else {
      res.status(400).json({ error: 'Unknown AI provider' });
      return;
    }

    // SSRF Protection: validate the target URL before proxying
    const ssrfCheck = await validateProxyUrl(url);
    if (!ssrfCheck.safe) {
      res.status(400).json({ error: `Endpoint AI refusé: ${ssrfCheck.error}` });
      return;
    }

    const fetchResponse = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });

    if (!fetchResponse.ok) {
      const err = await fetchResponse.text();
      res.status(fetchResponse.status).json({ error: `AI API Error: ${err}` });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    if (!fetchResponse.body) {
      res.end();
      return;
    }

    // Proxy the stream
    const reader = fetchResponse.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    
    res.end();

  } catch (error) {
    console.error("Erreur Proxy AI:", error);
    res.status(500).end();
  }
});

export default router;
