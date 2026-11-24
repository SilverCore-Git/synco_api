import { z } from 'zod';
import type { ToolSpec } from '../toolSpec.js';

export const filesTools: ToolSpec[] = [
    {
        // Catégorie 'client' obligatoire : le contenu est chiffré de bout en bout
        // côté navigateur avant l'upload, le serveur ne peut pas le produire.
        // La liste des extensions fait référence à synco_app/src/assets/utils/
        // textFileFormats.ts, qui valide pour de vrai à l'exécution.
        name: 'create_file',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['fichier', 'créer', 'texte', 'document'],
        core: false,
        runtime: 'device_only',
        description: "Créer un fichier texte UTF-8 dans l'espace Fichiers d'un espace de travail. "
            + "Extensions autorisées : txt, md, log, csv, json, xml, yml, ini, sql, html, css, scss, js, ts, vue, py, sh, java, c, cpp, cs, php, go, rs, rb. "
            + "Utilise list_spaces pour connaître les spaceId. Le résultat contient l'identifiant du fichier créé : "
            + "insère-le dans ta réponse sous la forme <file:IDENTIFIANT> pour que l'utilisateur voie une carte cliquable vers ce fichier.",
        parameters: z.object({
            spaceId: z.string(),
            name: z.string().min(1).max(255),
            content: z.string().optional(),
            folderId: z.string().optional(),
        }),
        category: 'client',
        mutating: true,
    },
    {
        // 'client' aussi : même route et mêmes permissions que la création
        // manuelle depuis le gestionnaire de fichiers, donc aucune logique
        // d'autorisation à redupliquer côté serveur.
        name: 'create_folder',
        thirdPartyText: false,
        domain: 'files',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['dossier', 'créer', 'répertoire'],
        core: false,
        runtime: 'device_only',
        description: "Créer un dossier dans l'espace Fichiers d'un espace de travail. "
            + "Utilise list_spaces pour connaître les spaceId. parentFolderId permet de créer un sous-dossier.",
        parameters: z.object({
            spaceId: z.string(),
            name: z.string().min(1).max(255),
            parentFolderId: z.string().optional(),
        }),
        category: 'client',
        mutating: true,
    },
];
