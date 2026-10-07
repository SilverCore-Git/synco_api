import { URL } from 'url';
import dns from 'dns/promises';
import net from 'net';

/**
 * Whitelist of allowed AI provider hostnames.
 * Only these domains (and custom ones that pass SSRF checks) can be proxied.
 */
const ALLOWED_AI_HOSTS = new Set([
    'api.openai.com',
    'api.mistral.ai',
    'generativelanguage.googleapis.com',
    'api.anthropic.com',
    'api.cohere.ai',
]);

// Plages IPv4 privées/réservées. `net.BlockList` (natif Node/Bun, aucune
// dépendance) plutôt qu'un paquet comme `ip-address` : `bun audit` le
// signale vulnérable (GHSA-22jq-vg5j-6vgg, GHSA-rpw4-54j3-4h4q,
// GHSA-2vr4-cq9g-pvrc) précisément sur ce type de classification.
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
];
// IPv6, dont les plages qui manquaient : NAT64 (64:ff9b::/96, une passerelle
// NAT64 traduit 64:ff9b::a9fe:a9fe vers 169.254.169.254), 6to4 (2002::/16,
// encapsule une IPv4 arbitraire dans les 32 bits suivants), IPv4-compatible
// obsolète (::/96, ex. ::127.0.0.1), et fe80::/10 en entier — seul le
// préfixe textuel `fe80:` était testé, ratant fe81:…febf: (audit QI14).
// `::ffff:0:0/96` (le préfixe IPv4-mappé dans son ensemble) est
// délibérément absent d'ici : l'ajouter comme sous-réseau IPv6 bloque TOUTE
// adresse IPv4 via `BLOCKED.check(ip, 'ipv4')` (comportement cross-family de
// net.BlockList — constaté en testant 8.8.8.8). Le cas IPv4-mappé est traité
// explicitement plus bas en reclassant sous les règles IPv4.
const BLOCKED_IPV6: ReadonlyArray<readonly [string, number]> = [
    ['::', 128], ['::1', 128], ['::', 96], ['64:ff9b::', 96],
    ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
];

const BLOCKED = new net.BlockList();
for (const [addr, prefix] of BLOCKED_IPV4) BLOCKED.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of BLOCKED_IPV6) BLOCKED.addSubnet(addr, prefix, 'ipv6');

/**
 * Checks if an IP address is in a private/reserved range.
 * Blocks: loopback, link-local, private RFC1918, metadata endpoints.
 */
export function isPrivateIp(ip: string): boolean {
    if (net.isIPv4(ip)) return BLOCKED.check(ip, 'ipv4');
    if (net.isIPv6(ip)) {
        // IPv4-mapped IPv6 (::ffff:a.b.c.d) : reclasser sous les règles IPv4,
        // sinon un hôte qui ne résout qu'en IPv4-mappé contourne BLOCKED_IPV4.
        const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
        if (mapped) return BLOCKED.check(mapped[1], 'ipv4');
        return BLOCKED.check(ip, 'ipv6');
    }
    return true; // forme inattendue : fail-closed
}

/**
 * Resolves a hostname and rejects it if any of its addresses is private or
 * reserved. Returns the first resolved address so the caller can pin its
 * connection to it: without this, the caller would perform its own DNS
 * resolution at request time and a low-TTL record could rebind to a private
 * address in between the check and the actual request (TOCTOU, see audit M1).
 * Shared by every SSRF-sensitive outbound fetch in this codebase (AI proxy,
 * ICS calendar subscriptions...) — provider-specific rules (protocol,
 * allowlists) stay in each caller.
 */
