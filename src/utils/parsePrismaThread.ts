import { Thread } from "@/types/types.js";

export default function (thread: any): Thread
{
    return {
      id: thread.id,
      categoryId: thread.categoryId,
      index: thread.index,
      name: thread.name,
      ownerId: thread.ownerId,
      membersId: thread.membersId,
      type: thread.type as 'text' | 'vocal' | 'board',
      boardCategory: thread.boardCategory || undefined,
      isReadOnly: thread.isReadOnly,
      isPrivate: thread.isPrivate,
      writersId: thread.writersId,
    };
}