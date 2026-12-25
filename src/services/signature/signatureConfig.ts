import { createPrivateKey, X509Certificate } from 'crypto';
import { readFileSync } from 'fs';

/**
 * Configuration de la signature électronique (vibe/features/E_SIGNATURE_FEATURE.md §5).
 *
 * | Variable                          | Exemple                                         |
 * |-----------------------------------|-------------------------------------------------|
 * | SIGN_SEAL_KEY(_FILE)              | PEM PKCS#8 du cachet (ECDSA P-256/P-384 ou RSA) |
 * | SIGN_SEAL_CERT_CHAIN(_FILE)       | PEM : certificat du cachet, puis ses émetteurs  |
 * | SIGN_TSA_URLS                     | TSA RFC 3161, essayées dans l'ordre (virgules)  |
 * | SIGN_REVOCATION_HOSTS             | hôtes OCSP/CRL relayés en plus des défauts      |
 *
 * Sans cachet configuré, la signature est désactivée (503) : le reste de l'API fonctionne.
 * Tiers : européens et non commerciaux uniquement (règle projet).
 */

export type SealHash = 'sha256' | 'sha384' | 'sha512';

export interface SignatureConfig {
    sealKey: CryptoKey;
    sealAlgorithm: 'ECDSA' | 'RSA-PKCS1-v1_5';
    sealHash: SealHash;
    /** DER, le certificat du cachet d'abord. */
    certificateChain: Uint8Array[];
    tsaUrls: string[];
    revocationHosts: Set<string>;
}

/**
 * ACCV : agence publique de la Generalitat Valenciana (ES).
 * DFN : réseau allemand de la recherche (DFN-Verein, association ; service opéré par sa filiale DFN-CERT).
 */
export const DEFAULT_TSA_URLS = ['http://tss.accv.es:8318/tsa', 'http://zeitstempel.dfn.de'];

/** OCSP/CRL/certificats des chaînes des TSA par défaut (relevés le 2026-12-24). */
export const DEFAULT_REVOCATION_HOSTS = ['ocsp.accv.es', 'www.accv.es', 'ocsp.pca.dfn.de', 'cdp1.pca.dfn.de', 'cdp2.pca.dfn.de'];

function readSecret(env: NodeJS.ProcessEnv, name: string): string | undefined {
    const file = env[`${name}_FILE`]?.trim();
    if (file) return readFileSync(file, 'utf8').trim();
    return env[name]?.replace(/\\n/g, '\n').trim() || undefined;
}

const PEM_CERT = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export function parseCertificateChain(pem: string): Uint8Array[] {
    const blocks = pem.match(PEM_CERT) ?? [];
    if (blocks.length === 0) throw new Error('SIGN_SEAL_CERT_CHAIN : aucun certificat PEM');
    return blocks.map((block) => new Uint8Array(new X509Certificate(block).raw));
}

function parseUrls(raw: string | undefined): string[] {
    const urls = (raw?.split(',').map((u) => u.trim()).filter(Boolean)) ?? [];
    for (const url of urls) {
        const protocol = new URL(url).protocol;
        if (protocol !== 'http:' && protocol !== 'https:') throw new Error(`SIGN_TSA_URLS : http(s) attendu (${url})`);
    }
    return urls.length ? urls : DEFAULT_TSA_URLS;
}

/** Hôtes nommés par les certificats du cachet (AIA, CRL) : toujours relayés. */
function chainHosts(chain: Uint8Array[]): string[] {
    const hosts: string[] = [];
    for (const der of chain) {
        const cert = new X509Certificate(der);
        const text = `${cert.infoAccess ?? ''}`;
        for (const match of text.matchAll(/URI:(https?:\/\/[^\s]+)/g)) {
            try { hosts.push(new URL(match[1]!).hostname); } catch { /* ignoré */ }
        }
    }
    return hosts;
}

async function importSealKey(pem: string): Promise<Pick<SignatureConfig, 'sealKey' | 'sealAlgorithm' | 'sealHash'>> {
    const key = createPrivateKey(pem);
    const der = key.export({ type: 'pkcs8', format: 'der' });
    if (key.asymmetricKeyType === 'ec') {
        const curve = key.asymmetricKeyDetails?.namedCurve;
        const namedCurve = curve === 'prime256v1' ? 'P-256' : curve === 'secp384r1' ? 'P-384' : null;
        if (!namedCurve) throw new Error('SIGN_SEAL_KEY : courbe P-256 ou P-384 attendue');
        const sealKey = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve }, false, ['sign']);
        return { sealKey, sealAlgorithm: 'ECDSA', sealHash: namedCurve === 'P-256' ? 'sha256' : 'sha384' };
    }
    if (key.asymmetricKeyType === 'rsa') {
        if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 3072) throw new Error('SIGN_SEAL_KEY : RSA 3072 bits au moins');
        const sealKey = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
        return { sealKey, sealAlgorithm: 'RSA-PKCS1-v1_5', sealHash: 'sha256' };
    }
    throw new Error('SIGN_SEAL_KEY : clé ECDSA ou RSA attendue');
}

export async function loadSignatureConfig(env: NodeJS.ProcessEnv = process.env): Promise<SignatureConfig | null> {
    const keyPem = readSecret(env, 'SIGN_SEAL_KEY');
    const chainPem = readSecret(env, 'SIGN_SEAL_CERT_CHAIN');
    if (!keyPem && !chainPem) return null;
    if (!keyPem || !chainPem) throw new Error('SIGN_SEAL_KEY et SIGN_SEAL_CERT_CHAIN vont ensemble');

    const certificateChain = parseCertificateChain(chainPem);
    const leaf = new X509Certificate(certificateChain[0]!);
    const key = await importSealKey(keyPem);
    if (!leaf.checkPrivateKey(createPrivateKey(keyPem))) throw new Error('SIGN_SEAL_KEY ne correspond pas au premier certificat de la chaîne');

    const extraHosts = env.SIGN_REVOCATION_HOSTS?.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean) ?? [];
    return {
        ...key,
        certificateChain,
        tsaUrls: parseUrls(env.SIGN_TSA_URLS),
        revocationHosts: new Set([...DEFAULT_REVOCATION_HOSTS, ...chainHosts(certificateChain), ...extraHosts]),
    };
}

let cached: Promise<SignatureConfig | null> | undefined;

/** Chargée une fois ; `null` : signature désactivée. Une configuration invalide est une erreur au premier usage. */
export function signatureConfig(): Promise<SignatureConfig | null> {
    cached ??= loadSignatureConfig().catch((error: unknown) => {
        console.error('[signature] configuration invalide :', (error as Error).message);
        return null;
    });
    return cached;
}

/** Tests : relit l'environnement. */
export function resetSignatureConfig(): void {
    cached = undefined;
}
