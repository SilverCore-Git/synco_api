import { prisma } from './src/lib/prisma.js';

async function main() {
  const users = await prisma.user.findMany({
    select: {
      id: true,
      name: true,
      maxOrgs: true,
      _count: {
        select: {
          orgMembers: true
        }
      }
    }
  });

  console.log("Users:", users);

  const orgs = await prisma.organization.findMany({
    select: {
      id: true,
      name: true,
      ownerId: true
    }
  });
  console.log("Orgs:", orgs);
}

main().catch(console.error).finally(() => process.exit(0));
