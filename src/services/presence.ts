import type { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import type { UserStatus } from "@/types/types.js";
import { ok, fail, type ServiceResult } from "./ai/serviceResult.js";

// Presence state kept in-process, keyed by userId. Same limitation as the
// rate limiter in websocket/ws.ts: a multi-instance deployment would need a
// shared store (e.g. Redis) to track connections across processes. Not
// applicable to this single-instance deployment (see docker-compose.yml).
//
// `attentive` is distinct from `foreground` (which drives the visible status, with a 60 s grace on
// mobile): it says the screen behind this socket is really being looked at right now (visible,
// focused window, recent input on desktop/web; app in the foreground on mobile). It only decides
// whether a push/e-mail is still needed for a conversation that socket has open. It starts false:
// a client that never sends `presence:attention` (older build) keeps receiving every push.
type SocketEntry = { foreground: boolean; attentive: boolean; socket: Socket };
const userSockets = new Map<string, Map<string, SocketEntry>>();
const offlineGraceTimers = new Map<string, NodeJS.Timeout>();
const OFFLINE_GRACE_MS = 8_000;

// Serializes the read-modify-write on User.data per user so that two
// near-simultaneous connection/disconnection/status events for the same
// user can't clobber each other's writes.
const userLocks = new Map<string, Promise<unknown>>();
function withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const prev = userLocks.get(userId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    userLocks.set(userId, next.catch(() => undefined));
    return next;
}

function computeLiveStatus(preference: UserStatus, anyForeground: boolean): UserStatus {
    if (preference !== 'online') return preference; // dnd / idle / offline are manual overrides, never auto-adjusted
    return anyForeground ? 'online' : 'idle';
}

function orgRoomsOf(socket: Socket): string[] {
    return Array.from(socket.rooms).filter((r): r is string => typeof r === 'string' && r.startsWith('org:'));
}

async function writeStatus(userId: string, patch: Record<string, unknown>) {
    return withUserLock(userId, async () => {
        const user = await prisma.user.findUnique({ where: { id: userId }, select: { data: true } });
        if (!user) return null;
        const data = { ...(user.data as object ?? {}), ...patch };
        await prisma.user.update({ where: { id: userId }, data: { data } });
        return data as { status?: UserStatus; lastStatus?: UserStatus };
    });
}

function broadcastStatus(io: Server, orgRooms: string[], userId: string, status: UserStatus) {
    orgRooms.forEach(room => io.to(room).emit('user-status-changed', { userId, status }));
}

export async function registerConnection(io: Server, socket: Socket) {
    const userId = socket.data.userId as string;
    if (!userId) return;

    const existingTimer = offlineGraceTimers.get(userId);
    if (existingTimer) {
        clearTimeout(existingTimer);
        offlineGraceTimers.delete(userId);
    }

    let sockets = userSockets.get(userId);
    if (!sockets) {
        sockets = new Map();
        userSockets.set(userId, sockets);
    }
    sockets.set(socket.id, { foreground: true, attentive: false, socket });

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { data: true } });
    const preference = ((user?.data as { lastStatus?: UserStatus })?.lastStatus) || 'online';
    const liveStatus = computeLiveStatus(preference, true);

    await writeStatus(userId, { status: liveStatus, lastStatus: preference });

    const orgRooms = orgRoomsOf(socket);
    broadcastStatus(io, orgRooms, userId, liveStatus);
}

// Recomputes the user's live status from their preference and the
// foreground state of whichever connections remain, and persists/broadcasts
// only if it actually changed.
async function recomputeLiveStatus(io: Server, userId: string, orgRooms: string[], anyForeground: boolean) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { data: true } });
    const preference = ((user?.data as { lastStatus?: UserStatus })?.lastStatus) || 'online';
    const liveStatus = computeLiveStatus(preference, anyForeground);
    const currentStatus = (user?.data as { status?: UserStatus })?.status;
    if (currentStatus === liveStatus) return;

    await writeStatus(userId, { status: liveStatus });
    broadcastStatus(io, orgRooms, userId, liveStatus);
}

