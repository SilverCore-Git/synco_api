// Vecteurs partagés du lot L02 (synco_ai_runtime/docs/plan/vectors/README.md §2), produits avec le
// CODE RÉEL de synco_api (signAiTicket / signTicketRaw, signClaims du CDN, signRuntimeRequest) :
//
//   export PATH=$HOME/.bun/bin:$PATH && bun tests/vectors/ai-runtime/generate.ts
//
// Écrit tickets-runtime.json, tickets-gateway.json et internal-requests.json à côté de ce fichier.
// Ed25519 est déterministe : le résultat est identique à chaque exécution, et vectors.test.ts vérifie
// que les fichiers commités sont à jour, puis les rejoue contre l'implémentation de l'API.
// Clés de TEST uniquement (octets répétés). Aucun PEM, aucun champ nommé token/secret (hook pre-commit
// du dépôt public synco_ai_runtime, où ces fichiers seront copiés).
import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'crypto';
import { writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { signClaims as signCdnClaims } from '../../../src/cdn/cdnTickets.js';
import {
    AI_TICKET_DOMAINS,
    signAiTicket,
    signTicketRaw,
    type GatewayTicketClaims,
    type RuntimeTicketClaims,
} from '../../../src/services/aiRuntime/runtimeTickets.js';
import { runtimeRequestSigningString, signRuntimeRequest } from '../../../src/services/aiRuntime/runtimeRequestSigning.js';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const seedKey = (byte: number): KeyObject =>
    createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.alloc(32, byte)]), format: 'der', type: 'pkcs8' });
const pubB64u = (key: KeyObject): string => {
    const x = createPublicKey(key).export({ format: 'jwk' }).x;
    if (typeof x !== 'string') throw new Error('clé publique illisible');
    return x;
};

const KID = 'vec-1';
const TICKET_SEED = 0x2c;
const TICKET_KEY = seedKey(TICKET_SEED);

const USER = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const ORG = 'cm3orgexample0000000000001';
const RUNTIME = '7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f';
const OTHER_RUNTIME = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const CONV = '0f0e0d0c-0b0a-4908-8706-050403020100';
const GW = 'https://gateway.example.com';
const NOW = 1_795_000_300;

const tamperSignature = (ticket: string): string => {
    const parts = ticket.split('.');
    const sig = Buffer.from(parts[3]!, 'base64url');
    sig[5]! ^= 0x01;
    parts[3] = sig.toString('base64url');
    return parts.join('.');
};

export interface TicketCase {
    name: string;
    ticket: string;
    now: number;
    expect: string;
    [k: string]: unknown;
}

