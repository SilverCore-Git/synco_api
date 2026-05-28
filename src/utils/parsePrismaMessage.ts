import { Message } from "@/types/types.js";

export default function (msg: any): Message
{
    return {
        id: msg.id,
        threadId: msg.threadId,
        senderId: msg.senderId,
        content: msg.content,
        nonce: msg.nonce,
        context: msg.context,
        createdAt: msg.createdAt,
        updatedAt: msg.updatedAt,
        replyToId: msg.replyToId || undefined,
        edited: msg.edited || false,
        files: msg.files || []
    }
}