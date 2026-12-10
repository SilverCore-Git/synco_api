import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

/**
 * Client Prisma SANS l'extension de chiffrement de champ (R3, C2 §5) : il ne sert qu'à MESURER la
 * taille des valeurs telles que stockées (chiffrées). Il ne déchiffre rien, ses valeurs ne sont ni
 * gardées ni journalisées. Créé à la première mesure (une fois par nuit), avec son propre petit pool.
 */
let client: PrismaClient | null = null;

export function plainClient(): PrismaClient {
    if (client) return client;
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is not defined');
    const pool = new pg.Pool({ connectionString, max: 2 });
    const schema = new URL(connectionString).searchParams.get('schema') || undefined;
    client = new PrismaClient({ adapter: new PrismaPg(pool, schema ? { schema } : undefined) });
    return client;
}
