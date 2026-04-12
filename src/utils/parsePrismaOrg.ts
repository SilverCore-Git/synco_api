import type { Org, ThreadType, Category, Thread, WorkSpace } from "@/types/types";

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
          .map((t: Thread) => ({
            id: t.id,
            categoryId: t.categoryId,
            index: t.index,
            name: t.name,
            type: t.type as ThreadType,
          }))
      })),
      threads: (org.homeThreads || []).map((t: Thread) => ({
        id: t.id,
        categoryId: t.categoryId,
        index: t.index,
        name: t.name,
        type: t.type as ThreadType,
      })),
    },
    members: (org.members || []).map((m: any) => ({
      id: m.id,
      orgId: m.organizationId,
      userId: m.userId,
      role: m.role,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      user: {
        id: m.user.id,
        clerkId: m.user.clerkId,
        email: m.user.email,
        name: m.user.name || m.name || undefined,
        avatarUrl: m.user.avatarUrl || m.avatarUrl || undefined,
        data: { status: m.user.data?.status || 'offline' },
        publicKey: m.user.publicKey || undefined,
        createdAt: m.user.createdAt,
        updatedAt: m.user.updatedAt
      }
    })),
    spaces: (org.workspaces || []).map((space: WorkSpace) => ({
      id: space.id,
      orgId: space.orgId,
      name: space.name,
      logo: space.logo || '',
      categories: space.categories.map(c => ({
        id: c.id,
        index: c.index,
        name: c.name
      })),
      threads: (space.threads || []).map(t => ({
        id: t.id,
        categoryId: t.categoryId,
        index: t.index,
        name: t.name,
        type: t.type as ThreadType
      }))
    })),
    createdAt: org.createdAt,
  };
}