export async function unregisterConnection(io: Server, socket: Socket) {
    const userId = socket.data.userId as string;
    if (!userId) return;

    const orgRooms = orgRoomsOf(socket);

    const sockets = userSockets.get(userId);
    sockets?.delete(socket.id);
    if (sockets && sockets.size === 0) userSockets.delete(userId);

    if (sockets && sockets.size > 0) {
        // Still connected elsewhere (other tab/device) — stay live, but the
        // remaining connections may all be backgrounded now that this one
        // (possibly the only foreground one) is gone.
        const anyForeground = Array.from(sockets.values()).some(s => s.foreground);
        await recomputeLiveStatus(io, userId, orgRooms, anyForeground);
        return;
    }

    const timer = setTimeout(async () => {
        offlineGraceTimers.delete(userId);
        if (userSockets.has(userId)) return; // reconnected during the grace period

        await writeStatus(userId, { status: 'offline' }); // lastStatus untouched
        broadcastStatus(io, orgRooms, userId, 'offline');
    }, OFFLINE_GRACE_MS);

    offlineGraceTimers.set(userId, timer);
}

export async function setManualStatus(io: Server, socket: Socket, status: UserStatus) {
    const userId = socket.data.userId as string;
    if (!userId) return;

    await writeStatus(userId, { status, lastStatus: status });

    const orgRooms = orgRoomsOf(socket);
    broadcastStatus(io, orgRooms, userId, status);
}

/** Longueur maximale d'un message de statut : c'est un texte que voient tous les membres des organisations. */
export const STATUS_MESSAGE_MAX_LENGTH = 100;
const STATUS_MESSAGE_MAX_MS = 30 * 24 * 60 * 60 * 1000;