function runtimeTickets() {
    const base: RuntimeTicketClaims = { op: 'connect', sub: USER, org: ORG, rt: RUNTIME, conv: CONV, iat: NOW - 10, exp: NOW + 290 };
    const srt = (claims: RuntimeTicketClaims) => signAiTicket('srt1', claims, TICKET_KEY, KID);
    const raw = (json: string, prefix = 'srt1', domain = AI_TICKET_DOMAINS.srt1, kid = KID) => signTicketRaw(prefix, domain, kid, json, TICKET_KEY);
    const valid = srt(base);
    const gatewayClaims: GatewayTicketClaims = { op: 'llm', sub: USER, org: ORG, gw: GW, iat: NOW - 10, exp: NOW + 290 };
    const c = (name: string, ticket: string, expect: string, extra: Partial<TicketCase> = {}): TicketCase => ({
        name, ticket, now: NOW, runtimeId: RUNTIME, orgId: ORG, conv: CONV, ...extra, expect,
    });
    // Ticket signé tronqué à 2 049 octets : rejeté sur la longueur, avant tout décodage.
    const exactly2049 = raw(JSON.stringify({ ...base, pad: 'x'.repeat(2049) })).slice(0, 2049);

    const cases: TicketCase[] = [
        c('valide', valid, 'ok'),
        c('expiré (exp + 31)', valid, 'ticket_expired', { now: base.exp + 31 }),
        c('dans la tolérance d\'horloge (exp + 29)', valid, 'ok', { now: base.exp + 29 }),
        c('à la limite de la tolérance (exp + 30)', valid, 'ticket_expired', { now: base.exp + 30 }),
        c('pas encore valide (iat − 31)', valid, 'ticket_invalid', { now: base.iat - 31 }),
        c('dans la tolérance avant émission (iat − 30)', valid, 'ok', { now: base.iat - 30 }),
        c('signature altérée (1 bit)', tamperSignature(valid), 'ticket_invalid'),
        c('kid inconnu', signAiTicket('srt1', base, TICKET_KEY, 'vec-2'), 'ticket_unknown_key'),
        c('préfixe srt9', valid.replace(/^srt1/, 'srt9'), 'ticket_invalid'),
        c('ticket sct1 du CDN valide (même clé, domaine CDN)', signCdnClaims(base as never, TICKET_KEY, KID), 'ticket_invalid'),
        c('ticket sct1 du CDN réétiqueté srt1', signCdnClaims(base as never, TICKET_KEY, KID).replace(/^sct1/, 'srt1'), 'ticket_invalid'),
        c('ticket sgt1 valide présenté au runtime', signAiTicket('sgt1', gatewayClaims, TICKET_KEY, KID), 'ticket_invalid'),
        c('préfixe srt1 signé avec le domaine de la passerelle', raw(JSON.stringify(base), 'srt1', AI_TICKET_DOMAINS.sgt1), 'ticket_invalid'),
        c('préfixe srt1 signé avec le domaine du CDN', raw(JSON.stringify(base), 'srt1', 'synco-cdn-ticket\0'), 'ticket_invalid'),
        c('préfixe srt1 signé sans domaine', raw(JSON.stringify(base), 'srt1', ''), 'ticket_invalid'),
        c('rt d\'un autre runtime', srt({ ...base, rt: OTHER_RUNTIME }), 'ticket_wrong_audience'),
        c('org d\'une autre org', srt({ ...base, org: 'cm3orgautre00000000000002' }), 'ticket_wrong_org'),
        c('conv différente du chemin', valid, 'ticket_wrong_conversation', { conv: '11111111-2222-4333-8444-555555555555' }),
        c('op = llm', raw(JSON.stringify({ ...base, op: 'llm' })), 'ticket_wrong_operation'),
        c('op inconnue signée', raw(JSON.stringify({ ...base, op: 'admin' })), 'ticket_invalid'),
        c('champ inconnu signé (admin: true)', raw(JSON.stringify({ ...base, admin: true })), 'ticket_invalid'),
        c('champ obligatoire absent (conv)', raw(JSON.stringify({ op: 'connect', sub: USER, org: ORG, rt: RUNTIME, iat: base.iat, exp: base.exp })), 'ticket_invalid'),
        c('sub non conforme (../x)', srt({ ...base, sub: '../x' }), 'ticket_invalid'),
        c('sub non conforme (a|b)', srt({ ...base, sub: 'a|b' }), 'ticket_invalid'),
        c('sub non conforme (65 caractères)', srt({ ...base, sub: 'a'.repeat(65) }), 'ticket_invalid'),
        c('rt non UUID', srt({ ...base, rt: 'runtime-1' }), 'ticket_invalid'),
        c('iat non entier', raw(JSON.stringify({ ...base, iat: base.iat + 0.5 })), 'ticket_invalid'),
        c('exp en chaîne', raw(JSON.stringify({ ...base, exp: String(base.exp) })), 'ticket_invalid'),
        c('durée de vie 600 s (maximum)', srt({ ...base, exp: base.iat + 600 }), 'ok'),
        c('durée de vie 601 s', srt({ ...base, exp: base.iat + 601 }), 'ticket_invalid'),
        c('contenu signé non JSON', raw('pas du json'), 'ticket_invalid'),
        c('contenu signé tableau JSON', raw('[1,2]'), 'ticket_invalid'),
        c('segment supplémentaire', `${valid}.AAAA`, 'ticket_invalid'),
        c('trois segments', valid.split('.').slice(0, 3).join('.'), 'ticket_invalid'),
        c('2 049 octets', exactly2049, 'ticket_invalid'),
        c('vide', '', 'ticket_missing'),
        c('utilisateur révoqué (ticket émis avant until)', valid, 'ticket_revoked', { revokedUsers: [{ userId: USER, until: base.iat + 1 }] }),
        c('utilisateur révoqué, ticket émis après until', valid, 'ok', { revokedUsers: [{ userId: USER, until: base.iat }] }),
        c('conversation révoquée', valid, 'ticket_revoked', { revokedConversations: [CONV] }),
    ];
    return {
        description: 'Vecteurs des tickets srt1 (runtime), docs/plan/02. Générés par synco_api tests/vectors/ai-runtime/generate.ts avec le code réel de l\'API ; ne pas modifier à la main. Entrées : ticket, now, runtimeId (le vérificateur), orgId (org appairée), conv (conversation du chemin), revokedUsers / revokedConversations (facultatifs, liste de révocation 02 §8).',
        seedHex: Buffer.alloc(32, TICKET_SEED).toString('hex'),
        publicKeys: { [KID]: pubB64u(TICKET_KEY) },
        policy: { clock_skew_secs: 30, max_lifetime_secs: 600, max_length: 2048 },
        cases,
    };
}

