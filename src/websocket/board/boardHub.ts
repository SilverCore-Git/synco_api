/**
 * Sessions de tableau blanc collaboratif (relais chiffré de bout en bout).
 *
 * Le serveur ne fait que relayer : il ne lit jamais le contenu (opérations, curseurs, images, clé de session),
 * qui est chiffré côté client en AES-256-GCM avec une clé de session (BSK) emballée par la clé du space ou du
 * salon. Il garde, en mémoire et le temps de la session seulement :
 *   - qui est sur quel tableau (salon `board:<fileId>`), avec son droit d'écrire ;
 *   - la BSK emballée (premier dépôt gagnant), effacée quand le dernier participant part.
 * Il contrôle les droits à l'entrée (lecture du fichier) et à chaque opération (écriture), limite le débit et
 * la taille des messages, et renouvelle la session (nouvel identifiant, clé effacée) quand un participant perd
 * l'accès ou que la clé du space/salon tourne.
 *
 * Module sans socket ni base : les contrôles d'accès sont injectés (testable, cf. boardHub.test.ts).
 */

export const BOARD_LIMITS = {
    maxSessions: 5000,
    maxParticipants: 100,
    maxBoardsPerSocket: 4,
    /** Corps chiffré d'un message, en caractères base64 (~192 Kio binaires) ; l'enveloppe globale du socket est à 500 Ko. */
    maxBodyChars: 256 * 1024,
    maxPointerBodyChars: 2048,
    /** Réservé à ML-DSA-65 (signature de 3309 octets, ~4,4 Ko en base64). */
    maxSigChars: 8192,
    maxWrappedKeyChars: 512,
    /** Droit d'écrire revérifié au plus tard après ce délai (les révocations l'invalident tout de suite). */
    writeCheckTtlMs: 5000,
    ops: { perSecond: 30, burst: 90 },
    pointers: { perSecond: 40, burst: 60 },
    control: { perSecond: 5, burst: 20 },
    bytesPerSecond: 2 * 1024 * 1024,
} as const;

export type BoardError =
    | 'invalid' | 'not_found' | 'forbidden' | 'read_only' | 'rate_limited' | 'too_large'
    | 'full' | 'stale_session' | 'not_joined' | 'no_peer';

export type Result<T> = ({ ok: true } & T) | { ok: false; error: BoardError };

/** Accès d'un utilisateur à un fichier ; `null` = introuvable ou hors périmètre (MP, support, sans conteneur). */
export interface BoardAccess { read: boolean; write: boolean; spaceId: string | null; threadId: string | null }

export interface BoardDeps {
    resolveAccess(userId: string, fileId: string): Promise<BoardAccess | null>;
    newSessionId(): string;
    now(): number;
}

/** BSK emballée par la KEK du fichier (AES-256-GCM) : opaque pour le serveur. */
export interface WrappedKey { keyVersion: number; iv: string; ct: string }

/** Message chiffré tel que relayé (le serveur ajoute l'expéditeur authentifié). */
export interface BoardEnvelope {
    fileId: string;
    sessionId: string;
    v: number;
    type: string;
    /** Instance cliente de l'expéditeur (un onglet) : ses `seq` sont comptés par (utilisateur, cid). Dans l'AAD. */
    cid: string;
    seq?: number;
    body: string;
    sig: string;
    to?: string;
}

export interface Peer { userId: string; socketId: string; canWrite: boolean }

class TokenBucket {
    private tokens: number;
    private last: number;
    constructor(private readonly rate: number, private readonly burst: number, now: number) {
        this.tokens = burst;
        this.last = now;
    }
    take(now: number, n = 1): boolean {
        this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
        this.last = now;
        if (this.tokens < n) return false;
        this.tokens -= n;
        return true;
    }
}

interface Participant {
    socketId: string;
    userId: string;
    canWrite: boolean;
    writeCheckedAt: number;
    ops: TokenBucket;
    pointers: TokenBucket;
    control: TokenBucket;
    bytes: TokenBucket;
}

interface Session {
    fileId: string;
    sessionId: string;
    spaceId: string | null;
    threadId: string | null;
    wrappedKey: WrappedKey | null;
    participants: Map<string, Participant>;
}

