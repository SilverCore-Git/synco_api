import { z } from 'zod';
import type { ToolSpec } from '../toolSpec.js';

export const searchTools: ToolSpec[] = [
    {
        name: 'search_messages',
        domain: 'search',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['recherche', 'messages', 'retrouver', 'historique'],
        core: true,
        runtime: 'yes',
        description: "Rechercher sémantiquement dans les anciens messages, documents ou salons pour retrouver une information passée.",
        parameters: z.object({
            query: z.string().min(1),
        }),
        category: 'client',
        mutating: false,
    },
];
