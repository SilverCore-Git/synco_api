import type { Org, Category, Thread } from "@/types/types.js";
import parsePrismaWorkSpace from "./parsePrismaWorkSpace.js";
import parsePrismaThread from "./parsePrismaThread.js";
import { publicProfileFields } from "./userProfile.js";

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
      totalStorageUsed: Number(org.totalStorageUsed || 0),
    },
    config: {
      maxUsers: org.maxUsers,
      maxStorage: org.maxStorage?.toString() || '0',
    },
    activeModules: typeof org.activeModules === 'string' ? JSON.parse(org.activeModules) : (org.activeModules || {}),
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
      memberRoles: m.memberRoles,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      user: {
        id: m.user.id,
        clerkId: m.user.clerkId,
        email: m.user.email,
        name: m.user.name || m.name || undefined,
        avatarUrl: m.user.avatarUrl || m.avatarUrl || undefined,
        ...(() => {
          const { profile, job } = publicProfileFields(m.user, org.id);
          return { profile, job: job || undefined };
        })(),
        description: m.user.description || undefined,
        data: { status: m.user.data?.status || 'offline' },
        publicKey: m.user.publicKey || undefined,
        createdAt: m.user.createdAt,
        updatedAt: m.user.updatedAt
      }
    })),
    spaces: (org.workspaces || []).map((space: any) => {
      const parsedSpace = parsePrismaWorkSpace(space);
      const agg = org.workspaceStorageAgg?.find((a: any) => a.workspaceId === space.id);
      return {
        ...parsedSpace,
        stats: {
          storageUsed: Number(agg?._sum?.size || 0)
        }
      };
    }),
    createdAt: org.createdAt,
    maxUsers: org.maxUsers,
    maxStorage: org.maxStorage?.toString() || '0',
    features: org.features || [],
  };
}