/** Ce qu'il faut annoncer après une revérification ou une rotation. */
export interface Renewal { fileId: string; sessionId: string; evicted: Peer[]; changedWriters: Peer[] }

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CID = /^[A-Za-z0-9_-]{8,32}$/;
const TYPE = /^[a-z][a-z0-9-]{0,31}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const isB64 = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && BASE64.test(v);

export function parseWrappedKey(raw: unknown): WrappedKey | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const { keyVersion, iv, ct } = raw as Record<string, unknown>;
    if (!Number.isSafeInteger(keyVersion) || (keyVersion as number) < 0) return null;
    // IV de 12 octets (16 caractères) ; clé de 32 octets + étiquette GCM de 16 (64 caractères).
    if (!isB64(iv, 24) || !isB64(ct, BOARD_LIMITS.maxWrappedKeyChars) || (ct as string).length < 8) return null;
    return { keyVersion: keyVersion as number, iv: iv as string, ct: ct as string };
}

/**
 * Forme d'une enveloppe, sans jamais lire le contenu chiffré. `kind` fixe les types admis et l'exigence de `seq`.
 * Un futur `v: 2` (signature ML-DSA-65 dans `sig`) passe tel quel : c'est le client qui vérifie.
 */
export function parseEnvelope(raw: unknown, kind: 'op' | 'pointer' | 'snapshot'): BoardEnvelope | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const r = raw as Record<string, unknown>;
    if (!isId(r.fileId) || !isId(r.sessionId)) return null;
    if (!Number.isSafeInteger(r.v) || (r.v as number) < 1 || (r.v as number) > 9) return null;
    if (typeof r.type !== 'string' || !TYPE.test(r.type)) return null;
    const allowed = kind === 'op' ? ['op', 'file-chunk'] : kind === 'snapshot' ? ['snapshot', 'file-chunk'] : ['pointer'];
    if (!allowed.includes(r.type)) return null;
    if (typeof r.cid !== 'string' || !CID.test(r.cid)) return null;
    const maxBody = kind === 'pointer' ? BOARD_LIMITS.maxPointerBodyChars : BOARD_LIMITS.maxBodyChars;
    if (!isB64(r.body, maxBody) || (r.body as string).length === 0) return null;
    const sig = r.sig === undefined ? '' : r.sig;
    if (!isB64(sig, BOARD_LIMITS.maxSigChars)) return null;
    // Obligatoire pour les opérations et l'état complet ; facultatif pour un curseur (le plus récent l'emporte).
    let seq: number | undefined;
    if (kind !== 'pointer' || r.seq !== undefined) {
        if (!Number.isSafeInteger(r.seq) || (r.seq as number) < 0) return null;
        seq = r.seq as number;
    }
    let to: string | undefined;
    if (kind === 'snapshot') {
        if (typeof r.to !== 'string' || r.to.length === 0 || r.to.length > 64) return null;
        to = r.to;
    }
    return {
        fileId: r.fileId as string, sessionId: r.sessionId as string, v: r.v as number, type: r.type as string, cid: r.cid as string,
        ...(seq !== undefined ? { seq } : {}), body: r.body as string, sig: sig as string, ...(to ? { to } : {}),
    };
}

export class BoardHub {
    private readonly sessions = new Map<string, Session>();
    private readonly socketBoards = new Map<string, Set<string>>();

    constructor(private readonly deps: BoardDeps) {}

    // ── Entrée / sortie ──────────────────────────────────────────────────────

