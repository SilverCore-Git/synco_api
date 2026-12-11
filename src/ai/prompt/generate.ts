/**
 * `bun run ai:prompt` : génère `prompt-blocks.json` (JCS) depuis `blocks.ts`, calcule l'empreinte SHA-256 du
 * fichier et celle de chaque cas de `prompt-cases.json`, puis copie le tout dans synco_app et synco_ai_runtime.
 *
 *   bun run ai:prompt [--app <dépôt synco_app>] [--runtime <dépôt synco_ai_runtime>] [--check]
 *
 * Défauts : dépôts frères de la racine git commune (depuis un worktree aussi). `--check` n'écrit rien et échoue si un
 * fichier généré diffère. Les cas (`input`, `expect`, `expectBlocks`) viennent de la copie du dépôt runtime
 * (`docs/plan/vectors/prompt-cases.json`) ; seuls `blocksSha256` et `expectSha256` sont écrits.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../../services/aiRuntime/actionPlanGraph.js';
import { assemblePrompt, PromptCaseInvalid, selectBlocks, type PromptInput } from './assemble.js';
import { PROMPT_BLOCKS, PROMPT_BLOCK_NAMES, PROMPT_JOINER } from './blocks.js';

export const PROMPT_BLOCKS_VERSION = 1;

export const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Contenu exact de `prompt-blocks.json` (JCS, sans retour à la ligne final). */
export const promptBlocksJson = (): string =>
    canonicalJson({
        version: PROMPT_BLOCKS_VERSION,
        joiner: PROMPT_JOINER,
        blockOrder: [...PROMPT_BLOCK_NAMES],
        blocks: PROMPT_BLOCKS,
    });

interface CaseFile {
    blocksSha256?: string | null;
    cases: { name: string; input: PromptInput; expect: 'ok' | 'prompt_case_invalid'; expectBlocks?: string[]; expectSha256: string | null }[];
    [k: string]: unknown;
}

/** Remplit `blocksSha256` et `expectSha256` ; lève si un cas contredit `expect` ou `expectBlocks`. */
export function fillCases(file: CaseFile): CaseFile {
    file.blocksSha256 = sha256Hex(promptBlocksJson());
    for (const c of file.cases) {
        if (c.expect === 'ok') {
            const names = selectBlocks(c.input);
            if (JSON.stringify(names) !== JSON.stringify(c.expectBlocks)) throw new Error(`cas « ${c.name} » : blocs ${names.join(',')} ≠ expectBlocks`);
            c.expectSha256 = sha256Hex(assemblePrompt(c.input));
        } else {
            let invalid = false;
            try {
                assemblePrompt(c.input);
            } catch (e) {
                invalid = e instanceof PromptCaseInvalid;
                if (!invalid) throw e;
            }
            if (!invalid) throw new Error(`cas « ${c.name} » : prompt_case_invalid attendu`);
        }
    }
    return file;
}

/** Même mise en forme que le script de référence : `json.dumps(ensure_ascii=False, indent=2)` + retour à la ligne. */
export const casesText = (file: CaseFile): string => `${JSON.stringify(file, null, 2)}\n`;

if (import.meta.main) {
    const here = dirname(fileURLToPath(import.meta.url));
    const apiRoot = resolve(here, '../../..');
    const need = (name: 'app' | 'runtime'): string => {
        const i = process.argv.indexOf(`--${name}`);
        const given = i >= 0 ? process.argv[i + 1] : undefined;
        if (given) return resolve(given);
        // Dépôts frères de la racine git commune (le dépôt principal, même depuis un worktree).
        const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: apiRoot, encoding: 'utf8' }).trim();
        const sibling = join(dirname(dirname(common)), name === 'app' ? 'synco_app' : 'synco_ai_runtime');
        if (!existsSync(sibling)) throw new Error(`dépôt introuvable (${sibling}) : passer --${name} <chemin>`);
        return sibling;
    };
    const app = need('app');
    const runtime = need('runtime');
    const check = process.argv.includes('--check');

    const runtimeCases = join(runtime, 'docs/plan/vectors/prompt-cases.json');
    if (!existsSync(runtimeCases)) throw new Error(`introuvable : ${runtimeCases} (--runtime)`);
    const blocks = promptBlocksJson();
    const cases = casesText(fillCases(JSON.parse(readFileSync(runtimeCases, 'utf8')) as CaseFile));

    const outputs: [string, string][] = [
        [join(here, 'prompt-blocks.json'), blocks],
        [join(here, 'prompt-cases.json'), cases],
        [join(app, 'src/services/agent/prompt/prompt-blocks.json'), blocks],
        [join(app, 'src/services/agent/prompt/prompt-cases.json'), cases],
        [join(runtime, 'crates/worker/assets/prompt-blocks.json'), blocks],
        [runtimeCases, cases],
    ];
    let stale = 0;
    for (const [path, text] of outputs) {
        const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
        if (current === text) continue;
        stale++;
        if (check) {
            console.error(`obsolète : ${path}`);
            continue;
        }
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
        console.log(`écrit : ${path}`);
    }
    if (check && stale > 0) process.exit(1);
    console.log(`prompt-blocks.json sha256 = ${sha256Hex(blocks)}`);
}
