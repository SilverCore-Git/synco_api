import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import { requireThreadAccess } from "@/utils/access.js";
import { messageHistoryIncludeLite } from "./thread.js";
import { dmConversationWhere, dmHistorySelect, sharesOrgWith } from "./dm.js";

/**
 * Messages épinglés des salons et des DM.
 *
 * - pins:status  : nombre d'épingles, date de la plus récente et dernière
 *                  consultation du panneau (point rouge de l'en-tête) ;
 * - pins:list    : messages épinglés (chiffrés, même forme que l'historique),
 *                  du plus récemment épinglé au plus ancien ;
 * - pins:toggle  : épingle / désépingle, diffusé à la salle de la
 *                  conversation (message-pin-updated / dm:message-pin-updated) ;
 * - pins:seen    : l'utilisateur a ouvert le panneau.
 *
 * Droits : dans un salon, lire (READ) pour consulter, MESSAGE_PIN pour
 * épingler ; dans un DM, les deux participants.
 */

/** Au-delà, il faut désépingler avant d'épingler (même ordre de grandeur que Discord). */
export const MAX_PINS_PER_CONVERSATION = 50;

type Target = { threadId?: unknown; recipientId?: unknown };

type Conversation =
    | { kind: "thread"; threadId: string; key: string; canPin: boolean }
    | { kind: "dm"; recipientId: string; key: string; canPin: boolean };

type Resolved = { ok: true; conv: Conversation } | { ok: false; error: string };

const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;

export const dmConversationKey = (a: string, b: string) => `dm:${[a, b].sort().join("_")}`;

async function resolveConversation(userId: string, target: Target): Promise<Resolved> {
    if (isId(target?.threadId)) {
        const threadId = target.threadId;
        const access = await requireThreadAccess(userId, threadId);
        if (!access.ok) return { ok: false, error: "Accès refusé au salon." };
        const perms = access.perm.permissions;
        if (!access.perm.isOwner && !perms["READ"]) {
            return { ok: false, error: "Vous n'avez pas la permission de lire ce salon." };
        }
        return {
            ok: true,
            conv: {
                kind: "thread",
                threadId,
                key: `thread:${threadId}`,
                canPin: access.perm.isOwner || !!access.perm.permissions['MESSAGE_PIN'],
            },
        };
    }
    if (isId(target?.recipientId)) {
        const recipientId = target.recipientId;
        // Même règle que join-dm : on ne consulte que les conversations
        // avec quelqu'un qui partage une organisation.
        if (recipientId !== userId && !(await sharesOrgWith(userId, recipientId))) {
            return { ok: false, error: "Impossible d'accéder à cette conversation." };
        }
        return {
            ok: true,
            conv: { kind: "dm", recipientId, key: dmConversationKey(userId, recipientId), canPin: true },
        };
    }
    return { ok: false, error: "Conversation invalide." };
}

const pinnedWhere = (userId: string, conv: Conversation) =>
    conv.kind === "thread"
        ? { threadId: conv.threadId, pinnedAt: { not: null } }
        : { ...dmConversationWhere(userId, conv.recipientId), pinnedAt: { not: null } };

async function countPins(userId: string, conv: Conversation): Promise<number> {
    return conv.kind === "thread"
        ? prisma.message.count({ where: pinnedWhere(userId, conv) as any })
        : prisma.dMMessage.count({ where: pinnedWhere(userId, conv) as any });
}

async function markSeen(userId: string, key: string, at = new Date()) {
    await prisma.pinnedMessagesSeen.upsert({
        where: { userId_conversationKey: { userId, conversationKey: key } },
        create: { userId, conversationKey: key, seenAt: at },
        update: { seenAt: at },
    });
}

