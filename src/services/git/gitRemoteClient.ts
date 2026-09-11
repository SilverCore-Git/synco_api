/**
 * Plomberie Git read-only pour le module Repos.
 *
 * Garantie non négociable : AUCUNE écriture vers le remote (jamais de push,
 * jamais de création/suppression de branche, jamais de PR/MR), et AUCUN
 * contenu de fichier (blob) ni objet arbre (tree) ne doit jamais transiter
 * ni être lisible côté serveur — seules des métadonnées (noms de branches,
 * sha/auteur/date/message de commit, ahead/behind, fork-point) sont
 * importées. Voir `assertNoTreeOrBlobObjects` ci-dessous pour la vérification
 * empirique de cette garantie après chaque fetch.
 *
 * Toute commande git est exécutée via `execFile` avec un tableau d'arguments
 * — JAMAIS de chaîne shell interpolée. `remoteUrl` vient de l'utilisateur et
 * ne doit donc jamais toucher un shell.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30_000;
// Approfondissement plafonné (cf. plan) : au-delà, on renonce à
// l'ahead/behind/fork-point pour cette branche plutôt que de bloquer tout le
// sync — un historique très divergent ne doit jamais faire échouer les
// autres connexions/branches.
const DEEPEN_CAP = 500;
const DEEPEN_STEP = 50;

export interface BranchSyncResult {
  name: string;
  isDefault: boolean;
  lastCommitSha: string | null;
  lastCommitAuthor: string | null;
  lastCommitDate: Date | null;
  lastCommitMessage: string | null;
  aheadCount: number | null;
  behindCount: number | null;
  forkPointSha: string | null;
  forkPointDate: Date | null;
}

export interface SyncSuccess {
  branches: BranchSyncResult[];
  defaultBranchName: string | null;
}

export interface SyncFailure {
  error: string;
  // true si le serveur distant ne respecte pas (ou ignore silencieusement)
  // le filtre partial-clone `tree:0` — signal distinct d'un échec réseau/auth
  // générique, jamais un fetch complet silencieux (cf. plan phase 7, risque #7).
  unsupported?: boolean;
}

export type SyncResult = SyncSuccess | SyncFailure;

export function isSyncFailure(result: SyncResult): result is SyncFailure {
  return 'error' in result;
}

class UnsupportedFilterError extends Error {
  constructor() {
    super(
      "Le serveur Git distant n'a pas honoré le filtre partial-clone " +
      "(tree:0) — des objets tree/blob ont été détectés localement après " +
      "le fetch. Synchronisation refusée pour ne jamais risquer de " +
      'récupérer le contenu des fichiers.'
    );
    this.name = 'UnsupportedFilterError';
  }
}

/**
 * Synchronise une connexion : liste les branches distantes et leurs
 * métadonnées (sha/auteur/date/message, ahead/behind, fork-point), sans
 * jamais récupérer le contenu des fichiers.
 *
 * Chaque appel utilise un dossier temporaire éphémère dédié, entièrement
 * nettoyé (y compris le fichier de clé privée) dans le `finally`, sur tous
 * les chemins de sortie (succès, échec attendu, exception).
 */
