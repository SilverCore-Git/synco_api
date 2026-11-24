import { z } from 'zod';
import { createSpaceMeta, updateSpaceMeta } from '../../spacesService.js';
import { listSpaces } from '../../orgInfoService.js';
import type { ToolSpec } from '../toolSpec.js';

export const spacesTools: ToolSpec[] = [
    {
        name: 'create_space',
        thirdPartyText: false,
        domain: 'spaces',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['espace', 'créer', 'nouveau', 'workspace', 'space'],
        core: false,
        runtime: 'yes',
        description: "Créer un nouvel espace de travail dans l'organisation courante.",
        parameters: z.object({
            name: z.string().min(1).max(255),
            logo: z.string().optional().describe(
                "Soit le nom d'une icône Bootstrap Icons (ex: bi-folder, bi-star, bi-rocket) en solution rapide, "
                + "soit l'identifiant temporaire renvoyé par l'outil 'request_image_upload' (ex: 'img_12345') si "
                + "l'utilisateur veut une image personnalisée pour ce logo — dans ce cas, appelle "
                + "'request_image_upload' AVANT 'create_space' et réutilise l'identifiant obtenu ici."
            ),
        }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            createSpaceMeta(userId, orgId, { name: args.name, logo: args.logo }),
    },
    {
        name: 'list_spaces',
        thirdPartyText: true,
        untrusted: 'space',
        domain: 'spaces',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['espaces', 'lister', 'workspaces'],
        core: true,
        runtime: 'yes',
        description: "Lister les espaces de travail existants dans l'organisation.",
        parameters: z.object({}),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId }) => listSpaces(userId, orgId),
    },
    {
        name: 'update_space',
        thirdPartyText: false,
        domain: 'spaces',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['espace', 'renommer', 'logo', 'icône', 'modifier'],
        core: false,
        runtime: 'yes',
        description: "Renommer un espace de travail existant ou changer son icône.",
        parameters: z.object({
            spaceId: z.string(),
            name: z.string().optional(),
            logo: z.string().optional().describe(
                "Soit le nom d'une icône Bootstrap Icons (ex: bi-folder, bi-star), soit l'identifiant temporaire "
                + "renvoyé par 'request_image_upload' si l'utilisateur veut une image personnalisée."
            ),
        }),
        category: 'server',
        mutating: true,
        execute: async ({ userId, args }) => updateSpaceMeta(userId, args.spaceId, { name: args.name, logo: args.logo }),
    },
];
