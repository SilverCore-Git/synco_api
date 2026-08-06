import { PrismaClient } from '@prisma/client';
import { SYSTEM_ROLE_DEFAULTS } from '../src/config/permissions.config.js';

const prisma = new PrismaClient();

const NEW_PERMISSIONS = ['CREATE_SPACE', 'CREATE_FOLDER', 'INVITE_USERS'];

async function main() {
  console.log('🔄 Démarrage de la mise à jour des permissions existantes...');
  
  const roles = await prisma.role.findMany({
    include: {
      permissions: true
    }
  });

  console.log(`Trouvé ${roles.length} rôles à analyser.`);
  
  for (const role of roles) {
    const existingPerms = new Set(role.permissions.map(p => p.permission));
    const permsToAdd = NEW_PERMISSIONS.filter(p => !existingPerms.has(p));
    
    if (permsToAdd.length === 0) continue;
    
    console.log(`Mise à jour du rôle ${role.name} (${role.id}) - Ajout de ${permsToAdd.length} permissions.`);
    
    const data = permsToAdd.map(perm => {
      let value = 'DENY';
      
      // Si c'est un rôle système, on applique la configuration par défaut
      if (role.isSystem && SYSTEM_ROLE_DEFAULTS[role.name]) {
        value = (SYSTEM_ROLE_DEFAULTS[role.name] as any)[perm] || 'DENY';
      }
      // Pour les rôles custom, on met tout à DENY par défaut par sécurité.
      
      return {
        roleId: role.id,
        permission: perm,
        value
      };
    });
    
    await prisma.rolePermission.createMany({
      data,
      skipDuplicates: true
    });
  }
  
  console.log('✅ Mise à jour terminée.');
}

main()
  .catch(e => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
