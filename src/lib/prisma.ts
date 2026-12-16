import { PrismaClient } from '@prisma/client';
import { fieldEncryptionExtension } from 'prisma-field-encryption';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { aiSessionEventsExtension } from './aiSessionEvents.js';

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL is not defined in .env file");
}

const pool = new pg.Pool({ connectionString });
// pg ignore le paramètre `?schema=` de l'URL (propre à Prisma) : il est
// transmis à l'adaptateur, qui qualifie les tables avec ce schéma.
const schema = new URL(connectionString).searchParams.get('schema') || undefined;
const adapter = new PrismaPg(pool, schema ? { schema } : undefined);

const globalClient = new PrismaClient({ adapter });

export const prisma = globalClient.$extends(
  fieldEncryptionExtension()
).$extends(aiSessionEventsExtension)

pool.on('error', (err: any) => {
    console.error('Unexpected error on idle client', err);
    process.exit(-1);
});