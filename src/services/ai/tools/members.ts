import { z } from 'zod';
import { listMembers } from '../../orgInfoService.js';
import type { ToolSpec } from '../toolSpec.js';

export const membersTools: ToolSpec[] = [
    {
        name: 'list_members',
        thirdPartyText: true,
        untrusted: 'member',
        domain: 'members',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['membres', 'lister', 'personnes', 'équipe'],
        core: true,
        runtime: 'yes',
        description: "Lister les membres de l'organisation.",
        parameters: z.object({}),
        category: 'server',
        mutating: false,
        execute: async ({ orgId }) => listMembers(orgId),
    },
];
