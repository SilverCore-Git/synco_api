import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function main() {
    console.log("Updating legacy orgs features...");
    const orgs = await prisma.organization.findMany();
    for (const org of orgs) {
        if (!org.features || org.features.length === 0) {
            await prisma.organization.update({
                where: { id: org.id },
                data: { features: ['todo', 'files', 'ai'] }
            });
        }
    }
    console.log("Done.");
}

main().catch(console.error).finally(() => prisma.$disconnect());
