import parsePrismaCategory from "./parsePrismaCategory.js";
import { WorkSpace } from "@/types/types.js";
import parsePrismaThread from "./parsePrismaThread.js";

export default function (workspace: any): WorkSpace 
{

  const categories = (workspace.categories || []).map((cat: any) => parsePrismaCategory(cat));

  const directThreads = (workspace.threads || []).map((thread: any) => parsePrismaThread(thread));

  const allCategoryThreads = (workspace.categories || []).flatMap((cat: any) => 
    (cat.threads || []).map((t: any) => parsePrismaThread(t))
  );

  return {
    id: workspace.id,
    orgId: workspace.orgId,
    name: workspace.name,
    logo: workspace.logo || '',
    categories: categories,
    ownerId: workspace.ownerId,
    membersId: workspace.membersId,
    threads: directThreads.length > 0 ? directThreads : allCategoryThreads
  };

}