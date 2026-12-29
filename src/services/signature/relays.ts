import { revocationRoute, timestampRoute } from '@embedpdf/core-signature/server';
import { z } from 'zod';
import type { SignatureConfig } from './signatureConfig.js';

/**
 * Relais vers les tiers de la signature (E_SIGNATURE_FEATURE.md §5.2, §5.3) : seule une empreinte
 * (horodatage) ou une question sur un certificat (OCSP/CRL) sort, jamais le document.
 *
 *   - horodatage : requête RFC 3161 du client transmise telle quelle aux TSA configurées, dans
 *     l'ordre ; la suivante n'est essayée que si la précédente n'a pas répondu (5xx, délai). Le
 *     client vérifie le jeton contre ses ancres épinglées : l'API ne peut pas en forger un ;
 *   - révocation : `revocationRoute` d'EmbedPDF (adresses publiques seulement, réponse DER du type
 *     demandé, taille bornée) restreinte en plus à une liste d'hôtes : pas de relais ouvert.
 */

export interface RelayResponse {
    status: number;
    contentType: string;
    body: Uint8Array;
}

export const MAX_TSQ_BYTES = 8 * 1024;

const tsaRoutes = new Map<string, (request: Request) => Promise<Response>>();
const tsaRoute = (url: string) => {
    let route = tsaRoutes.get(url);
    if (!route) {
        route = timestampRoute({ url, timeoutMs: 10_000 });
        tsaRoutes.set(url, route);
    }
    return route;
};

async function toRelay(response: Response): Promise<RelayResponse> {
    return {
        status: response.status,
        contentType: response.headers.get('content-type') ?? 'application/octet-stream',
        body: new Uint8Array(await response.arrayBuffer()),
    };
}

export async function relayTimestamp(config: SignatureConfig, query: Uint8Array): Promise<RelayResponse> {
    let last: RelayResponse = { status: 504, contentType: 'application/json', body: new TextEncoder().encode('{"reason":"no-answer"}') };
    for (const url of config.tsaUrls) {
        const response = await tsaRoute(url)(new Request('http://relay.invalid/', {
            method: 'POST',
            headers: { 'content-type': 'application/timestamp-query' },
            body: query,
        }));
        last = await toRelay(response);
        if (last.status < 500) return last;
        console.warn(`[signature] TSA ${new URL(url).host} sans réponse (${last.status}), suivante`);
    }
    return last;
}

export const revocationRequestSchema = z.object({
    kind: z.enum(['ocsp', 'crl', 'issuer']),
    url: z.string().url().max(2048),
    body: z.string().max(16 * 1024).regex(/^[A-Za-z0-9+/=]*$/).optional(),
}).strict();

export type RevocationRelayRequest = z.infer<typeof revocationRequestSchema>;

let revocation: ((request: Request) => Promise<Response>) | null = null;

export async function relayRevocation(config: SignatureConfig, input: RevocationRelayRequest): Promise<RelayResponse> {
    const url = new URL(input.url);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !config.revocationHosts.has(url.hostname.toLowerCase())) {
        return { status: 403, contentType: 'application/json', body: new TextEncoder().encode('{"reason":"not-allowed"}') };
    }
    revocation ??= revocationRoute({ timeoutMs: 10_000 });
    const response = await revocation(new Request('http://relay.invalid/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
    }));
    return toRelay(response);
}
