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
    try {
        const addresses = await dns.resolve4(parsed.hostname).catch(() => [] as string[]);
        const addresses6 = await dns.resolve6(parsed.hostname).catch(() => [] as string[]);
        const allAddresses = [...addresses, ...addresses6];

        if (allAddresses.length === 0) {
            return { safe: false, error: `Impossible de résoudre le DNS pour ${parsed.hostname}` };
        }

        let safeAddr: string | undefined;
        for (const addr of allAddresses) {
            if (isPrivateIp(addr)) {
                return { safe: false, error: 'L\'endpoint AI ne peut pas pointer vers une adresse IP privée ou réservée' };
            }
            safeAddr ??= addr;
        }

        // Pin the connection to the IP validated here: without this, the
        // caller performs its own DNS resolution at request time and a
        // low-TTL record can rebind to a private address in between
        // (TOCTOU, see audit M1).
        return { safe: true, resolvedIp: safeAddr };
    } catch (err) {
        return { safe: false, error: 'Erreur de résolution DNS pour l\'endpoint AI' };
    }
}