    async join(socketId: string, userId: string, fileId: unknown): Promise<Result<{
        fileId: string; sessionId: string; canWrite: boolean; wrappedKey: WrappedKey | null; peers: Peer[]; rejoined: boolean;
    }>> {
        if (!isId(fileId)) return { ok: false, error: 'invalid' };
        const access = await this.deps.resolveAccess(userId, fileId);
        if (!access) return { ok: false, error: 'not_found' };
        if (!access.read) return { ok: false, error: 'forbidden' };

        const mine = this.socketBoards.get(socketId) ?? new Set<string>();
        let session = this.sessions.get(fileId);
        const rejoined = !!session?.participants.has(socketId);
        if (!rejoined) {
            if (mine.size >= BOARD_LIMITS.maxBoardsPerSocket) return { ok: false, error: 'full' };
            if (session && session.participants.size >= BOARD_LIMITS.maxParticipants) return { ok: false, error: 'full' };
            if (!session && this.sessions.size >= BOARD_LIMITS.maxSessions) return { ok: false, error: 'full' };
        }
        if (!session) {
            session = {
                fileId, sessionId: this.deps.newSessionId(), spaceId: access.spaceId, threadId: access.threadId,
                wrappedKey: null, participants: new Map(),
            };
            this.sessions.set(fileId, session);
        }
        const now = this.deps.now();
        const existing = session.participants.get(socketId);
        session.participants.set(socketId, existing
            ? { ...existing, canWrite: access.write, writeCheckedAt: now }
            : {
                socketId, userId, canWrite: access.write, writeCheckedAt: now,
                ops: new TokenBucket(BOARD_LIMITS.ops.perSecond, BOARD_LIMITS.ops.burst, now),
                pointers: new TokenBucket(BOARD_LIMITS.pointers.perSecond, BOARD_LIMITS.pointers.burst, now),
                control: new TokenBucket(BOARD_LIMITS.control.perSecond, BOARD_LIMITS.control.burst, now),
                bytes: new TokenBucket(BOARD_LIMITS.bytesPerSecond, BOARD_LIMITS.bytesPerSecond, now),
            });
        mine.add(fileId);
        this.socketBoards.set(socketId, mine);
        return {
            ok: true, fileId, sessionId: session.sessionId, canWrite: access.write, wrappedKey: session.wrappedKey,
            peers: this.peersOf(session).filter((p) => p.socketId !== socketId), rejoined,
        };
    }

    /** Sortie d'un tableau. `closed` : plus personne, la session et sa clé sont effacées. */
    leave(socketId: string, fileId: unknown): { left: boolean; closed: boolean; peer?: Peer } {
        if (typeof fileId !== 'string') return { left: false, closed: false };
        const session = this.sessions.get(fileId);
        const p = session?.participants.get(socketId);
        if (!session || !p) return { left: false, closed: false };
        session.participants.delete(socketId);
        this.socketBoards.get(socketId)?.delete(fileId);
        if (this.socketBoards.get(socketId)?.size === 0) this.socketBoards.delete(socketId);
        const closed = session.participants.size === 0;
        if (closed) this.sessions.delete(fileId);
        return { left: true, closed, peer: { userId: p.userId, socketId, canWrite: p.canWrite } };
    }

    /** Déconnexion : sort de tous les tableaux. */
    leaveAll(socketId: string): { fileId: string; closed: boolean; peer: Peer }[] {
        const out: { fileId: string; closed: boolean; peer: Peer }[] = [];
        for (const fileId of [...(this.socketBoards.get(socketId) ?? [])]) {
            const r = this.leave(socketId, fileId);
            if (r.left && r.peer) out.push({ fileId, closed: r.closed, peer: r.peer });
        }
        return out;
    }

    // ── Clé de session ───────────────────────────────────────────────────────

    /**
     * Dépôt de la BSK emballée, « si absente » : le premier dépôt de la session gagne, les suivants reçoivent la
     * clé gagnante (`created: false`) et l'adoptent. JavaScript est monothread : test et écriture sont atomiques.
     */
    setKey(socketId: string, raw: unknown): Result<{ fileId: string; sessionId: string; wrappedKey: WrappedKey; created: boolean }> {
        const r = raw as Record<string, unknown> | null;
        const ctx = this.participant(socketId, r?.fileId, r?.sessionId);
        if (!ctx.ok) return ctx;
        if (!ctx.p.control.take(this.deps.now())) return { ok: false, error: 'rate_limited' };
        const key = parseWrappedKey(r?.wrappedKey);
        if (!key) return { ok: false, error: 'invalid' };
        const created = ctx.session.wrappedKey === null;
        if (created) ctx.session.wrappedKey = key;
        return { ok: true, fileId: ctx.session.fileId, sessionId: ctx.session.sessionId, wrappedKey: ctx.session.wrappedKey!, created };
    }

    // ── Messages ─────────────────────────────────────────────────────────────

