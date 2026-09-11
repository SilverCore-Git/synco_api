/**
 * One-time migration: seeds AdminGrant from the legacy admins.json file
 * (see audit L1). Run once after `prisma db push` on this branch, then
 * delete admins.json — it is no longer read by the application.
 *
 * Usage: bun run src/scripts/migrate-admins-json.ts
 */
import fs from 'fs';
import path from 'path';
import { prisma } from '@/lib/prisma.js';

async function main() {
  const adminsFilePath = path.join(process.cwd(), 'admins.json');
  if (!fs.existsSync(adminsFilePath)) {
    console.log('No admins.json found — nothing to migrate.');
    return;
  }

  const adminsList: string[] = JSON.parse(fs.readFileSync(adminsFilePath, 'utf8'));
  const grantedBy = process.env.SUPER_ADMIN_ID || 'eeb15bd4-9ab7-4e9a-be65-5d55a4a58c05';

  for (const userId of adminsList) {
    await prisma.adminGrant.upsert({
      where: { userId },
      update: {},
      create: { userId, grantedBy },
    });
    console.log(`Migrated admin grant for ${userId}`);
  }

  console.log(`Done. Migrated ${adminsList.length} admin grant(s). You can now delete admins.json.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