export default (io: Server, socket: Socket) => {

    socket.on("pins:status", async (target: Target, ack?: (res: any) => void) => {
        if (typeof ack !== "function") return;
        try {
            const userId = socket.data.userId;
            if (!userId) return ack({ error: "Non autorisé." });

            const r = await resolveConversation(userId, target);
            if (!r.ok) return ack({ error: r.error });
            const { conv } = r;

            const where = pinnedWhere(userId, conv) as any;
            const [count, latest, seen] = await Promise.all([
                countPins(userId, conv),
                conv.kind === "thread"
                    ? prisma.message.findFirst({ where, orderBy: { pinnedAt: "desc" }, select: { pinnedAt: true, pinnedById: true } })
                    : prisma.dMMessage.findFirst({ where, orderBy: { pinnedAt: "desc" }, select: { pinnedAt: true, pinnedById: true } }),
                prisma.pinnedMessagesSeen.findUnique({
                    where: { userId_conversationKey: { userId, conversationKey: conv.key } },
                    select: { seenAt: true },
                }),
            ]);

            ack({
                count,
                latestPinnedAt: latest?.pinnedAt ?? null,
                latestPinnedById: latest?.pinnedById ?? null,
                seenAt: seen?.seenAt ?? null,
                canPin: conv.canPin,
            });
        } catch (e) {
            console.error("Erreur pins:status", e);
            ack({ error: "Erreur interne du serveur." });
        }
    });

    socket.on("pins:list", async (target: Target, ack?: (res: any) => void) => {
        if (typeof ack !== "function") return;
        try {
            const userId = socket.data.userId;
            if (!userId) return ack({ error: "Non autorisé." });

            const r = await resolveConversation(userId, target);
            if (!r.ok) return ack({ error: r.error });
            const { conv } = r;

            const where = pinnedWhere(userId, conv) as any;
            const messages = conv.kind === "thread"
                ? await prisma.message.findMany({
                    where,
                    orderBy: { pinnedAt: "desc" },
                    take: MAX_PINS_PER_CONVERSATION,
                    include: messageHistoryIncludeLite,
                })
                : await prisma.dMMessage.findMany({
                    where,
                    orderBy: { pinnedAt: "desc" },
                    take: MAX_PINS_PER_CONVERSATION,
                    select: dmHistorySelect,
                });

            ack({ messages, canPin: conv.canPin });
        } catch (e) {
            console.error("Erreur pins:list", e);
            ack({ error: "Erreur interne du serveur." });
        }
    });

    socket.on("pins:seen", async (target: Target, ack?: (res: any) => void) => {
        try {
            const userId = socket.data.userId;
            if (!userId) return;
            const r = await resolveConversation(userId, target);
            if (!r.ok) return typeof ack === "function" && ack({ error: r.error });
            await markSeen(userId, r.conv.key);
            if (typeof ack === "function") ack({ ok: true });
        } catch (e) {
            console.error("Erreur pins:seen", e);
            if (typeof ack === "function") ack({ error: "Erreur interne du serveur." });
        }
    });

    socket.on("pins:toggle", async (
        payload: { kind?: unknown; messageId?: unknown; pinned?: unknown },
        ack?: (res: any) => void
    ) => {
        const reply = (res: any) => { if (typeof ack === "function") ack(res); };
        try {
            const userId = socket.data.userId;
            if (!userId) return reply({ error: "Non autorisé." });

            const { kind, messageId, pinned } = payload ?? {};
            if ((kind !== "thread" && kind !== "dm") || !isId(messageId) || typeof pinned !== "boolean") {
                return reply({ error: "Requête invalide." });
            }

            // Le message désigne la conversation : jamais l'inverse, sinon on
            // pourrait épingler dans un salon un message d'un autre salon.
            let target: Target;
            if (kind === "thread") {
                const msg = await prisma.message.findUnique({ where: { id: messageId }, select: { threadId: true } });
                if (!msg) return reply({ error: "Message introuvable." });
                target = { threadId: msg.threadId };
            } else {
                const msg = await prisma.dMMessage.findUnique({
                    where: { id: messageId },
                    select: { senderId: true, recipientId: true },
                });
                if (!msg || (msg.senderId !== userId && msg.recipientId !== userId)) {
                    return reply({ error: "Message introuvable." });
                }
                target = { recipientId: msg.senderId === userId ? msg.recipientId : msg.senderId };
            }

            const r = await resolveConversation(userId, target);
            if (!r.ok) return reply({ error: r.error });
            const { conv } = r;
            if (!conv.canPin) return reply({ error: "Vous n'avez pas la permission d'épingler des messages ici." });

            if (pinned && (await countPins(userId, conv)) >= MAX_PINS_PER_CONVERSATION) {
                return reply({ error: `Limite de ${MAX_PINS_PER_CONVERSATION} messages épinglés atteinte : désépinglez-en un d'abord.` });
            }

            const now = new Date();
            const data = pinned
                ? { pinnedAt: now, pinnedById: userId }
                : { pinnedAt: null, pinnedById: null };

            // updateMany conditionné : idempotent (épingler un message déjà
            // épinglé ne change pas sa date) et sans lecture préalable.
            const condition = pinned ? { pinnedAt: null } : { pinnedAt: { not: null } };
            const updated = kind === "thread"
                ? await prisma.message.updateMany({ where: { id: messageId, ...condition }, data })
                : await prisma.dMMessage.updateMany({ where: { id: messageId, ...condition }, data });

            if (updated.count === 0) return reply({ ok: true, unchanged: true });

            // Ce qu'on vient d'épingler soi-même n'est pas « nouveau » pour soi.
            if (pinned) await markSeen(userId, conv.key, now);

            const event = {
                messageId,
                pinnedAt: pinned ? now : null,
                pinnedById: pinned ? userId : null,
            };

            if (conv.kind === "thread") {
                io.to(`thread:${conv.threadId}`).emit("message-pin-updated", { ...event, threadId: conv.threadId });
            } else {
                io.to(conv.key).emit("dm:message-pin-updated", {
                    ...event,
                    participants: conv.key.slice(3).split("_"),
                });
            }

            reply({ ok: true, ...event });
        } catch (e) {
            console.error("Erreur pins:toggle", e);
            reply({ error: "Erreur interne du serveur." });
        }
    });

};
