import { PrismaClient } from '@prisma/client';
import { fieldEncryptionExtension } from 'prisma-field-encryption';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL is not defined in .env file");
}

const pool = new pg.Pool({ connectionString });
const adapter = new PrismaPg(pool);

const globalClient = new PrismaClient({ adapter });

export const prisma = globalClient.$extends(
  fieldEncryptionExtension()
)

pool.on('error', (err: any) => {
    console.error('Unexpected error on idle client', err);
    process.exit(-1);
});