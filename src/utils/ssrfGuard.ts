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

/**
 * Checks if an IP address is in a private/reserved range.
 * Blocks: loopback, link-local, private RFC1918, metadata endpoints.
 */
function isPrivateIp(ip: string): boolean {
    // IPv4 checks
    if (net.isIPv4(ip)) {
        const parts = ip.split('.').map(Number);
        const [a, b] = parts;

        if (a === 127) return true;                           // Loopback
        if (a === 10) return true;                            // 10.0.0.0/8
        if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12
        if (a === 192 && b === 168) return true;              // 192.168.0.0/16
        if (a === 169 && b === 254) return true;              // Link-local / AWS metadata
        if (a === 0) return true;                             // 0.0.0.0/8
        if (a === 100 && b >= 64 && b <= 127) return true;    // CGNAT 100.64.0.0/10
        if (a >= 224) return true;                            // Multicast + reserved 224.0.0.0/4+
        if (ip === '255.255.255.255') return true;            // Broadcast
    }

    // IPv6 checks
    if (net.isIPv6(ip)) {
        const normalized = ip.toLowerCase();
        if (normalized === '::1') return true;                // Loopback
        if (normalized.startsWith('fe80:')) return true;      // Link-local
        if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // Unique local
        if (normalized === '::') return true;                 // Unspecified
        // IPv4-mapped IPv6 — extract and re-check against the IPv4 rules above.
        const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
        if (mapped && isPrivateIp(mapped[1])) return true;
        if (normalized.startsWith('2001:db8:')) return true;  // Documentation range
    }

    return false;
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
