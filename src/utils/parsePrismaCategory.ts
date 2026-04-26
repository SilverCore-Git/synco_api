import { Category } from "@/types/types";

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