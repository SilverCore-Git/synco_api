import { PROMPT_BLOCKS, PROMPT_BLOCK_NAMES, PROMPT_JOINER, type PromptBlockName } from './blocks.js';

/** Entrée d'assemblage (champs de `prompt-cases.json`, `inputFields`). */
export interface PromptInput {
    role: 'parent' | 'child';
    regime: 'client' | 'server' | 'runtime';
    toolFormat: 'native' | 'text';
    /** `plan | auto` pour un parent `runtime` seulement, sinon `null`. */
    mode: 'plan' | 'auto' | null;
    effort: 'low' | 'medium' | 'high';
    /** Enfant seulement, sinon `null`. */
    profile: 'synco' | 'web' | 'analyst' | null;
    hasDeferredTools: boolean;
    subagentsAllowed: boolean;
    resources: number;
    dmExcerpts: number;
    memoriesInjected: number;
    /** `propose_memory` est offert au modèle (politique `agent_memory` ouverte et interrupteur allumé) ; absent = faux. */
    memoryOffered?: boolean;
}

export class PromptCaseInvalid extends Error {
    constructor(reason: string) {
        super(`prompt_case_invalid : ${reason}`);
        this.name = 'PromptCaseInvalid';
    }
}

const PROFILES = ['synco', 'web', 'analyst'] as const;
const EFFORTS = ['low', 'medium', 'high'] as const;

const validate = (i: PromptInput): void => {
    if (!(EFFORTS as readonly unknown[]).includes(i.effort)) throw new PromptCaseInvalid('effort inconnu');
    if (i.toolFormat === 'text' && i.regime !== 'client') throw new PromptCaseInvalid('format texte hors régime client');
    if (i.role === 'child') {
        if (i.regime !== 'runtime') throw new PromptCaseInvalid('enfant hors régime runtime');
        if (i.profile === null || !(PROFILES as readonly unknown[]).includes(i.profile)) throw new PromptCaseInvalid('profil d\'enfant absent ou inconnu');
        if (i.mode !== null || i.subagentsAllowed) throw new PromptCaseInvalid('mode ou sous-agents sur un enfant');
        return;
    }
    if (i.profile !== null) throw new PromptCaseInvalid('profil sur un parent');
    if (i.regime === 'runtime') {
        if (i.mode !== 'plan' && i.mode !== 'auto') throw new PromptCaseInvalid('parent runtime sans mandat');
    } else {
        if (i.mode !== null) throw new PromptCaseInvalid('mandat hors régime runtime');
        if (i.subagentsAllowed) throw new PromptCaseInvalid('sous-agents hors régime runtime');
    }
};

/** Noms des blocs retenus, dans l'ordre d'assemblage (conditions de 15 §5.2). Lève `PromptCaseInvalid`. */
export function selectBlocks(i: PromptInput): PromptBlockName[] {
    validate(i);
    const on = new Set<PromptBlockName>(['identity', i.toolFormat === 'text' ? 'tools_text' : 'tools_native', 'untrusted']);
    if (i.role === 'child') {
        if (i.hasDeferredTools) on.add('find_tools');
        on.add(`subagent_${i.profile as 'synco' | 'web' | 'analyst'}`);
    } else {
        on.add('confidentiality');
        on.add('ask_question');
        if (i.hasDeferredTools) on.add('find_tools');
        on.add('steps');
        if (i.regime === 'runtime') {
            on.add(i.mode === 'auto' ? 'autonomous_mode' : 'plan_mode');
            on.add('background');
            if (i.subagentsAllowed) on.add('subagents');
        }
        on.add('org_config');
        on.add('references');
        if (i.resources > 0) on.add('resources');
        if (i.dmExcerpts > 0) on.add('dm_excerpt');
        // Le bloc invite à appeler `propose_memory` : il suit l'offre de l'outil (même sans souvenir encore), ou des souvenirs injectés.
        if (i.memoryOffered === true || i.memoriesInjected > 0) on.add('memory');
    }
    if (i.effort === 'low') on.add('effort_low');
    if (i.effort === 'high') on.add('effort_high');
    return PROMPT_BLOCK_NAMES.filter((n) => on.has(n));
}

/** Texte assemblé (blocs joints par `\n\n`), sans les données dynamiques (souvenirs, fiches, extraits, outils). */
export function assemblePrompt(i: PromptInput): string {
    return selectBlocks(i)
        .map((n) => PROMPT_BLOCKS[n])
        .join(PROMPT_JOINER);
}