export async function syncRepoConnection(connection: {
  remoteUrl: string;
  privateKey: string;
}): Promise<SyncResult> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'synco-repos-'));
  const keyPath = path.join(tmpDir, 'id_ed25519');

  try {
    const keyContent = connection.privateKey.endsWith('\n')
      ? connection.privateKey
      : `${connection.privateKey}\n`;
    await fs.writeFile(keyPath, keyContent, { mode: 0o600 });
    await fs.chmod(keyPath, 0o600);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_SSH_COMMAND: buildGitSshCommand(keyPath),
      GIT_TERMINAL_PROMPT: '0',
      // Empêche toute config git globale/système de l'hôte d'influencer le
      // comportement (proxy, credential helper, alias...).
      GIT_CONFIG_NOSYSTEM: '1',
      HOME: tmpDir,
      // Défense en profondeur, indépendante de la validation d'entrée
      // (reposValidation.ts) : interdit à git d'utiliser tout transport
      // autre que ssh, quelle que soit la valeur de remoteUrl. Sans ça, un
      // remoteUrl du type `ext::sh -c '...'` exécuterait une commande shell
      // arbitraire côté serveur (transport `ext::` intégré à git) — c'est la
      // mitigation officiellement recommandée par git pour des URLs
      // non fiables.
      GIT_ALLOW_PROTOCOL: 'ssh',
    };

    await run(['init', '--bare', tmpDir], tmpDir, env);

    // 1. ls-remote — bon marché, liste des branches + détection HEAD symref.
    let lsRemoteStdout: string;
    try {
      const result = await run(['ls-remote', '--heads', '--symref', connection.remoteUrl], tmpDir, env);
      lsRemoteStdout = result.stdout;
    } catch (err) {
      return { error: `ls-remote a échoué : ${(err as Error).message}` };
    }

    const { branchNames, defaultBranchName: symrefDefault } = parseLsRemote(lsRemoteStdout);

    if (branchNames.length === 0) {
      // Dépôt vide — rien à fetcher.
      return { branches: [], defaultBranchName: symrefDefault };
    }

    await run(['remote', 'add', 'origin', connection.remoteUrl], tmpDir, env);

    // 2. fetch partiel — uniquement les objets commit (jamais tree/blob).
    try {
      await run(
        [
          '-c', 'protocol.version=2',
          'fetch', '--filter=tree:0', '--depth=1',
          'origin', '+refs/heads/*:refs/remotes/origin/*',
        ],
        tmpDir,
        env
      );
    } catch (err) {
      // Un échec explicite de la commande est un échec "propre" au sens du
      // plan — un problème réseau/auth générique, pas nécessairement un
      // filtre non supporté (voir l'audit d'objets ci-dessous pour ce cas).
      return { error: `fetch a échoué : ${(err as Error).message}`, unsupported: false };
    }

    // Vérification empirique de la garantie "zéro contenu" : si le serveur a
    // ignoré silencieusement le filtre (comportement documenté de certains
    // serveurs anciens), des objets tree/blob seraient présents localement.
    try {
      await assertNoTreeOrBlobObjects(tmpDir, env);
    } catch (err) {
      if (err instanceof UnsupportedFilterError) {
        return { error: err.message, unsupported: true };
      }
      throw err;
    }

    let defaultBranchName = symrefDefault;
    if (!defaultBranchName || !branchNames.includes(defaultBranchName)) {
      defaultBranchName =
        branchNames.find(n => n === 'main') ??
        branchNames.find(n => n === 'master') ??
        [...branchNames].sort()[0] ??
        null;
    }
    const defaultRef = defaultBranchName ? `refs/remotes/origin/${defaultBranchName}` : null;

    // 3. Approfondissement progressif pour merge-base / ahead-behind sur les
    // branches non-par-défaut (plafonné à DEEPEN_CAP).
    const forkPoints = new Map<string, string>();
    if (defaultRef) {
      const nonDefaultBranches = branchNames.filter(n => n !== defaultBranchName);
      const pending = new Set(nonDefaultBranches);
      let currentDepth = 1;

      while (pending.size > 0) {
        for (const name of [...pending]) {
          const sha = await mergeBase(defaultRef, `refs/remotes/origin/${name}`, tmpDir, env);
          if (sha) {
            forkPoints.set(name, sha);
            pending.delete(name);
          }
        }
        if (pending.size === 0 || currentDepth >= DEEPEN_CAP) break;

        const step = Math.min(DEEPEN_STEP, DEEPEN_CAP - currentDepth);
        try {
          await run(
            [
              '-c', 'protocol.version=2',
              'fetch', '--filter=tree:0', `--deepen=${step}`,
              'origin', '+refs/heads/*:refs/remotes/origin/*',
            ],
            tmpDir,
            env
          );
        } catch {
          // Approfondissement impossible (historique trop court côté
          // serveur, etc.) — avertissement doux : les branches encore en
          // attente resteront sans fork-point/ahead-behind.
          break;
        }

        try {
          await assertNoTreeOrBlobObjects(tmpDir, env);
        } catch (err) {
          if (err instanceof UnsupportedFilterError) {
            return { error: err.message, unsupported: true };
          }
          throw err;
        }

        currentDepth += step;
      }
    }

    // 4. Assemblage des métadonnées par branche.
    const branches: BranchSyncResult[] = [];
    for (const name of branchNames) {
      const ref = `refs/remotes/origin/${name}`;
      const meta = await getCommitMeta(ref, tmpDir, env);
      const isDefault = name === defaultBranchName;

      let forkPointSha: string | null = null;
      let forkPointDate: Date | null = null;
      let aheadCount: number | null = null;
      let behindCount: number | null = null;

      if (isDefault) {
        aheadCount = 0;
        behindCount = 0;
      } else if (defaultRef) {
        const sha = forkPoints.get(name) ?? null;
        if (sha) {
          forkPointSha = sha;
          const forkMeta = await getCommitMeta(sha, tmpDir, env);
          forkPointDate = forkMeta?.date ?? null;

          const ab = await aheadBehind(defaultRef, ref, tmpDir, env);
          if (ab) {
            aheadCount = ab.ahead;
            behindCount = ab.behind;
          }
        }
      }

      branches.push({
        name,
        isDefault,
        lastCommitSha: meta?.sha ?? null,
        lastCommitAuthor: meta?.author ?? null,
        lastCommitDate: meta?.date ?? null,
        lastCommitMessage: meta?.message ?? null,
        aheadCount,
        behindCount,
        forkPointSha,
        forkPointDate,
      });
    }

    return { branches, defaultBranchName };
  } catch (err) {
    return { error: (err as Error).message };
  } finally {
    // Nettoyage systématique, y compris en cas d'échec — la clé privée
    // déchiffrée ne doit jamais survivre à cet appel.
    await shredFile(keyPath);
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ============================================
// Exécution de commandes git — argv uniquement, jamais de shell string.
// ============================================

async function run(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      env,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout, stderr };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    throw new Error((e.stderr || e.message || String(err)).trim().split('\n').slice(0, 5).join(' | '));
  }
}