function gatewayTickets() {
    const base: GatewayTicketClaims = { op: 'llm', sub: USER, org: ORG, gw: GW, iat: NOW - 10, exp: NOW + 290 };
    const sgt = (claims: GatewayTicketClaims) => signAiTicket('sgt1', claims, TICKET_KEY, KID);
    const raw = (json: string, prefix = 'sgt1', domain = AI_TICKET_DOMAINS.sgt1) => signTicketRaw(prefix, domain, KID, json, TICKET_KEY);
    const valid = sgt(base);
    const runtimeClaims: RuntimeTicketClaims = { op: 'connect', sub: USER, org: ORG, rt: RUNTIME, conv: CONV, iat: NOW - 10, exp: NOW + 290 };
    const allowedOrgs = [ORG, 'cm3orgpartenaire0000000003'];
    const c = (name: string, ticket: string, expect: string, extra: Partial<TicketCase> = {}): TicketCase => ({
        name, ticket, now: NOW, gatewayUrl: GW, allowedOrgs, ...extra, expect,
    });
    const exactly2049 = raw(JSON.stringify({ ...base, pad: 'x'.repeat(2049) })).slice(0, 2049);
    const cases: TicketCase[] = [
        c('valide', valid, 'ok'),
        c('valide avec rt (demandé par un runtime)', sgt({ ...base, rt: RUNTIME }), 'ok'),
        c('expiré (exp + 31)', valid, 'ticket_expired', { now: base.exp + 31 }),
        c('dans la tolérance d\'horloge (exp + 29)', valid, 'ok', { now: base.exp + 29 }),
        c('à la limite de la tolérance (exp + 30)', valid, 'ticket_expired', { now: base.exp + 30 }),
        c('pas encore valide (iat − 31)', valid, 'ticket_invalid', { now: base.iat - 31 }),
        c('dans la tolérance avant émission (iat − 30)', valid, 'ok', { now: base.iat - 30 }),
        c('signature altérée (1 bit)', tamperSignature(valid), 'ticket_invalid'),
        c('kid inconnu', signAiTicket('sgt1', base, TICKET_KEY, 'vec-2'), 'ticket_unknown_key'),
        c('préfixe sgt9', valid.replace(/^sgt1/, 'sgt9'), 'ticket_invalid'),
        c('ticket sct1 du CDN valide (même clé, domaine CDN)', signCdnClaims(base as never, TICKET_KEY, KID), 'ticket_invalid'),
        c('ticket srt1 valide présenté à la passerelle', signAiTicket('srt1', runtimeClaims, TICKET_KEY, KID), 'ticket_invalid'),
        c('ticket srt1 réétiqueté sgt1', signAiTicket('srt1', runtimeClaims, TICKET_KEY, KID).replace(/^srt1/, 'sgt1'), 'ticket_invalid'),
        c('préfixe sgt1 signé avec le domaine du runtime', raw(JSON.stringify(base), 'sgt1', AI_TICKET_DOMAINS.srt1), 'ticket_invalid'),
        c('préfixe sgt1 signé avec le domaine du CDN', raw(JSON.stringify(base), 'sgt1', 'synco-cdn-ticket\0'), 'ticket_invalid'),
        c('préfixe sgt1 signé sans domaine', raw(JSON.stringify(base), 'sgt1', ''), 'ticket_invalid'),
        c('ticket sct1 du CDN réétiqueté sgt1', signCdnClaims(base as never, TICKET_KEY, KID).replace(/^sct1/, 'sgt1'), 'ticket_invalid'),
        c('gw = autre URL', sgt({ ...base, gw: 'https://autre.example.com' }), 'ticket_wrong_audience'),
        c('org absente de SYNCO_ALLOWED_ORGS', sgt({ ...base, org: 'cm3orgautre00000000000002' }), 'ticket_wrong_org'),
        c('op = connect', raw(JSON.stringify({ ...base, op: 'connect' })), 'ticket_wrong_operation'),
        c('champ inconnu signé (admin: true)', raw(JSON.stringify({ ...base, admin: true })), 'ticket_invalid'),
        c('champ conv (propre à srt1) signé', raw(JSON.stringify({ ...base, conv: CONV })), 'ticket_invalid'),
        c('rt non UUID', sgt({ ...base, rt: 'runtime-1' }), 'ticket_invalid'),
        c('op inconnue signée', raw(JSON.stringify({ ...base, op: 'admin' })), 'ticket_invalid'),
        c('champ obligatoire absent (gw)', raw(JSON.stringify({ op: 'llm', sub: USER, org: ORG, iat: base.iat, exp: base.exp })), 'ticket_invalid'),
        c('sub non conforme (../x)', sgt({ ...base, sub: '../x' }), 'ticket_invalid'),
        c('sub non conforme (a|b)', sgt({ ...base, sub: 'a|b' }), 'ticket_invalid'),
        c('sub non conforme (65 caractères)', sgt({ ...base, sub: 'a'.repeat(65) }), 'ticket_invalid'),
        c('iat non entier', raw(JSON.stringify({ ...base, iat: base.iat + 0.5 })), 'ticket_invalid'),
        c('exp en chaîne', raw(JSON.stringify({ ...base, exp: String(base.exp) })), 'ticket_invalid'),
        c('gw de plus de 255 caractères', sgt({ ...base, gw: `https://gateway.example.com/${'a'.repeat(240)}` }), 'ticket_invalid'),
        c('durée de vie 900 s (maximum)', sgt({ ...base, exp: base.iat + 900 }), 'ok'),
        c('durée de vie 901 s', sgt({ ...base, exp: base.iat + 901 }), 'ticket_invalid'),
        c('contenu signé non JSON', raw('pas du json'), 'ticket_invalid'),
        c('contenu signé tableau JSON', raw('[1,2]'), 'ticket_invalid'),
        c('segment supplémentaire', `${valid}.AAAA`, 'ticket_invalid'),
        c('trois segments', valid.split('.').slice(0, 3).join('.'), 'ticket_invalid'),
        c('2 049 octets', exactly2049, 'ticket_invalid'),
        c('vide', '', 'ticket_missing'),
    ];
    return {
        description: 'Vecteurs des tickets sgt1 (passerelle), docs/plan/02. Générés par synco_api tests/vectors/ai-runtime/generate.ts avec le code réel de l\'API ; ne pas modifier à la main. Entrées : ticket, now, gatewayUrl (URL publique configurée de la passerelle), allowedOrgs (SYNCO_ALLOWED_ORGS).',
        seedHex: Buffer.alloc(32, TICKET_SEED).toString('hex'),
        publicKeys: { [KID]: pubB64u(TICKET_KEY) },
        policy: { clock_skew_secs: 30, max_lifetime_secs: 900, max_length: 2048 },
        cases,
    };
}

