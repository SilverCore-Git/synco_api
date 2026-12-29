import {
    decodeB64Exact,
    decodeB64uExact,
    isCanonicalRuntimeUrl,
    isIdentifier,
    isSafeUint,
    isUuid,
    parseRuntimeKeyPair,
    runtimeFingerprintOf,
} from './runtimeFormats.js';
import type { RuntimeChange, RuntimeEventEmitter } from './runtimeEvents.js';
import type { PairingInput, RuntimeStore, UnpairResult } from './runtimeStore.js';
import type { RuntimeStreamEvent } from './runtimeStreamEvents.js';

/**
 * Registre des runtimes (synco_ai_runtime/docs/plan/01 §6-§9).
 *
 * L'API VALIDE LA FORME du certificat et le stocke ; elle ne le signe pas et ne vérifie pas sa
 * signature comme une preuve (elle n'a aucune autorité sur la clé de l'admin) : la vérification
 * réelle est faite par chaque client (L10 : clé de l'admin épinglée, défi de possession, TOFU).
 * De même, le contrôle « appelant admin » côté API ne suffit pas à lui seul (00 §6 Q2).
 */

/**
 * Certificat de 01 §6.2, validé. `v` = génération des clés (D37, D38) : 1 = `kex` / `csk` EC P-256,
 * 2 = ML-KEM-1024 / ML-DSA-87. `kex` et `csk` : formes canoniques (JSON).
 */
export interface RuntimeCertificate {
    v: 1 | 2;
    orgId: string;
    runtimeId: string;
    url: string;
    keys: { sig: string; kex: string; csk: string };
    adminId: string;
    issuedAt: number;
    serial: number;
    signature: string;
}

/** Tolérance sur `issuedAt` (pas dans le futur au-delà de l'horloge des requêtes internes ×5). */
export const CERT_MAX_FUTURE_SECS = 300;

/** Signature de l'admin : ECDSA P-256 P1363 (admin v4) ou ML-DSA-87 (admin v5, D38). */
const CERT_SIGNATURE_LENGTHS = [64, 4627];

const CERT_FIELDS = ['adminId', 'issuedAt', 'keys', 'orgId', 'runtimeId', 'serial', 'signature', 'url', 'v'];

/**
 * Validation de forme (01 §6.2, contraintes 00 §3.2) : types exacts, aucun champ en plus, `orgId` =
 * org de la route, `adminId` = appelant, URL déjà canonique selon la règle EXACTE de la crate
 * (`check_canonical_url`, 01 §3 ; `allowDevHttp` = `UrlPolicy::DevelopmentHttp`, faux par défaut),
 * clés bien formées (point sur la courbe).
 */
export function validateRuntimeCertificate(
    raw: unknown,
    expected: { orgId: string; adminId: string; nowSecs: number; allowDevHttp?: boolean },
): { ok: true; cert: RuntimeCertificate } | { ok: false; code: 'cert_invalid' } {
    const invalid = { ok: false as const, code: 'cert_invalid' as const };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid;
    const c = raw as Record<string, unknown>;
    if (Object.keys(c).sort().join(',') !== CERT_FIELDS.join(',')) return invalid;
    if ((c.v !== 1 && c.v !== 2) || c.orgId !== expected.orgId || !isIdentifier(c.orgId)) return invalid;
    if (!isUuid(c.runtimeId)) return invalid;
    if (!isCanonicalRuntimeUrl(c.url, { allowDevHttp: expected.allowDevHttp === true })) return invalid;
    if (c.adminId !== expected.adminId || !isIdentifier(c.adminId)) return invalid;
    if (!isSafeUint(c.issuedAt) || c.issuedAt > expected.nowSecs + CERT_MAX_FUTURE_SECS) return invalid;
    if (!isSafeUint(c.serial) || c.serial < 1 || c.serial > 2_147_483_647) return invalid;
    if (!CERT_SIGNATURE_LENGTHS.some((n) => decodeB64Exact(c.signature, n))) return invalid;
    const keys = c.keys;
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) return invalid;
    const k = keys as Record<string, unknown>;
    if (Object.keys(k).sort().join(',') !== 'csk,kex,sig') return invalid;
    if (!decodeB64uExact(k.sig, 32)) return invalid;
    // v1 : EC distinctes ; v2 : ML-KEM-1024 et ML-DSA-87 ; `v` = la génération des clés.
    const pair = parseRuntimeKeyPair(k.kex, k.csk);
    if (!pair || pair.gen !== c.v) return invalid;
    return {
        ok: true,
        cert: {
            v: pair.gen, orgId: c.orgId, runtimeId: c.runtimeId, url: c.url,
            keys: { sig: k.sig as string, kex: pair.kex, csk: pair.csk },
            adminId: c.adminId, issuedAt: c.issuedAt, serial: c.serial, signature: c.signature as string,
        },
    };
}

