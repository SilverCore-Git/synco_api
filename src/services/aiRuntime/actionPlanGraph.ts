import { createHash } from 'crypto';

/**
 * Fonctions pures des plans d'action (synco_ai_runtime/docs/plan/12 §3.3, §6, §7, §8.1, §8.4) :
 * graphe sans contenu (`executor`, `after`), niveaux, actions prêtes, cascade, statut du plan,
 * condensats `serverDigests` et verrou des `refs`. Aucune I/O : rejouées contre
 * `tests/vectors/action-plan/action-plan.json` (vecteurs figés par L00f).
 *
 * L'API ne lit jamais le clair d'un plan (chiffré sous CK) : tout ce qui suit travaille sur ce
 * qu'elle connaît (métadonnées du graphe, condensats, sorties enregistrées).
 */

export type PlanExecutor = 'device' | 'agent';
export type ActionState = 'pending' | 'executing' | 'done' | 'failed' | 'skipped' | 'unknown_outcome';
export type PlanStatus = 'proposed' | 'accepted' | 'executing' | 'done' | 'failed' | 'interrupted' | 'rejected' | 'stopped' | 'expired';

/** États terminaux d'un plan (12 §7.1) : le lien objet ↔ action y est purgé (PC56). */
export const TERMINAL_PLAN_STATUSES: readonly PlanStatus[] = ['done', 'failed', 'interrupted', 'rejected', 'stopped', 'expired'];
export const isTerminalPlanStatus = (status: string): boolean => (TERMINAL_PLAN_STATUSES as readonly string[]).includes(status);

/** Bornes de PC61. */
export const PLAN_MAX_ACTIONS = 100;
export const PLAN_MAX_AFTER_ENTRIES = 2_000;

export interface GraphAction {
    n: number;
    executor: PlanExecutor;
    after: readonly number[];
    accepted: boolean;
    state: ActionState;
}

export interface GraphEdge {
    n: number;
    after: readonly number[];
}

// ---------------------------------------------------------------------------
// JSON canonique (RFC 8785 restreint aux entiers sûrs, 12 §3.3)
// ---------------------------------------------------------------------------

export class CanonicalJsonError extends Error {}

/**
 * JCS restreint : clés triées par unités UTF-16 (ordre natif de `Array.prototype.sort`), aucune espace,
 * chaînes comme `JSON.stringify`, entiers de valeur absolue ≤ 2^53 − 1 seulement. Toute autre valeur
 * (décimal, `undefined`, fonction…) lève : un appel de ce type ne peut correspondre à aucun condensat.
 */
export function canonicalJson(value: unknown): string {
    if (value === null) return 'null';
    switch (typeof value) {
        case 'boolean':
            return value ? 'true' : 'false';
        case 'string':
            return JSON.stringify(value);
        case 'number':
            if (!Number.isSafeInteger(value)) throw new CanonicalJsonError('entier sûr attendu');
            return Object.is(value, -0) ? '0' : String(value);
        case 'object': {
            if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
            const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
            return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
        }
        default:
            throw new CanonicalJsonError('valeur non sérialisable');
    }
}