    /** Opération (ou morceau d'image) : écrivain seulement, droit revérifié, débit et taille bornés. */
    async checkOp(socketId: string, raw: unknown): Promise<Result<{ envelope: BoardEnvelope; from: Peer }>> {
        const envelope = parseEnvelope(raw, 'op');
        if (!envelope) return { ok: false, error: this.tooLarge(raw) ? 'too_large' : 'invalid' };
        const ctx = this.participant(socketId, envelope.fileId, envelope.sessionId);
        if (!ctx.ok) return ctx;
        if (!(await this.ensureWriter(ctx.session, ctx.p))) return { ok: false, error: 'read_only' };
        const now = this.deps.now();
        if (!ctx.p.ops.take(now) || !ctx.p.bytes.take(now, envelope.body.length)) return { ok: false, error: 'rate_limited' };
        return { ok: true, envelope, from: this.peer(ctx.p) };
    }

    /** Curseur : tout participant (un lecteur montre aussi où il regarde), débit borné. */
    checkPointer(socketId: string, raw: unknown): Result<{ envelope: BoardEnvelope; from: Peer }> {
        const envelope = parseEnvelope(raw, 'pointer');
        if (!envelope) return { ok: false, error: 'invalid' };
        const ctx = this.participant(socketId, envelope.fileId, envelope.sessionId);
        if (!ctx.ok) return ctx;
        if (!ctx.p.pointers.take(this.deps.now())) return { ok: false, error: 'rate_limited' };
        return { ok: true, envelope, from: this.peer(ctx.p) };
    }

    /**
     * Demande d'état complet par un arrivant : adressée à un écrivain présent (celui demandé s'il est écrivain,
     * sinon le plus ancien). Rend la socket cible.
     */
    snapshotRequest(socketId: string, raw: unknown): Result<{ fileId: string; sessionId: string; target: string; from: Peer }> {
        const r = raw as Record<string, unknown> | null;
        const ctx = this.participant(socketId, r?.fileId, r?.sessionId);
        if (!ctx.ok) return ctx;
        if (!ctx.p.control.take(this.deps.now())) return { ok: false, error: 'rate_limited' };
        const writers = [...ctx.session.participants.values()].filter((p) => p.canWrite && p.socketId !== socketId);
        const wanted = typeof r?.to === 'string' ? writers.find((p) => p.socketId === r.to) : undefined;
        const target = wanted ?? writers[0];
        if (!target) return { ok: false, error: 'no_peer' };
        return { ok: true, fileId: ctx.session.fileId, sessionId: ctx.session.sessionId, target: target.socketId, from: this.peer(ctx.p) };
    }

    /** Morceau d'état complet envoyé par un écrivain à UN participant du même tableau. */
    async checkSnapshot(socketId: string, raw: unknown): Promise<Result<{ envelope: BoardEnvelope; from: Peer }>> {
        const envelope = parseEnvelope(raw, 'snapshot');
        if (!envelope) return { ok: false, error: this.tooLarge(raw) ? 'too_large' : 'invalid' };
        const ctx = this.participant(socketId, envelope.fileId, envelope.sessionId);
        if (!ctx.ok) return ctx;
        if (!ctx.session.participants.has(envelope.to!) || envelope.to === socketId) return { ok: false, error: 'not_joined' };
        if (!(await this.ensureWriter(ctx.session, ctx.p))) return { ok: false, error: 'read_only' };
        const now = this.deps.now();
        if (!ctx.p.ops.take(now) || !ctx.p.bytes.take(now, envelope.body.length)) return { ok: false, error: 'rate_limited' };
        return { ok: true, envelope, from: this.peer(ctx.p) };
    }

    // ── Révocations ──────────────────────────────────────────────────────────