/** Octets signés par l'admin (01 §6.1 ; `synco-rt-cert-v2|…` pour des clés v2, D38), pour information et pour les clients. */
export function runtimeCertBytes(cert: RuntimeCertificate): string {
    return `synco-rt-cert-v${cert.v}|${cert.orgId}|${cert.runtimeId}|${cert.url}|${cert.keys.sig}|${cert.keys.kex}|${cert.keys.csk}|${cert.adminId}|${cert.issuedAt}|${cert.serial}`;
}

export function pairingInputFromCertificate(cert: RuntimeCertificate, pairedById: string): PairingInput {
    return {
        runtimeId: cert.runtimeId,
        orgId: cert.orgId,
        url: cert.url,
        sigPublicKey: cert.keys.sig,
        kexPublicKey: cert.keys.kex,
        cskPublicKey: cert.keys.csk,
        fingerprint: runtimeFingerprintOf(cert.runtimeId, cert.keys.sig, { gen: cert.v, kex: cert.keys.kex, csk: cert.keys.csk }),
        // Forme stockée et servie = forme de 01 §6.2, clés JWK canoniques (RFC 7638 ou AKP).
        certificate: {
            v: cert.v, orgId: cert.orgId, runtimeId: cert.runtimeId, url: cert.url,
            keys: { sig: cert.keys.sig, kex: JSON.parse(cert.keys.kex) as object, csk: JSON.parse(cert.keys.csk) as object },
            adminId: cert.adminId, issuedAt: cert.issuedAt, serial: cert.serial, signature: cert.signature,
        },
        certSerial: cert.serial,
        pairedById,
    };
}

export interface RegistryEffects {
    store: RuntimeStore;
    events: RuntimeEventEmitter;
    notify: (runtimeId: string, event: RuntimeStreamEvent) => boolean;
    /** Dernière trame `runtime.unpaired` puis fermeture du flux. */
    disconnectUnpaired: (runtimeId: string) => void;
    isOnline: (runtimeId: string) => boolean;
}

/**
 * Désappairage (01 §9) : transaction (runtime, délégations, autorisations, conversations, journal),
 * puis `runtime.unpaired` sur le flux, `ai:runtime-changed` vers l'org et `ai:session-status` vers
 * chaque propriétaire de conversation repassée en local. null si aucun runtime actif ne correspond.
 */
export async function unpairAndNotify(
    fx: RegistryEffects,
    runtimeId: string,
    revokedById: string | null,
    expectedOrgId?: string,
): Promise<UnpairResult | null> {
    const result = await fx.store.unpairRuntime(runtimeId, revokedById, expectedOrgId);
    if (!result) return null;
    fx.disconnectUnpaired(runtimeId);
    fx.events.runtimeChanged({ orgId: result.orgId, runtimeId, change: 'unpaired', online: false });
    for (const s of result.sessions) {
        fx.events.sessionStatus(s.userId, { orgId: result.orgId, sessionId: s.sessionId, status: 'idle', lastErrorCode: null });
    }
    return result;
}

export function announceRuntime(fx: RegistryEffects, orgId: string, runtimeId: string, change: RuntimeChange): void {
    fx.events.runtimeChanged({ orgId, runtimeId, change, online: fx.isOnline(runtimeId) });
}
