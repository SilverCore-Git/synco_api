import { prisma } from './src/lib/prisma.js';
async function main() {
  const users = await prisma.user.findMany();
  console.log("Users:", users.map(u => ({ id: u.id, name: u.name, maxOrgs: u.maxOrgs, orgMaxUsers: u.orgMaxUsers })));
  const orgs = await prisma.organization.findMany();
  console.log("Orgs:", orgs.map(o => ({ id: o.id, name: o.name, maxUsers: o.maxUsers })));
}
main().finally(() => process.exit(0));
