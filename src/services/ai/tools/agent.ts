import { z } from 'zod';
import { TOOL_DOMAINS, type ToolSpec } from '../toolSpec.js';

export const agentTools: ToolSpec[] = [
    // Les trois outils de documentation sont category:'client' : les fichiers
    // markdown sont embarqués dans le bundle de synco_app (dossier `doc/`), pas
    // servis par l'API. Le backend n'a donc rien à exécuter, il se contente de
    // déclarer leur signature aux providers pilotés serveur.
    {
        name: 'list_documentation',
        thirdPartyText: false,
        domain: 'agent',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['documentation', 'aide', 'guide', 'chapitres'],
        core: false,
        runtime: 'device_only',
        description: "Lister TOUS les chapitres de documentation Synco disponibles (guide utilisateur et documentation de sécurité), avec leur identifiant et un résumé. À appeler en premier pour toute question sur une partie de l'application : repère ensuite tous les chapitres dont le titre/résumé recoupe le sujet (souvent plusieurs) et lis chacun avec 'read_documentation'.",
        parameters: z.object({}),
        category: 'client',
        mutating: false,
    },
    {
        name: 'read_documentation',
        thirdPartyText: false,
        domain: 'agent',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['documentation', 'aide', 'guide', 'lire'],
        core: false,
        runtime: 'device_only',
        description: "Lire le contenu COMPLET d'un chapitre de la documentation officielle de Synco (fonctionnement de l'application, sécurité, chiffrement), désigné par son identifiant obtenu via 'list_documentation'. Si plusieurs chapitres sont pertinents pour la question, appelle cet outil sur chacun avant de répondre : une réponse fondée sur un chapitre complet est plus fiable que sur de simples extraits de recherche. Sans identifiant, renvoie la liste des chapitres disponibles.",
        parameters: z.object({
            docId: z.string().optional(),
        }),
        category: 'client',
        mutating: false,
    },
    {
        name: 'search_documentation',
        thirdPartyText: false,
        domain: 'agent',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['documentation', 'aide', 'rechercher'],
        core: false,
        runtime: 'device_only',
        description: "Rechercher un mot ou une expression dans toute la documentation Synco (guide + sécurité) et obtenir des extraits tronqués, en nombre limité, avec leur chapitre d'origine. À utiliser seulement en complément de 'list_documentation', quand aucun titre de chapitre ne correspond clairement à la question — pas comme premier réflexe, et ne pas se contenter des extraits : lire ensuite le chapitre identifié en entier avec 'read_documentation'.",
        parameters: z.object({
            query: z.string().min(1),
        }),
        category: 'client',
        mutating: false,
    },
    {
        name: 'request_image_upload',
        thirdPartyText: false,
        domain: 'agent',
        risk: 'R0',
        defaultPolicy: 'interactive',
        keywords: ['image', 'logo', 'téléverser', 'recadrer'],
        core: false,
        runtime: 'device_only',
        description: "Demande à l'utilisateur de sélectionner et recadrer une image (ex: pour le logo d'un espace). "
            + "Met l'IA en pause et affiche une interface de recadrage. Une fois l'image validée, l'outil retourne "
            + "un identifiant temporaire (ex: 'img_12345') à réutiliser ensuite dans le champ 'logo' de "
            + "'create_space' ou 'update_space'. Préfère cet outil à un simple choix d'icône dès que l'utilisateur "
            + "mentionne vouloir une image, un logo personnalisé, ou un upload.",
        parameters: z.object({
            prompt: z.string().min(1).describe(
                "Le message à afficher à l'utilisateur (ex: 'Dépose le logo pour l'espace Marketing')."
            ),
        }),
        category: 'client',
        mutating: false,
        interactive: true,
    },
    {
        name: 'ask_question',
        thirdPartyText: false,
        domain: 'agent',
        risk: 'R0',
        defaultPolicy: 'interactive',
        keywords: ['question', 'clarifier', 'demander', 'choix'],
        core: true,
        runtime: 'yes',
        description: "Poser une question à l'utilisateur quand une information manque ou qu'un choix doit être tranché avant de continuer. "
            + "Appelle CET OUTIL plutôt que de poser la question dans ta réponse en texte libre : c'est ce qui affiche l'interface "
            + "de question dédiée et met la conversation en pause jusqu'à la réponse (une question en texte libre n'interrompt rien et "
            + "l'IA repart sans attendre). Propose 'options' pour des choix courts (boutons de réponse rapide) ; l'utilisateur peut "
            + "toujours répondre en texte libre à la place.",
        parameters: z.object({
            question: z.string().min(1).describe("La question posée à l'utilisateur."),
            options: z.array(z.string().min(1)).max(6).optional().describe(
                "Optionnel. Jusqu'à 6 choix courts proposés comme boutons de réponse rapide."
            ),
        }),
        category: 'client',
        mutating: false,
        interactive: true,
    },
    {
        // Server (et non « agent ») : l'exécution est un simple calcul sur le manifeste, sans état de conversation ;
        // le chargement des outils découverts dans l'ensemble de la conversation relève de L16.
        name: 'find_tools',
        thirdPartyText: false,
        domain: 'agent',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['outils', 'chercher', 'découvrir', 'capacités', 'tools', 'find'],
        core: true,
        runtime: 'yes',
        description: "Trouver les outils utiles à une tâche (par mots-clés et/ou par domaine) et obtenir leur schéma. "
            + "À appeler quand aucun outil chargé ne convient. Un outil qui passe par un plan d'action est rendu avec "
            + "la mention « à proposer par propose_actions ».",
        parameters: z.object({
            query: z.string().max(200).optional(),
            domain: z.enum(TOOL_DOMAINS).optional(),
            limit: z.number().int().min(1).max(20).optional(),
        }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, args, runtime, denied }) => {
            const { findTools } = await import('../toolSearch.js');
            const { loadDeniedTools } = await import('../orgToolPolicy.js');
            const refused = denied ?? await loadDeniedTools(orgId);
            return { ok: true, data: findTools({ query: args.query, domain: args.domain, limit: args.limit }, undefined, { denied: refused, runtime }) };
        },
    },
];
