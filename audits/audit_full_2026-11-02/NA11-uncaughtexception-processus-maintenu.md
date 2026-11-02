# NA11 — Filet global `uncaughtException` : le processus continue dans un état indéterminé

|  |  |
|---|---|
| **Sévérité** | 🔵 Info |
| **OWASP** | API8:2023 — Security Misconfiguration |
| **CWE** | CWE-755 — Improper Handling of Exceptional Conditions |
| **Fichiers** | [`src/index.ts:16-21`](../../src/index.ts) · [`src/websocket/wsSafety.ts:33-48`](../../src/websocket/wsSafety.ts) |
| **CVSS 3.1 (estimé)** | 0.0 (durcissement) |
| **Statut** | ⚠️ revue de code — effet de bord du correctif QW1 |

---

## Description et localisation

```ts
// src/index.ts:16
process.on('unhandledRejection', (reason) => { console.error('[process] unhandledRejection:', reason); });
process.on('uncaughtException', (err) => { console.error('[process] uncaughtException:', err); });
```

Le correctif QW1 a ajouté deux protections :

- `safeOn` + `isValidWsPayload` : un filet **par handler** WebSocket, approprié ;
- un filet **global** qui avale aussi `uncaughtException`.

Pour `unhandledRejection`, journaliser sans arrêter est défendable. Pour `uncaughtException`, la documentation Node est explicite : l'état du processus n'est plus garanti (verrous et transactions à moitié appliqués, sockets dans un état incohérent, compteurs de quotas en mémoire faussés). Le commentaire affirme qu'« *un handler qui lève a déjà échoué sans effet de bord persistant* ». Cette hypothèse n'est vérifiable que pour les handlers WS audités, pas pour tout le code (cron de synchronisation ICS/Google, callbacks du CDN, PeerJS).

## Impact

Pas de vulnérabilité directe. Risque de comportement imprévisible et de contournement de contrôles en mémoire (limiteurs, caches de permissions) après une exception inattendue, que l'orchestrateur ne détectera pas puisque le processus reste « vivant ».

## Recommandation de remédiation

- Conserver `safeOn` (filet local) ; sur `uncaughtException`, journaliser puis **arrêter proprement** (`server.close()`, puis `process.exit(1)`) et laisser l'orchestrateur redémarrer (`restart: unless-stopped` déjà en place dans `docker-compose.yml`).
- Faire tourner PeerJS et les tâches planifiées dans des processus séparés pour que l'arrêt de l'un ne coupe pas les autres.
