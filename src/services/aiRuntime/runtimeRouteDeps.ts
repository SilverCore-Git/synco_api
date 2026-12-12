import { normalizeAiConfig } from '../ai/orgAiConfig.js';
import { prismaRuntimeModeCheck, type RuntimeModeCheck } from './featurePolicy.js';
import { isAiRuntimeEnabled, isRuntimeDevHttpUrlAllowed } from './runtimeConfig.js';
import { socketRuntimeEvents } from './runtimeEvents.js';
import type { RegistryEffects } from './runtimeRegistry.js';
import { prismaRuntimeStore } from './runtimeStore.js';
import { disconnectUnpairedRuntime, getRuntimePresence, isRuntimeOnline, notifyRuntime, type RuntimePresence } from './runtimeStream.js';
import { issueGatewayTicket, issueRuntimeTicket, type SignedAiTicket } from './runtimeTickets.js';

/**
 * Dépendances injectables des routeurs de L02 (registre, tickets, canal) : base, flux, tickets,
 * horloge. Les routeurs par défaut utilisent `defaultAiRuntimeRouteDeps` ; les tests passent un store
 * en mémoire et des fonctions factices.
 */

/** État publié par `POST /api/runtime/v1/metrics` (sans contenu), gardé en mémoire de l'instance. */
export interface RuntimeMetrics {
    version: string | null;
    workers: number;
    queued: number;
    receivedAt: number;
}

export class RuntimeMetricsBoard {
    private readonly byRuntime = new Map<string, RuntimeMetrics>();

    /** false si la dernière publication date de moins de `minIntervalMs` (≤ 1 / min, 04 §4.1). */
    record(runtimeId: string, m: Omit<RuntimeMetrics, 'receivedAt'>, nowMs: number, minIntervalMs = 60_000): boolean {
        const prev = this.byRuntime.get(runtimeId);
        if (prev && nowMs - prev.receivedAt < minIntervalMs) return false;
        this.byRuntime.set(runtimeId, { ...m, receivedAt: nowMs });
        return true;
    }

    get(runtimeId: string): RuntimeMetrics | null {
        return this.byRuntime.get(runtimeId) ?? null;
    }
}

export interface AiRuntimeRouteDeps extends RegistryEffects {
    isEnabled: () => boolean;
    nowSecs: () => number;
    presence: (runtimeId: string) => RuntimePresence;
    metrics: RuntimeMetricsBoard;
    issueRuntimeTicket: (input: { sub: string; org: string; rt: string; conv: string }) => SignedAiTicket;
    issueGatewayTicket: (input: { sub: string; org: string; gw: string; rt?: string }) => SignedAiTicket;
    /** URL `http://localhost|127.0.0.1:<port>` admise au dépôt du certificat (développement, Q12). Absent = non. */
    allowDevHttpRuntimeUrl?: () => boolean;
    /** Mode runtime autorisé pour l'utilisateur (politique `runtime_mode`, 12 §11.2). Absent : `aiConfig.runtime` seul. */
    isRuntimeModeAllowed?: RuntimeModeCheck;
    /** URL `gw` de la passerelle personnelle `id` du membre (15 §12.5) ; lève `PersonalProviderError`. Absent = refusé. */
    personalGatewayUrl?: (orgId: string, userId: string, id: string) => Promise<string>;
}

export const defaultAiRuntimeRouteDeps: AiRuntimeRouteDeps = {
    store: prismaRuntimeStore,
    events: socketRuntimeEvents,
    notify: notifyRuntime,
    disconnectUnpaired: disconnectUnpairedRuntime,
    isOnline: isRuntimeOnline,
    presence: getRuntimePresence,
    isEnabled: isAiRuntimeEnabled,
    nowSecs: () => Math.floor(Date.now() / 1000),
    metrics: new RuntimeMetricsBoard(),
    issueRuntimeTicket: (input) => issueRuntimeTicket(input),
    issueGatewayTicket: (input) => issueGatewayTicket(input),
    allowDevHttpRuntimeUrl: () => isRuntimeDevHttpUrlAllowed(),
    isRuntimeModeAllowed: prismaRuntimeModeCheck,
    personalGatewayUrl: async (orgId, userId, id) => {
        const [{ prisma }, { resolvePersonalGatewayUrl }] = await Promise.all([import('@/lib/prisma.js'), import('../ai/personalProviders.js')]);
        return resolvePersonalGatewayUrl(prisma, orgId, userId, id, new Date());
    },
};

/**
 * URL canonique de la passerelle configurée pour l'org (fournisseur `gateway` activé avec une URL
 * acceptée par `canonicalGatewayUrl`), ou null. C'est la valeur `gw` des tickets sgt1 (02 §4).
 */
export function configuredGatewayUrl(aiConfig: unknown): string | null {
    const entry = normalizeAiConfig(aiConfig).providers.gateway;
    return entry?.enabled && entry.gatewayUrl ? entry.gatewayUrl : null;
}
