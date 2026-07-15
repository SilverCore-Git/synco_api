import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
    const users = await prisma.user.findMany();
    console.log("Users:", users.map(u => ({ id: u.id, email: u.email, name: u.name })));

    if (users.length > 0) {
        const userId = users[0].id;
        const keys = await prisma.threadKey.findMany({
            where: { userId: userId }
        });
        console.log(`Found ${keys.length} ThreadKeys for user ${userId}`);
        
        const threads = await prisma.thread.findMany({
            where: { membersId: { has: userId } }
        });
        console.log(`User is member of ${threads.length} threads`);
        
        for (const t of threads) {
            const hasKey = keys.some(k => k.threadId === t.id);
            console.log(`Thread ${t.id} (${t.name}): Has key? ${hasKey}`);
        }
    }
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
