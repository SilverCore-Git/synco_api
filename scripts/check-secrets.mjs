#!/usr/bin/env node
// Contrôle de secrets avant commit.
//   node scripts/check-secrets.mjs          → fichiers indexés (git add), lignes AJOUTÉES seulement
//                                              (le contenu déjà présent est audité par --all)
//   node scripts/check-secrets.mjs --all    → tous les fichiers suivis ou non ignorés
// Code de sortie 1 si un problème est trouvé. Les valeurs détectées ne sont jamais affichées.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { looksBinary, scanPath, scanText } from './lib/secrets.mjs';

const all = process.argv.includes('--all');

const git = (args) => execFileSync('git', args, { maxBuffer: 256 * 1024 * 1024 });
const names = (buf) => buf.toString('utf8').split('\0').filter(Boolean);

const files = all
  ? names(git(['ls-files', '-co', '--exclude-standard', '-z']))
  : names(git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']));

/** Numéros (1-based) des lignes ajoutées par l'index pour `file` (hunks `@@ -a,b +c,d @@`). */
const addedLines = (file) => {
  const diff = git(['diff', '--cached', '-U0', '--no-color', '--no-ext-diff', '--', file]).toString('utf8');
  const set = new Set();
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let i = 0; i < count; i++) set.add(start + i);
  }
  return set;
};

const findings = [];
for (const file of files) {
  findings.push(...scanPath(file));
  let buf;
  try {
    buf = all ? readFileSync(file) : git(['show', `:${file}`]);
  } catch {
    continue; // supprimé entre-temps
  }
  if (looksBinary(buf)) continue;
  const found = scanText(file, buf.toString('utf8'));
  if (all) {
    findings.push(...found);
  } else {
    const added = addedLines(file);
    findings.push(...found.filter((f) => f.line === null || added.has(f.line)));
  }
}

if (findings.length > 0) {
  console.error('check-secrets : commit refusé, éléments sensibles détectés :');
  for (const f of findings) console.error(`  ${f.file}${f.line ? `:${f.line}` : ''}  [${f.rule}]`);
  console.error('Retire-les (ou, si c\'est un faux positif justifié, ajoute « check-secrets:allow » sur la ligne).');
  process.exit(1);
}
console.log(`check-secrets : OK (${files.length} fichier${files.length > 1 ? 's' : ''} analysé${files.length > 1 ? 's' : ''})`);
