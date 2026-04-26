import type { Org, Category, Thread, WorkSpace } from "@/types/types";
import parsePrismaWorkSpace from "./parsePrismaWorkSpace";
import getUserProfile from "./getUserProfile";
import parsePrismaThread from "./parsePrismaThread";

export default function parsePrismaOrg(org: any): Org
{
  return {
    id: org.id,
    name: org.name,
    logo: org.logo || '',
    ownerId: org.ownerId,
    stats: {
      memberCount: org.members.length,
      onlineCount: org.onlineCount,
    },
    config: {
      maxNotesPerSpace: org.maxNotesPerSpace,
      maxFileStoragePerSpace: Number(org.maxFileStoragePerSpace),
      maxUsersPerSpace: org.maxUsersPerSpace,
      maxTotalUsers: org.maxTotalUsers,
    },
    home: {
      categories: (org.homeCategories || []).map((cat: Category) => ({
        id: cat.id,
        index: cat.index,
        name: cat.name,
        threads: org.homeThreads
          .filter((t: Thread) => t.categoryId === cat.id)
          .map((t: Thread) => parsePrismaThread(t))
      })),
      threads: (org.homeThreads || []).map((t: Thread) => parsePrismaThread(t)),
    },
    members: (org.members || []).map((m: any) => ({
      id: m.id,
      orgId: m.organizationId,
      userId: m.userId,
      role: m.role,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      user: getUserProfile(m.userId)
    })),
    spaces: (org.workspaces || []).map((space: WorkSpace) => parsePrismaWorkSpace(space)),
    createdAt: org.createdAt,
  };
}