/** Condensat d'une action `server.call` (PC47) : SHA-256 hex de `JCS({ tool, args, argsRefs })`, `argsRefs` omis s'il est absent. */
export function serverCallDigest(call: { tool: string; args: unknown; argsRefs?: Record<string, string> }): string {
    const body: Record<string, unknown> = { tool: call.tool, args: call.args };
    if (call.argsRefs !== undefined) body.argsRefs = call.argsRefs;
    return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Graphe (12 §8.1)
// ---------------------------------------------------------------------------

/** `niveau(a) = 1` si `after` est vide, sinon `1 + max(niveau(m))`. Exige `after < n` (un seul passage dans l'ordre de `n`). */
export function planLevels(actions: readonly GraphEdge[]): Map<number, number> {
    const levels = new Map<number, number>();
    for (const a of [...actions].sort((x, y) => x.n - y.n)) {
        let level = 1;
        for (const m of a.after) level = Math.max(level, (levels.get(m) ?? 0) + 1);
        levels.set(a.n, level);
    }
    return levels;
}

/** Action prête : acceptée, `pending`, et toutes les actions de son `after` sont `done`. */
export function isReady(action: GraphAction, byN: ReadonlyMap<number, GraphAction>): boolean {
    return action.accepted && action.state === 'pending' && action.after.every((m) => byN.get(m)?.state === 'done');
}

export const indexByN = (actions: readonly GraphAction[]): Map<number, GraphAction> => new Map(actions.map((a) => [a.n, a]));

/** Actions prêtes (de l'exécutant donné s'il l'est), plus petite `n` d'abord. */
export function readyActions(actions: readonly GraphAction[], executor?: PlanExecutor): GraphAction[] {
    const byN = indexByN(actions);
    return actions
        .filter((a) => (executor === undefined || a.executor === executor) && isReady(a, byN))
        .sort((x, y) => x.n - y.n);
}

/** Les `n` qui dépendent, transitivement, d'une des actions de `roots` (`roots` exclues). */
export function transitiveDependents(roots: Iterable<number>, actions: readonly GraphEdge[]): Set<number> {
    const hit = new Set<number>(roots);
    const out = new Set<number>();
    for (const a of [...actions].sort((x, y) => x.n - y.n)) {
        if (a.after.some((m) => hit.has(m))) {
            hit.add(a.n);
            out.add(a.n);
        }
    }
    return out;
}

/** Cascade de décision (PC37, §6) : les actions décochées et leurs dépendantes transitives, quel que soit l'exécutant. */
export function cascadeUnchecked(unchecked: Iterable<number>, actions: readonly GraphEdge[]): Set<number> {
    const base = new Set<number>(unchecked);
    return new Set<number>([...base, ...transitiveDependents(base, actions)]);
}

/**
 * Statut d'un plan dont plus rien n'est `pending` ni `executing` (12 §7.1) : `failed` si une action est
 * `failed`, sinon `interrupted` si une action est `unknown_outcome`, sinon `done`. `null` : le plan n'est pas fini.
 */
export function finishedStatus(actions: readonly Pick<GraphAction, 'state'>[]): 'done' | 'failed' | 'interrupted' | null {
    if (actions.some((a) => a.state === 'pending' || a.state === 'executing')) return null;
    if (actions.some((a) => a.state === 'failed')) return 'failed';
    if (actions.some((a) => a.state === 'unknown_outcome')) return 'interrupted';
    return 'done';
}

// ---------------------------------------------------------------------------
// Forme vue par l'API d'un plan reçu (12 §12.2, PC61)
// ---------------------------------------------------------------------------

export interface PlanShapeAction {
    n: number;
    executor: PlanExecutor;
    after: readonly number[];
}

/**
 * Contrôles de forme de `POST …/plans` en temps linéaire : 1 à 100 actions couvrant exactement `1..actionCount`
 * (ordre de `n`), `after` strictement croissant (entiers distincts `< n`), au plus 2 000 entrées au total,
 * condensats d'`n` dans la plage, sans doublon et d'exécutant `agent`. `true` si la forme est valide.
 */
export function checkPlanShape(
    actionCount: number,
    actions: readonly PlanShapeAction[],
    digests: ReadonlyArray<{ n: number }>,
): boolean {
    if (!Number.isInteger(actionCount) || actionCount < 1 || actionCount > PLAN_MAX_ACTIONS) return false;
    if (actions.length !== actionCount) return false;
    let afterEntries = 0;
    for (let i = 0; i < actions.length; i++) {
        const a = actions[i];
        if (a.n !== i + 1) return false;
        let previous = 0;
        for (const m of a.after) {
            if (!Number.isInteger(m) || m <= previous || m >= a.n) return false;
            previous = m;
        }
        afterEntries += a.after.length;
        if (afterEntries > PLAN_MAX_AFTER_ENTRIES) return false;
    }
    const seen = new Set<number>();
    for (const d of digests) {
        if (!Number.isInteger(d.n) || d.n < 1 || d.n > actionCount || seen.has(d.n)) return false;
        if (actions[d.n - 1].executor !== 'agent') return false;
        seen.add(d.n);
    }
    return true;
}

// ---------------------------------------------------------------------------
// Verrou des refs (12 §8.4, point 4)
// ---------------------------------------------------------------------------

export const ARGS_REF = /^\$([1-9][0-9]{0,2})\.(id|spaceId|threadId|peerId)$/;

export type RecordedOutputs = ReadonlyMap<number, { id?: string; spaceId?: string; threadId?: string; peerId?: string } | null>;

export type ServerCallCheck = { ok: true; effectiveArgs: Record<string, unknown> } | { ok: false };

/**
 * Verrou d'une action `server.call` (PC38, PC47). `expectedDigest` = `serverDigests[n]`. Refuse (`ok: false`, soit
 * `403 action_not_accepted`) quand :
 *   - le condensat de l'appel REÇU (`tool` = nom de la route, `args` non résolus, `argsRefs`) diffère ;
 *   - `refs` n'a pas exactement les clés d'`argsRefs`, ou une clé de `refs` est déjà dans `args` ;
 *   - pour un champ `f` d'`argsRefs[f] = "$m.x"` : `m` n'est pas dans `after` de l'action, n'est pas `done`, ou
 *     `refs[f]` ≠ la sortie `x` ENREGISTRÉE PAR L'API (action d'agent ou d'appareil).
 * Arguments exécutés : `args` ∪ `refs`.
 */
export function checkServerCall(input: {
    expectedDigest: string | undefined;
    after: readonly number[];
    states: ReadonlyMap<number, ActionState>;
    outputs: RecordedOutputs;
    call: { tool: string; args: Record<string, unknown>; argsRefs?: Record<string, string>; refs?: Record<string, string> };
}): ServerCallCheck {
    const { expectedDigest, after, states, outputs, call } = input;
    if (expectedDigest === undefined) return { ok: false };
    let digest: string;
    try {
        digest = serverCallDigest({ tool: call.tool, args: call.args, argsRefs: call.argsRefs });
    } catch (error) {
        if (error instanceof CanonicalJsonError) return { ok: false };
        throw error;
    }
    if (digest !== expectedDigest) return { ok: false };

    const argsRefs = call.argsRefs ?? {};
    const refs = call.refs ?? {};
    const fields = Object.keys(argsRefs);
    const refKeys = Object.keys(refs);
    if (fields.length !== refKeys.length || !fields.every((f) => Object.prototype.hasOwnProperty.call(refs, f))) return { ok: false };
    // Une clé de `refs` déjà présente dans `args` : la valeur de l'appel écraserait celle du plan.
    if (fields.some((f) => Object.prototype.hasOwnProperty.call(call.args, f))) return { ok: false };
    for (const f of fields) {
        const match = ARGS_REF.exec(argsRefs[f] ?? '');
        if (!match) return { ok: false };
        const m = Number(match[1]);
        const exported = match[2] as 'id' | 'spaceId' | 'threadId' | 'peerId';
        if (!after.includes(m) || states.get(m) !== 'done') return { ok: false };
        const recorded = outputs.get(m)?.[exported];
        if (typeof recorded !== 'string' || refs[f] !== recorded) return { ok: false };
    }
    return { ok: true, effectiveArgs: { ...call.args, ...refs } };
}
