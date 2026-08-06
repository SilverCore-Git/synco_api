import { prisma } from './lib/prisma.js';
import { migrateExistingOrgs } from './services/roleService.js';

async function main() {
  console.log('Suppression de tous les rôles (et relations en cascade)...');
  await prisma.role.deleteMany();
  console.log('Rôles supprimés.');

  console.log('Lancement de la migration pour recréer les rôles propres...');
  await migrateExistingOrgs();
  console.log('Migration terminée.');
}

main().catch(console.error).finally(() => prisma.$disconnect());
