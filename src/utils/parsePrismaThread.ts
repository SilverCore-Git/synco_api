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
      type: thread.type as 'text' | 'vocal',
      isReadOnly: thread.isReadOnly,
      isPrivate: thread.isPrivate,
      writersId: thread.writersId,
      // Sans lui, thread:created place le salon dans l'accueil de l'org chez
      // les autres clients au lieu de son espace.
      workspaceId: thread.workspaceId ?? undefined,
    };
}