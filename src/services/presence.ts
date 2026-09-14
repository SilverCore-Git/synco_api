import type { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import type { UserStatus } from "@/types/types.js";

// Presence state kept in-process, keyed by userId. Same limitation as the
// rate limiter in websocket/ws.ts: a multi-instance deployment would need a
// shared store (e.g. Redis) to track connections across processes. Not
// applicable to this single-instance deployment (see docker-compose.yml).
const userSockets = new Map<string, Map<string, { foreground: boolean }>>();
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
    sockets.set(socket.id, { foreground: true });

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