/**
 * `GIT_SSH_COMMAND` est ré-interprété par un shell en interne par git — mais
 * chaque composant ici est une chaîne fixe, non dérivée de `remoteUrl`
 * (l'entrée utilisateur). `keyPath` est généré par nous dans un tmpdir frais
 * (jamais contrôlé par l'utilisateur), donc aucune surface d'injection.
 */
function buildGitSshCommand(keyPath: string): string {
  const quotedKeyPath = `'${keyPath.replace(/'/g, `'\\''`)}'`;
  return [
    'ssh',
    `-i ${quotedKeyPath}`,
    '-o IdentitiesOnly=yes',
    '-o StrictHostKeyChecking=accept-new',
    '-o UserKnownHostsFile=/dev/null',
    '-o BatchMode=yes',
    '-o ConnectTimeout=15',
  ].join(' ');
}

function parseLsRemote(stdout: string): { branchNames: string[]; defaultBranchName: string | null } {
  let defaultBranchName: string | null = null;
  const branchNames: string[] = [];

  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;

    if (line.startsWith('ref: ')) {
      const rest = line.slice('ref: '.length);
      const [target] = rest.split('\t');
      if (target?.startsWith('refs/heads/')) {
        defaultBranchName = target.slice('refs/heads/'.length);
      }
      continue;
    }

    const [, ref] = line.split('\t');
    if (!ref || ref === 'HEAD') continue;
    if (ref.startsWith('refs/heads/')) {
      branchNames.push(ref.slice('refs/heads/'.length));
    }
  }

  return { branchNames, defaultBranchName };
}

/**
 * Vérifie qu'aucun objet `tree` ou `blob` n'est présent dans le dépôt bare
 * local après un fetch filtré — c'est la vérification empirique de la
 * garantie "zéro contenu" (voir plan, risque #7). `--filter=tree:0` promet
 * de n'envoyer que les commits ; un serveur qui l'ignore silencieusement
 * enverrait des trees/blobs malgré tout, ce que cette fonction détecte.
 */
async function assertNoTreeOrBlobObjects(tmpDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const { stdout } = await run(
    ['cat-file', '--batch-all-objects', '--batch-check=%(objecttype)'],
    tmpDir,
    env
  );
  for (const line of stdout.split('\n')) {
    const type = line.trim();
    if (type === 'tree' || type === 'blob') {
      throw new UnsupportedFilterError();
    }
  }
}

async function getCommitMeta(
  ref: string,
  tmpDir: string,
  env: NodeJS.ProcessEnv
): Promise<{ sha: string; author: string; date: Date; message: string } | null> {
  try {
    const { stdout } = await run(
      ['log', '-1', '--format=%H%x00%an <%ae>%x00%aI%x00%s', ref],
      tmpDir,
      env
    );
    const [sha, author, dateStr, subjectRaw] = stdout.split('\0');
    if (!sha) return null;
    return {
      sha,
      author: author ?? '',
      date: new Date(dateStr ?? ''),
      message: (subjectRaw ?? '').replace(/\n+$/, ''),
    };
  } catch {
    return null;
  }
}

/**
 * `git merge-base` — point de divergence par rapport à la branche par
 * défaut. Retourne `null` (plutôt que de lever) quand aucun ancêtre commun
 * n'est trouvé dans la fenêtre d'historique actuellement fetchée : c'est le
 * signal normal pour déclencher un approfondissement supplémentaire.
 */
async function mergeBase(
  defaultRef: string,
  branchRef: string,
  tmpDir: string,
  env: NodeJS.ProcessEnv
): Promise<string | null> {
  try {
    const { stdout } = await run(['merge-base', defaultRef, branchRef], tmpDir, env);
    const sha = stdout.trim();
    return sha || null;
  } catch {
    return null;
  }
}

async function aheadBehind(
  defaultRef: string,
  branchRef: string,
  tmpDir: string,
  env: NodeJS.ProcessEnv
): Promise<{ ahead: number; behind: number } | null> {
  try {
    const { stdout } = await run(
      ['rev-list', '--left-right', '--count', `${defaultRef}...${branchRef}`],
      tmpDir,
      env
    );
    const [left, right] = stdout.trim().split(/\s+/).map(Number);
    if (Number.isNaN(left) || Number.isNaN(right)) return null;
    // `defaultRef...branchRef` : gauche = commits atteignables depuis
    // defaultRef mais pas branchRef (= combien la branche est en retard),
    // droite = l'inverse (= combien la branche est en avance).
    return { behind: left, ahead: right };
  } catch {
    return null;
  }
}

async function shredFile(filePath: string): Promise<void> {
  try {
    const stat = await fs.stat(filePath);
    await fs.writeFile(filePath, crypto.randomBytes(stat.size));
  } catch {
    // Le fichier n'existe peut-être pas (échec avant écriture) — pas grave.
  }
  await fs.rm(filePath, { force: true }).catch(() => {});
}