    /**
     * Revérifie l'accès des participants (tous, ou ceux des utilisateurs donnés) : qui a perdu la lecture est
     * évincé, le droit d'écrire est mis à jour. Toute éviction renouvelle la session (nouvel identifiant, clé
     * effacée) : l'évincé ne peut pas déchiffrer ce qui suit, même s'il gardait l'ancienne clé.
     */
    async revalidate(userIds?: Iterable<string>): Promise<Renewal[]> {
        const only = userIds ? new Set(userIds) : null;
        const renewals: Renewal[] = [];
        for (const session of [...this.sessions.values()]) {
            const targets = [...session.participants.values()].filter((p) => !only || only.has(p.userId));
            if (targets.length === 0) continue;
            const evicted: Peer[] = [];
            const changedWriters: Peer[] = [];
            const byUser = new Map<string, BoardAccess | null>();
            for (const p of targets) {
                if (!byUser.has(p.userId)) byUser.set(p.userId, await this.deps.resolveAccess(p.userId, session.fileId));
                const access = byUser.get(p.userId)!;
                if (!this.sessions.has(session.fileId) || !session.participants.has(p.socketId)) continue;
                if (!access?.read) {
                    evicted.push(this.peer(p));
                    this.leave(p.socketId, session.fileId);
                } else if (access.write !== p.canWrite) {
                    p.canWrite = access.write;
                    p.writeCheckedAt = this.deps.now();
                    changedWriters.push(this.peer(p));
                }
            }
            if (evicted.length > 0 && this.sessions.has(session.fileId)) {
                renewals.push({ ...this.renew(session), evicted, changedWriters });
            } else if (evicted.length > 0 || changedWriters.length > 0) {
                renewals.push({ fileId: session.fileId, sessionId: session.sessionId, evicted, changedWriters });
            }
        }
        return renewals;
    }

    /** Rotation de la clé d'un space ou d'un salon : nouvelle session (et nouvelle BSK) pour ses tableaux. */
    renewForContainer(kind: 'space' | 'thread', ref: string): Renewal[] {
        const out: Renewal[] = [];
        for (const session of this.sessions.values()) {
            const match = kind === 'space' ? session.spaceId === ref : session.threadId === ref;
            if (match) out.push({ ...this.renew(session), evicted: [], changedWriters: [] });
        }
        return out;
    }

    /** Fichier supprimé : la session se ferme, tout le monde sort. */
    close(fileId: string): Peer[] {
        const session = this.sessions.get(fileId);
        if (!session) return [];
        const peers = this.peersOf(session);
        for (const p of peers) this.leave(p.socketId, fileId);
        return peers;
    }

    // ── Lecture (tests, diagnostic) ──────────────────────────────────────────

    sessionOf(fileId: string): { sessionId: string; wrappedKey: WrappedKey | null; peers: Peer[] } | null {
        const s = this.sessions.get(fileId);
        return s ? { sessionId: s.sessionId, wrappedKey: s.wrappedKey, peers: this.peersOf(s) } : null;
    }

    get sessionCount(): number { return this.sessions.size; }

    // ── Interne ──────────────────────────────────────────────────────────────

    private renew(session: Session): { fileId: string; sessionId: string } {
        session.sessionId = this.deps.newSessionId();
        session.wrappedKey = null;
        return { fileId: session.fileId, sessionId: session.sessionId };
    }

    private participant(socketId: string, fileId: unknown, sessionId: unknown):
        { ok: true; session: Session; p: Participant } | { ok: false; error: BoardError } {
        if (!isId(fileId) || !isId(sessionId)) return { ok: false, error: 'invalid' };
        const session = this.sessions.get(fileId);
        const p = session?.participants.get(socketId);
        if (!session || !p) return { ok: false, error: 'not_joined' };
        // Message d'une session précédente (renouvelée entre-temps) : refusé, le client doit changer de clé.
        if (session.sessionId !== sessionId) return { ok: false, error: 'stale_session' };
        return { ok: true, session, p };
    }

    private async ensureWriter(session: Session, p: Participant): Promise<boolean> {
        const now = this.deps.now();
        if (now - p.writeCheckedAt > BOARD_LIMITS.writeCheckTtlMs) {
            const access = await this.deps.resolveAccess(p.userId, session.fileId);
            p.canWrite = !!access?.read && !!access.write;
            p.writeCheckedAt = now;
        }
        return p.canWrite;
    }

    private tooLarge(raw: unknown): boolean {
        const body = (raw as { body?: unknown } | null)?.body;
        return typeof body === 'string' && body.length > BOARD_LIMITS.maxBodyChars;
    }

    private peer(p: Participant): Peer {
        return { userId: p.userId, socketId: p.socketId, canWrite: p.canWrite };
    }

    private peersOf(session: Session): Peer[] {
        return [...session.participants.values()].map((p) => this.peer(p));
    }
}
