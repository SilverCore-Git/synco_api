import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

/**
 * Demandes de clé de salon en attente (threadKeyRequestService.ts) : gardées tant qu'aucune copie n'est
 * écrite, servies seulement à un détenteur de la clé, closes dès que la copie existe ou que l'accès est perdu.
 */

const { prisma } = await import('@/lib/prisma.js');
const { KEY_REQUEST_PAGE, KEY_REQUEST_TTL_MS, listPendingForHolder, recordKeyRequest, resetKeyRequestsData, resolveKeyRequest } =
  await import('@/services/threadKeyRequestService.js');

const RUN = `tkr-${Date.now()}`;
const OWNER = `${RUN}-owner`;
const HOLDER = `${RUN}-holder`;
const RESET = `${RUN}-reset`;
const NO_KEY = `${RUN}-nokey`;
const USERS = [OWNER, HOLDER, RESET, NO_KEY];
const ORG = `${RUN}-org`;
const cuid = (tag: string) => `c${Date.now()}${tag}paddingpaddingpad`.slice(0, 25);
const CAT = cuid('k');
const PUBLIC = cuid('p');
const PRIVATE = cuid('q');

beforeAll(async () => {
  await prisma.user.createMany({ data: USERS.map((id) => ({ id, email: `${id}@test.local`, name: id, publicKey: `{"kty":"RSA","n":"${id}"}` })) });
  await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org' } as any });
  await prisma.orgMember.createMany({ data: USERS.map((userId) => ({ organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' })) as any });
  await prisma.category.create({ data: { id: CAT, index: 0, name: 'Cat', organizationId: ORG, ownerId: OWNER, membersId: [] } as any });
  await prisma.thread.create({ data: { id: PUBLIC, categoryId: CAT, index: 0, name: 'public', organizationId: ORG, ownerId: OWNER, membersId: USERS } });
  // Salon privé dont RESET ne fait pas partie.
  await prisma.thread.create({ data: { id: PRIVATE, categoryId: CAT, index: 1, name: 'privé', isPrivate: true, organizationId: ORG, ownerId: OWNER, membersId: [OWNER, HOLDER] } });
  await prisma.threadKey.createMany({ data: [
    { threadId: PUBLIC, userId: OWNER, encryptedKey: 'k' },
    { threadId: PUBLIC, userId: HOLDER, encryptedKey: 'k' },
    { threadId: PRIVATE, userId: HOLDER, encryptedKey: 'k' },
  ] });
});

afterAll(async () => {
  await prisma.threadKeyRequest.deleteMany({ where: { threadId: { in: [PUBLIC, PRIVATE] } } });
  await prisma.threadKey.deleteMany({ where: { threadId: { in: [PUBLIC, PRIVATE] } } });
  await prisma.thread.deleteMany({ where: { id: { in: [PUBLIC, PRIVATE] } } });
  await prisma.category.deleteMany({ where: { id: CAT } });
  await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
  await prisma.organization.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: { in: USERS } } });
  await prisma.$disconnect();
});

describe('demandes de clé en attente', () => {
  test('gardée sans détenteur en ligne, servie plus tard avec la clé publique enregistrée', async () => {
    await recordKeyRequest(PUBLIC, RESET);
    await recordKeyRequest(PUBLIC, RESET); // une seule ligne par (salon, demandeur)
    const { requests, next } = await listPendingForHolder(HOLDER);
    expect(requests.map((r) => [r.threadId, r.requesterId, r.publicKey])).toEqual([[PUBLIC, RESET, `{"kty":"RSA","n":"${RESET}"}`]]);
    expect(next).toBeNull();
  });

  test('jamais servie à qui n\'a pas la clé du salon, ni au demandeur lui-même', async () => {
    expect((await listPendingForHolder(NO_KEY)).requests).toEqual([]);
    expect((await listPendingForHolder(RESET)).requests).toEqual([]);
  });

  test('close à la copie écrite : resolveKeyRequest le signale une fois', async () => {
    expect(await resolveKeyRequest(PUBLIC, RESET)).toBe(true);
    expect(await resolveKeyRequest(PUBLIC, RESET)).toBe(false);
    expect((await listPendingForHolder(HOLDER)).requests).toEqual([]);
  });

  test('copie obtenue par une autre voie, accès perdu : demande supprimée au passage', async () => {
    await recordKeyRequest(PUBLIC, NO_KEY);
    await prisma.threadKey.create({ data: { threadId: PUBLIC, userId: NO_KEY, encryptedKey: 'k' } });
    // RESET n'a pas accès au salon privé : une demande forcée en base n'est jamais servie.
    await prisma.threadKeyRequest.create({ data: { threadId: PRIVATE, requesterId: RESET } });
    expect((await listPendingForHolder(HOLDER)).requests).toEqual([]);
    expect(await prisma.threadKeyRequest.count({ where: { threadId: { in: [PUBLIC, PRIVATE] } } })).toBe(0);
    await prisma.threadKey.deleteMany({ where: { threadId: PUBLIC, userId: NO_KEY } });
  });

  test('réinitialisation : une demande par salon perdu ; expirée après 30 jours', async () => {
    await resetKeyRequestsData(RESET, [PUBLIC, PUBLIC]);
    expect((await listPendingForHolder(HOLDER)).requests.map((r) => r.requesterId)).toEqual([RESET]);
    await prisma.threadKeyRequest.updateMany({ where: { threadId: PUBLIC, requesterId: RESET }, data: { createdAt: new Date(Date.now() - KEY_REQUEST_TTL_MS - 1000) } });
    expect((await listPendingForHolder(HOLDER)).requests).toEqual([]);
    expect(await prisma.threadKeyRequest.count({ where: { threadId: PUBLIC } })).toBe(0);
  });

  test('pagination par curseur : une demande non servie ne revient pas dans la même passe', async () => {
    expect(KEY_REQUEST_PAGE).toBeGreaterThan(1);
    await recordKeyRequest(PUBLIC, RESET);
    const first = await listPendingForHolder(HOLDER);
    expect(first.requests.length).toBe(1);
    const after = await listPendingForHolder(HOLDER, first.requests[0]!.cursor);
    expect(after.requests).toEqual([]);
  });
});
