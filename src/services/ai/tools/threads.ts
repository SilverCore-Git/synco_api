import { z } from 'zod';
import { listThreads } from '../../orgInfoService.js';
import type { ToolSpec } from '../toolSpec.js';

export const threadsTools: ToolSpec[] = [
    {
        name: 'create_thread',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['salon', 'créer', 'discussion', 'vocal', 'textuel'],
        core: true,
        runtime: 'yes',
        description: "Créer un ou plusieurs salons de discussion (textuel sécurisé ou vocal) dans un espace existant, ou à la racine de l'organisation.",
        parameters: z.object({
            threads: z.array(z.object({
                name: z.string().min(1),
                type: z.enum(['text', 'voice']),
                spaceId: z.string().optional(),
            })).min(1),
        }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'list_threads',
        thirdPartyText: true,
        untrusted: 'thread',
        domain: 'threads',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['salons', 'lister', 'canaux'],
        core: true,
        runtime: 'yes',
        description: "Lister les salons (textuels ou vocaux) d'un espace, ou les salons publics de l'accueil de l'organisation si aucun espace n'est précisé.",
        parameters: z.object({ spaceId: z.string().optional() }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) => listThreads(userId, orgId, args.spaceId),
    },
];
