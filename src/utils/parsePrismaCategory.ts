import { Category } from "@/types/types.js";

export default function (cat: any): Category
{
    return {
      id: cat.id,
      index: cat.index,
      name: cat.name,
      ownerId: cat.ownerId,
      membersId: cat.membersId,
    };
}