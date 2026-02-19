import { Thread } from "@/types/types";

export default function (thread: any): Thread
{
    return {
      id: thread.id,
      categoryId: thread.categoryId,
      index: thread.index,
      name: thread.name,
      type: thread.type as 'text' | 'vocal',
    };
}