/** Texte de statut : sans caractères de contrôle ni de direction, espaces ramenés à un. Vide = pas de message. */
export function cleanStatusMessage(text: string): string {
    return text
        .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Message de statut lisible à `now` : absent s'il est échu. Les lecteurs de `User.data` passent par là. */
export function activeStatusMessage(data: unknown, now: number = Date.now()): string | null {
    const d = (data && typeof data === 'object' ? data : {}) as { statusMessage?: unknown; statusMessageUntil?: unknown };
    if (typeof d.statusMessage !== 'string' || !d.statusMessage) return null;
    if (typeof d.statusMessageUntil === 'string' && Date.parse(d.statusMessageUntil) <= now) return null;
    return d.statusMessage;
}

/** Clés de `User.data` que voient les autres membres : le statut vivant et le message encore valide. Rien d'autre. */
export function publicUserData(data: unknown, now: number = Date.now()): { status?: UserStatus; statusMessage?: string; statusMessageUntil?: string } {
    const d = (data && typeof data === 'object' ? data : {}) as { status?: unknown; statusMessageUntil?: unknown };
    const out: { status?: UserStatus; statusMessage?: string; statusMessageUntil?: string } = {};
    if (typeof d.status === 'string' && ['online', 'idle', 'dnd', 'offline'].includes(d.status)) out.status = d.status as UserStatus;
    const message = activeStatusMessage(data, now);
    if (message) {
        out.statusMessage = message;
        if (typeof d.statusMessageUntil === 'string') out.statusMessageUntil = d.statusMessageUntil;
    }
    return out;
}

/**
 * Change son propre statut hors socket (outil de l'agent) : même effet que `update-status` (préférence
 * `lastStatus`, diffusion aux organisations de l'utilisateur). Le message de statut n'est pas touché.
 * Sans connexion en cours, seule la préférence est enregistrée : la reconnexion en déduit le statut réel, et
 * rien n'est diffusé (un « en ligne » sans appareil connecté resterait faux jusqu'au redémarrage).
 */
export async function setOwnStatus(
    io: Server,
    userId: string,
    status: UserStatus,
): Promise<ServiceResult<{ status: UserStatus }>> {
    const connected = userSockets.get(userId);
    const anyForeground = !!connected && Array.from(connected.values()).some(s => s.foreground);
    const live: UserStatus = connected && connected.size > 0 ? computeLiveStatus(status, anyForeground) : 'offline';

    const written = await writeStatus(userId, {
        ...(connected && connected.size > 0 ? { status: live } : {}),
        lastStatus: status,
    });
    if (!written) return fail(404, 'User not found');

    if (connected && connected.size > 0) {
        const memberships = await prisma.orgMember.findMany({ where: { userId }, select: { organizationId: true }, take: 200 });
        broadcastStatus(io, memberships.map(m => `org:${m.organizationId}`), userId, live);
    }
    return ok({ status: live });
}

/**
 * Pose ou retire son message de statut, texte visible de tous les membres des organisations : nettoyé, borné,
 * échéance dans les 30 jours. `message` absent = effacer.
 */
export async function setOwnStatusMessage(
    userId: string,
    custom: { message?: string; until?: Date },
    now: number = Date.now(),
): Promise<ServiceResult<{ message: string | null; until: string | null }>> {
    const message = custom.message === undefined ? '' : cleanStatusMessage(custom.message).slice(0, STATUS_MESSAGE_MAX_LENGTH);
    if (custom.message !== undefined && !message) return fail(400, 'Message de statut vide.');
    if (custom.until && !message) return fail(400, "Une échéance n'a de sens qu'avec un message.");
    if (custom.until && (custom.until.getTime() <= now || custom.until.getTime() > now + STATUS_MESSAGE_MAX_MS)) {
        return fail(400, "L'échéance doit être future et dans les 30 jours.");
    }
    const until = custom.until ? custom.until.toISOString() : null;
    const written = await writeStatus(userId, { statusMessage: message || null, statusMessageUntil: until });
    if (!written) return fail(404, 'User not found');
    return ok({ message: message || null, until });
}

async function setForegroundState(io: Server, socket: Socket, foreground: boolean) {
    const userId = socket.data.userId as string;
    if (!userId) return;

    const sockets = userSockets.get(userId);
    const entry = sockets?.get(socket.id);
    if (!entry) return;
    entry.foreground = foreground;

    const anyForeground = Array.from(sockets!.values()).some(s => s.foreground);
    const orgRooms = orgRoomsOf(socket);
    await recomputeLiveStatus(io, userId, orgRooms, anyForeground);
}

/** `presence:attention` : ce socket est-il réellement regardé (cf. SocketEntry). Ne touche pas au statut. */
export function setAttention(socket: Socket, attentive: boolean) {
    const entry = userSockets.get(socket.data.userId as string)?.get(socket.id);
    if (entry) entry.attentive = attentive;
}

/**
 * L'utilisateur a-t-il cette conversation (room `thread:<id>` ou `dm:<a>_<b>`) ouverte sur un écran qu'il regarde ?
 * Si oui, le message est déjà sous ses yeux : ni push mobile ni e-mail (notificationService).
 */
export function isWatchingRoom(userId: string, room: string): boolean {
    const sockets = userSockets.get(userId);
    if (!sockets) return false;
    for (const { attentive, socket } of sockets.values()) {
        if (attentive && socket.connected && socket.rooms.has(room)) return true;
    }
    return false;
}

export function setBackground(io: Server, socket: Socket) {
    return setForegroundState(io, socket, false);
}

export function setForeground(io: Server, socket: Socket) {
    return setForegroundState(io, socket, true);
}

// Run once at server startup: after a crash/ungraceful restart, users left
// "online"/"dnd"/"idle" in the DB from a previous process are no longer
// actually connected. lastStatus (their real preference) is left untouched
// so it's restored correctly the next time they reconnect.
export async function reconcileStaleStatuses() {
    const users = await prisma.user.findMany({ select: { id: true, data: true } });
    const stale = users.filter(u => (u.data as { status?: UserStatus } | null)?.status !== 'offline');

    if (stale.length === 0) {
        console.log('[Presence] No stale status rows to reconcile.');
        return;
    }

    await prisma.$transaction(
        stale.map(u => prisma.user.update({
            where: { id: u.id },
            data: { data: { ...(u.data as object ?? {}), status: 'offline' } },
        }))
    );
    console.log(`[Presence] Reconciled ${stale.length} stale status row(s) to offline on startup.`);
}
