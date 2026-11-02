# NA7 — Aperçus de liens : oracle de sondage réseau (erreurs brutes, aucun filtre de port) et proxy d'image public

|  |  |
|---|---|
| **Sévérité** | 🟡 Moyenne |
| **OWASP** | API7:2023 — Server Side Request Forgery · API4:2023 — Unrestricted Resource Consumption |
| **CWE** | CWE-918 — SSRF (blind) · CWE-209 — Generation of Error Message Containing Sensitive Information |
| **Fichiers** | [`src/routes/linkPreview.ts:31-34`](../../src/routes/linkPreview.ts) · [`src/services/linkPreview/linkPreviewFetchService.ts:47-61`, `:133`](../../src/services/linkPreview/linkPreviewFetchService.ts) · [`src/services/linkPreview/linkPreviewService.ts:21-29`](../../src/services/linkPreview/linkPreviewService.ts) · [`src/routes/linkPreviewImage.ts`](../../src/routes/linkPreviewImage.ts) · [`src/utils/imagePreviewTicket.ts`](../../src/utils/imagePreviewTicket.ts) · [`src/utils/ssrfGuard.ts:168-186`](../../src/utils/ssrfGuard.ts) |
| **CVSS 3.1 (estimé)** | 4.3 — `AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:N/A:N` |
| **Statut** | ⚠️ confirmé par revue de code — fonctionnalité ajoutée après le 01/10 |

---

## Description et localisation

`GET /api/link-preview?url=` fait récupérer par le serveur une URL arbitraire fournie par un utilisateur authentifié. Le socle anti-SSRF est correct : résolution DNS puis connexion épinglée sur l'IP vérifiée, blocage des plages privées et réservées (IPv4/IPv6, NAT64, 6to4…), revalidation à chaque redirection (3 au maximum), HTTPS obligatoire hors développement, taille et délai bornés. Trois faiblesses restent.

### 1. Message d'erreur réseau brut renvoyé au client

```ts
// linkPreviewFetchService.ts:133
req.on('error', (err) => settle({ ok: false, error: err instanceof Error ? err.message : 'Erreur réseau.' }));
// linkPreview.ts:33
res.status(422).json({ error: result.error || 'Impossible de générer un aperçu pour ce lien' });
```

Le client distingue `connect ECONNREFUSED 203.0.113.7:8443`, `timeout`, une erreur TLS (`self-signed certificate`, `Hostname/IP does not match certificate's altnames`…) et `Le serveur a répondu 401`. Le code HTTP du serveur distant est également renvoyé.

### 2. Aucun filtre de port

`port: parsed.port || 443` : tout port est accepté. Combiné au point 1, l'API sert de **scanner de ports TCP authentifié** depuis l'IP du serveur Synco, vers tout hôte public. Cela inclut l'**IP publique du serveur lui-même** via un nom DNS de l'attaquant qui pointe dessus : ce n'est pas une IP privée, donc le garde laisse passer. Si le pare-feu autorise le « hairpin », l'attaquant cartographie les services liés sur `0.0.0.0` (PostgreSQL 5432, PeerJS 9001, WebSocket 3467, écouteur de rappels CDN s'il n'est pas lié à `127.0.0.1`…).

### 3. Proxy d'image public, ticket non lié à l'utilisateur, cache partagé

- Le ticket HMAC signe l'URL de l'image. Or cette URL vient de la balise `og:image` d'une page que l'attaquant contrôle. N'importe quel compte obtient donc un ticket pour **n'importe quelle URL d'image**, servie ensuite depuis l'origine `api.synco.one` par une route **non authentifiée**, avec `Cache-Control: public, max-age=3600, immutable`.
- Le cache des aperçus (`LRUCache`, 1 000 entrées) est partagé entre tous les utilisateurs et indexé par l'URL exacte : le temps de réponse indique si un autre utilisateur a déjà prévisualisé ce lien dans l'heure (faible oracle inter-utilisateurs).
- Le limiteur dédié (40/min par utilisateur) protège `/api/link-preview`, mais pas `/api/link-preview-image`, qui n'a que le quota global par IP (300/15 min). Un ticket valable 15 min y peut être rejoué librement ; seul le premier appel déclenche un téléchargement (jusqu'à 3 Mo).

## Impact

- Reconnaissance réseau depuis l'infrastructure Synco (ports ouverts, services TLS internes exposés sur l'IP publique, présence de WAF). Les sondages sont attribués à l'IP du serveur Synco.
- Abus de réputation : contenu image arbitraire servi sous le domaine de l'API.
- Pas de lecture de réponse interne : les plages privées sont bloquées, la réponse doit être du HTML, et seules les balises OG sont renvoyées.

## Preuve de concept / scénario d'exploitation

```bash
for p in 22 5432 3467 9001 9002 8080; do
  curl -sk "https://api.synco.one/api/link-preview?url=https://self.attacker.tld:$p/" \
       -H "Authorization: Bearer $TOKEN" | jq -r ".error" | sed "s/^/$p: /"
done
# self.attacker.tld A <IP publique du serveur Synco>
# 22: connect ECONNREFUSED …   5432: Client network socket disconnected before secure TLS connection…
# 9001: Le serveur a répondu 404.   → port ouvert, service HTTP
```

## Recommandation de remédiation

1. Ne renvoyer qu'un message générique (`Impossible de générer un aperçu pour ce lien`) et journaliser le détail côté serveur.
2. Restreindre les ports à 443 (et 80 en développement), et refuser l'IP publique du serveur et de ses voisins (liste `SSRF_EXTRA_DENY` en configuration).
3. Lier le ticket d'image au `sub` demandeur et à une durée plus courte (2 min). Appliquer `linkPreviewLimiter` (clé IP) à `/api/link-preview-image`. Passer `Cache-Control` à `private`.
4. Faire sortir ces requêtes par un proxy d'egress dédié (pas d'accès au réseau de l'hôte), ce qui règle aussi le cas « hairpin ».
5. Voir aussi [NF3 côté app](../../../synco_app/audits/audit_full_2026-11-02/NF3-apercus-de-liens-fuite-des-url-des-messages-e2ee.md) : le déclenchement automatique de cette route pour chaque message reçu pose un problème de confidentialité E2EE distinct.
