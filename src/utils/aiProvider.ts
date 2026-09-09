import { prisma } from '@/lib/prisma.js';
import { validateProxyUrl } from '@/utils/ssrfGuard.js';

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export class AiModuleDisabledError extends Error {}
export class AiConfigError extends Error {}

/**
 * Loads the org's AI provider config and validates the module is enabled.
 * Shared by the chat proxy and the board (brainstorm) AI endpoints.
 */
export async function getOrgAiConfig(orgId: string) {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { activeModules: true, features: true, aiApiKey: true },
  });

  if (!org) throw new AiConfigError('Organisation introuvable');

  const features = (org.features as string[]) || [];
  if (!features.includes('ai')) {
    throw new AiModuleDisabledError("Le module Synco AI a été désactivé par l'administrateur pour cette organisation.");
  }

  const activeModules = (org.activeModules as any) || {};
  if (activeModules.ai !== true) {
    throw new AiModuleDisabledError("Le module Synco AI n'est pas activé pour cette organisation.");
  }

  const aiConfig = activeModules.aiConfig || { provider: 'local' };
  if (aiConfig.provider === 'local') {
    throw new AiConfigError('Ce salon nécessite un provider IA distant configuré (le mode local ne peut pas être appelé depuis le serveur).');
  }

  const apiKey = org.aiApiKey || '';
  if (!apiKey && aiConfig.provider !== 'custom') {
    throw new AiConfigError("La clé API du provider IA est manquante pour cette organisation.");
  }

  return { aiConfig, apiKey };
}

/**
 * One-shot (non-streaming) call to the org's configured AI provider.
 * Returns the raw text completion. Used for structured/JSON board features
 * (suggestions, duplicate detection, synthesis) as opposed to the interactive
 * streaming chat proxy in routes/ai.ts.
 */
export async function callAiProviderOnce(orgId: string, messages: AiChatMessage[]): Promise<string> {
  const { aiConfig, apiKey } = await getOrgAiConfig(orgId);
  const provider = aiConfig.provider;

  let url = 'https://api.openai.com/v1/chat/completions';
  let headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let body: any = {};

  if (provider === 'openai' || provider === 'mistral' || provider === 'custom') {
    if (provider === 'mistral') url = 'https://api.mistral.ai/v1/chat/completions';
    if (provider === 'custom') url = aiConfig.endpointUrl || '';
    if (!url) throw new AiConfigError("L'URL de l'endpoint IA personnalisé est manquante.");

    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    body = {
      model: aiConfig.modelId,
      messages,
      stream: false,
      temperature: 0.4,
    };
  } else if (provider === 'gemini') {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${aiConfig.modelId}:generateContent?key=${apiKey}`;

    const geminiMessages = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content || '' }] }))
      .filter((m) => m.parts[0].text.trim() !== '');

    const systemMsgs = messages.filter((m) => m.role === 'system');
    const systemInstruction = systemMsgs.length > 0
      ? { parts: [{ text: systemMsgs.map((m) => m.content).join('\n') }] }
      : undefined;

    body = { contents: geminiMessages, systemInstruction, generationConfig: { temperature: 0.4 } };
  } else {
    throw new AiConfigError('Provider IA inconnu.');
  }

  const ssrfCheck = await validateProxyUrl(url);
  if (!ssrfCheck.safe) {
    throw new AiConfigError(`Endpoint AI refusé: ${ssrfCheck.error}`);
  }

  const fetchResponse = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });

  if (!fetchResponse.ok) {
    const err = await fetchResponse.text();
    throw new AiConfigError(`Erreur du provider IA: ${err}`);
  }

  const data: any = await fetchResponse.json();

  if (provider === 'gemini') {
    return data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text).join('') || '';
  }
  return data?.choices?.[0]?.message?.content || '';
}

/**
 * Best-effort extraction of a JSON object/array from a completion, tolerant of
 * markdown code fences or leading/trailing prose some providers still add
 * despite being asked to answer with raw JSON only.
 */
export function extractJsonFromCompletion(text: string): any {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.search(/[[{]/);
  if (start === -1) throw new Error("Réponse IA non-JSON : aucune structure trouvée.");
  const end = candidate.lastIndexOf(candidate[start] === '{' ? '}' : ']');
  if (end === -1) throw new Error('Réponse IA non-JSON : structure incomplète.');
  return JSON.parse(candidate.slice(start, end + 1));
}
