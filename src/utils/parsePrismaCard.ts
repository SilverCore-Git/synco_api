import type { Card } from "@/types/types.js";

export default function (card: any, userId?: string): Card {
    const votes = card.votes || [];
    const score = votes.reduce((sum: number, v: any) => sum + v.value, 0);
    const myVote = userId ? (votes.find((v: any) => v.userId === userId)?.value ?? null) : null;

    return {
        id: card.id,
        threadId: card.threadId,
        step: card.step,
        content: card.content,
        nonce: card.nonce,
        iv: card.iv,
        authorId: card.authorId,
        isAiGenerated: card.isAiGenerated,
        status: card.status,
        moderatedById: card.moderatedById,
        moderatedAt: card.moderatedAt,
        similarToCardId: card.similarToCardId,
        mergedIntoId: card.mergedIntoId,
        score,
        myVote,
        createdAt: card.createdAt,
        updatedAt: card.updatedAt,
    };
}
