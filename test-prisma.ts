import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
async function test() {
  const threads = await prisma.thread.findMany({
    where: { membersId: { isEmpty: true } }
  });
  console.log(threads.length);
}
test().catch(console.error).finally(() => prisma.$disconnect());