export interface RequestVector {
    method: string;
    path: string;
    headers: Record<string, string>;
    bodyB64: string;
    now: number;
    signedString?: string;
}

function internalRequests() {
    const SIG_SEED = 0x11;
    const sigKey = seedKey(SIG_SEED);
    const otherKey = seedKey(0x12);
    const AUTH = '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a';
    const TS = 1_795_000_400;
    let nonceByte = 0x5a;
    const nextNonce = () => Buffer.alloc(16, nonceByte++).toString('base64url');

    const build = (o: { method: string; path: string; body?: string; auth?: string; runtimeId?: string; ts?: number; now?: number; key?: KeyObject; nonce?: string }): RequestVector => {
        const body = Buffer.from(o.body ?? '', 'utf8');
        const ts = String(o.ts ?? TS);
        const nonce = o.nonce ?? nextNonce();
        const runtimeId = o.runtimeId ?? RUNTIME;
        const fields = { method: o.method, path: o.path, timestamp: ts, nonce, runtimeId, authId: o.auth, body };
        const headers: Record<string, string> = {
            'x-synco-runtime': runtimeId,
            'x-synco-timestamp': ts,
            'x-synco-nonce': nonce,
            ...(o.auth !== undefined && { 'x-synco-auth': o.auth }),
            'x-synco-signature': signRuntimeRequest(fields, o.key ?? sigKey),
        };
        return { method: o.method, path: o.path, headers, bodyB64: body.toString('base64'), now: o.now ?? TS, signedString: runtimeRequestSigningString(fields) };
    };
    const strip = (r: RequestVector): RequestVector => {
        const { signedString: _s, ...rest } = r;
        return rest;
    };

    const statusPath = `/api/runtime/v1/conversations/${CONV}/status`;
    const statusBody = '{"baseRev":12,"status":"running"}';
    const post = () => build({ method: 'POST', path: statusPath, body: statusBody, auth: AUTH });
    const getPolicy = () => build({ method: 'GET', path: '/api/runtime/v1/llm-policy' });
    const getQuery = () => build({ method: 'GET', path: '/api/runtime/v1/conversations?state=pending' });

    type Case = { name: string; expect: string } & ({ request: RequestVector } | { requests: RequestVector[] });
    const cases: Case[] = [];
    const add = (name: string, request: RequestVector, expect: string) => cases.push({ name, request, expect });

    // Exemple exact de 04 §2.2 (nonce 0x5a × 16).
    add('POST avec corps et x-synco-auth (exemple de 04 §2.2)', post(), 'ok');
    add('GET sans corps, sans x-synco-auth (AUTH = -)', getPolicy(), 'ok');
    add('GET avec chaîne de requête', getQuery(), 'ok');
    add('POST sans corps', build({ method: 'POST', path: '/api/runtime/v1/unpair' }), 'ok');

    { const r = post(); add('corps modifié d\'un octet', strip({ ...r, bodyB64: Buffer.from(statusBody.replace('12', '13')).toString('base64') }), 'rt_sig_invalid'); }
    { const r = post(); add('chemin modifié', strip({ ...r, path: statusPath.replace('/status', '/lease') }), 'rt_sig_invalid'); }
    { const r = getQuery(); add('chaîne de requête modifiée', strip({ ...r, path: '/api/runtime/v1/conversations?state=all' }), 'rt_sig_invalid'); }
    { const r = getQuery(); add('chaîne de requête retirée', strip({ ...r, path: '/api/runtime/v1/conversations' }), 'rt_sig_invalid'); }
    { const r = post(); add('méthode modifiée', strip({ ...r, method: 'PUT' }), 'rt_sig_invalid'); }
    { const r = getPolicy(); add('x-synco-auth ajouté après signature', strip({ ...r, headers: { ...r.headers, 'x-synco-auth': AUTH } }), 'rt_sig_invalid'); }
    { const r = post(); const { 'x-synco-auth': _a, ...h } = r.headers; add('x-synco-auth retiré après signature', strip({ ...r, headers: h }), 'rt_sig_invalid'); }
    { const r = post(); add('x-synco-auth modifié après signature', strip({ ...r, headers: { ...r.headers, 'x-synco-auth': '11111111-2222-4333-8444-555555555555' } }), 'rt_sig_invalid'); }
    { const r = post(); add('x-synco-runtime d\'un autre runtime enregistré', strip({ ...r, headers: { ...r.headers, 'x-synco-runtime': OTHER_RUNTIME } }), 'rt_sig_invalid'); }
    add('signé par une autre clé', strip(build({ method: 'POST', path: statusPath, body: statusBody, auth: AUTH, key: otherKey })), 'rt_sig_invalid');
    add('runtime inconnu', strip(build({ method: 'GET', path: '/api/runtime/v1/llm-policy', runtimeId: '00000000-0000-4000-8000-000000000000' })), 'rt_unknown');
    add('runtime désappairé', strip(build({ method: 'GET', path: '/api/runtime/v1/llm-policy', runtimeId: 'f0e1d2c3-b4a5-4968-8776-655443322110', key: otherKey })), 'rt_revoked');
    add('horodatage à +61 s', build({ method: 'GET', path: '/api/runtime/v1/llm-policy', ts: TS + 61 }), 'rt_clock_skew');
    add('horodatage à −61 s', build({ method: 'GET', path: '/api/runtime/v1/llm-policy', ts: TS - 61 }), 'rt_clock_skew');
    add('horodatage à +60 s', build({ method: 'GET', path: '/api/runtime/v1/llm-policy', ts: TS + 60 }), 'ok');
    add('horodatage à −60 s', build({ method: 'GET', path: '/api/runtime/v1/llm-policy', ts: TS - 60 }), 'ok');
    {
        const r = post();
        cases.push({ name: 'nonce rejoué (deuxième requête identique)', requests: [r, strip(r)], expect: 'rt_replay' });
    }
    {
        const first = build({ method: 'GET', path: '/api/runtime/v1/llm-policy' });
        const again = build({ method: 'GET', path: '/api/runtime/v1/delegations', nonce: first.headers['x-synco-nonce'] });
        cases.push({ name: 'nonce réutilisé sur une autre requête signée', requests: [first, again], expect: 'rt_replay' });
    }
    {
        const r = getPolicy();
        const { 'x-synco-signature': _s, ...h } = r.headers;
        add('en-tête de signature absent', strip({ ...r, headers: h }), 'rt_sig_missing');
    }
    { const r = getPolicy(); add('signature non b64u', strip({ ...r, headers: { ...r.headers, 'x-synco-signature': `${r.headers['x-synco-signature']!.slice(0, 85)}+` } }), 'rt_sig_missing'); }
    { const r = getPolicy(); add('signature de 63 octets', strip({ ...r, headers: { ...r.headers, 'x-synco-signature': Buffer.alloc(63, 1).toString('base64url') } }), 'rt_sig_missing'); }
    { const r = getPolicy(); add('nonce de 15 octets', strip({ ...r, headers: { ...r.headers, 'x-synco-nonce': Buffer.alloc(15, 1).toString('base64url') } }), 'rt_sig_missing'); }
    { const r = getPolicy(); add('horodatage non numérique', strip({ ...r, headers: { ...r.headers, 'x-synco-timestamp': '1795000400.5' } }), 'rt_sig_missing'); }
    { const r = getPolicy(); const { 'x-synco-runtime': _r, ...h } = r.headers; add('x-synco-runtime absent', strip({ ...r, headers: h }), 'rt_sig_missing'); }
    { const r = getPolicy(); add('x-synco-auth non conforme (a|b)', strip({ ...r, headers: { ...r.headers, 'x-synco-auth': 'a|b' } }), 'rt_sig_missing'); }
    {
        // Signature calculée sur la chaîne SANS le préfixe de domaine.
        const r = getPolicy();
        const sig = sign(null, Buffer.from(r.signedString!, 'utf8'), sigKey).toString('base64url');
        add('signature produite sans le préfixe de domaine', strip({ ...r, headers: { ...r.headers, 'x-synco-signature': sig } }), 'rt_sig_invalid');
    }

    return {
        description: 'Vecteurs des requêtes signées runtime → API, docs/plan/04 §2. Générés par synco_api tests/vectors/ai-runtime/generate.ts avec le code réel de l\'API ; ne pas modifier à la main. Un cas a soit « request », soit « requests » (requêtes successives sur le même cache anti-rejeu : toutes « ok » sauf la dernière, qui vaut « expect »). « runtimes » = registre de l\'API. « signedString » (cas valides) = chaîne signée sans le domaine « synco-rt-request-v1\\0 ». Le corps est en base64 standard (bodyB64).',
        seedHex: Buffer.alloc(32, SIG_SEED).toString('hex'),
        domain: 'synco-rt-request-v1\\0',
        runtimes: [
            { runtimeId: RUNTIME, sigPublicKey: pubB64u(sigKey), status: 'active' },
            { runtimeId: OTHER_RUNTIME, sigPublicKey: pubB64u(otherKey), status: 'active' },
            { runtimeId: 'f0e1d2c3-b4a5-4968-8776-655443322110', sigPublicKey: pubB64u(otherKey), status: 'revoked' },
        ],
        policy: { max_clock_drift_secs: 60, nonce_ttl_secs: 120 },
        cases,
    };
}

export function buildVectors() {
    return {
        'tickets-runtime.json': runtimeTickets(),
        'tickets-gateway.json': gatewayTickets(),
        'internal-requests.json': internalRequests(),
    };
}

export const VECTORS_DIR = dirname(fileURLToPath(import.meta.url));

if (import.meta.main) {
    for (const [file, content] of Object.entries(buildVectors())) {
        writeFileSync(join(VECTORS_DIR, file), `${JSON.stringify(content, null, 2)}\n`);
        console.log(`écrit ${file} (${content.cases.length} cas)`);
    }
}