export async function resolveAndPinHost(hostname: string): Promise<{ safe: boolean; error?: string; reason?: 'dns_error' | 'private_ip'; resolvedIp?: string }> {
    try {
        const addresses = await dns.resolve4(hostname).catch(() => [] as string[]);
        const addresses6 = await dns.resolve6(hostname).catch(() => [] as string[]);
        const allAddresses = [...addresses, ...addresses6];

        if (allAddresses.length === 0) {
            return { safe: false, reason: 'dns_error', error: `Impossible de résoudre le DNS pour ${hostname}` };
        }

        let safeAddr: string | undefined;
        for (const addr of allAddresses) {
            if (isPrivateIp(addr)) {
                return { safe: false, reason: 'private_ip', error: 'Cet hôte pointe vers une adresse IP privée ou réservée' };
            }
            safeAddr ??= addr;
        }

        return { safe: true, resolvedIp: safeAddr };
    } catch (err) {
        return { safe: false, reason: 'dns_error', error: `Erreur de résolution DNS pour ${hostname}` };
    }
}

/**
 * Validates a URL for SSRF safety.
 * - Must use HTTPS (except in development)
 * - Must not resolve to private/reserved IPs
 * - Must be a known AI provider or pass DNS resolution check
 */
export async function validateProxyUrl(urlString: string): Promise<{ safe: boolean; error?: string; resolvedIp?: string }> {
    let parsed: URL;

    try {
        parsed = new URL(urlString);
    } catch {
        return { safe: false, error: 'URL invalide' };
    }

    // Protocol check: only HTTPS in production
    const isDev = process.env.NODE_ENV === 'development';
    if (!isDev && parsed.protocol !== 'https:') {
        return { safe: false, error: 'Seul HTTPS est autorisé pour les endpoints AI' };
    }

    // If the host is in our whitelist, it's safe
    if (ALLOWED_AI_HOSTS.has(parsed.hostname)) {
        return { safe: true };
    }

    // For custom endpoints, resolve DNS and check for private IPs
    const result = await resolveAndPinHost(parsed.hostname);
    if (!result.safe) {
        return {
            safe: false,
            error: result.reason === 'private_ip'
                ? 'L\'endpoint AI ne peut pas pointer vers une adresse IP privée ou réservée'
                : result.error
        };
    }
    return result;
}

/**
 * Validates an ICS calendar feed URL for SSRF safety (used both when a user
 * subscribes to a feed and on every periodic resync — DNS can rebind between
 * two syncs, so this must be re-run each time, never cached from creation).
 * Unlike validateProxyUrl there is no host allowlist: ICS feeds are hosted by
 * arbitrary third parties (Google/Outlook/Apple exports, personal sites...)
 * by design, so every non-private host is accepted once DNS-resolved.
 */
export async function validateExternalCalendarUrl(urlString: string): Promise<{ safe: boolean; error?: string; resolvedIp?: string }> {
    let parsed: URL;

    try {
        parsed = new URL(urlString);
    } catch {
        return { safe: false, error: 'URL invalide' };
    }

    const isDev = process.env.NODE_ENV === 'development';
    if (!isDev && parsed.protocol !== 'https:') {
        return { safe: false, error: 'Seul HTTPS est autorisé pour un lien de calendrier ICS' };
    }
    if (isDev && parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { safe: false, error: 'Protocole non supporté pour un lien de calendrier ICS' };
    }

    return resolveAndPinHost(parsed.hostname);
}

/**
 * Validates a URL pasted into a message for Open Graph preview fetching.
 * Same shape as validateExternalCalendarUrl: arbitrary third-party hosts by
 * design (any link a user pastes), no allowlist, just protocol + private-IP
 * checks. Kept separate so error messages stay accurate per call site.
 */
export async function validateLinkPreviewUrl(urlString: string): Promise<{ safe: boolean; error?: string; resolvedIp?: string }> {
    let parsed: URL;

    try {
        parsed = new URL(urlString);
    } catch {
        return { safe: false, error: 'URL invalide' };
    }

    const isDev = process.env.NODE_ENV === 'development';
    if (!isDev && parsed.protocol !== 'https:') {
        return { safe: false, error: 'Seul HTTPS est autorisé pour un aperçu de lien' };
    }
    if (isDev && parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { safe: false, error: 'Protocole non supporté pour un aperçu de lien' };
    }

    return resolveAndPinHost(parsed.hostname);
}
