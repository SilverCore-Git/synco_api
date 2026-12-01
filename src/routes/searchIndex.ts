import { prisma } from '@/lib/prisma.js';
import { requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { inGuardedWrite } from '@/services/keyRotation/keyRotationService.js';
import { createSearchIndexRouter } from './searchIndexRouter.js';

export { RESOURCE_KEY, purgeIndexSchema } from './searchIndexRouter.js';

export default createSearchIndexRouter({ db: prisma, requireSpaceAccess, requireThreadAccess, inGuardedWrite });
