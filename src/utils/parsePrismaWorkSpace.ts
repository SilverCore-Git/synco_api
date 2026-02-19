import parsePrismaCategory from "./parsePrismaCategory";
import { WorkSpace } from "@/types/types";
import parsePrismaThread from "./parsePrismaThread";

export default function (workspace: any): WorkSpace
{
    return {
      id: workspace.id,
      orgId: workspace.orgId,
      name: workspace.name,
      logo: workspace.logo || '',
      categories: workspace.categories.map((cat: any) => parsePrismaCategory(cat)),
      threads: workspace.threads.map((thread: any)  => parsePrismaThread(thread)),
    }
}