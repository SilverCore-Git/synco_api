# NA8 — Invitations par e-mail : relais de messages vers n'importe quelle adresse, contenu partiellement contrôlé, sans quota dédié

|  |  |
|---|---|
| **Sévérité** | 🟢 Basse |
| **OWASP** | API6:2023 — Unrestricted Access to Sensitive Business Flows · API4:2023 — Unrestricted Resource Consumption |
| **CWE** | CWE-799 — Improper Control of Interaction Frequency · CWE-451 — User Interface Misrepresentation of Critical Information |
| **Fichiers** | [`src/routes/orgs.users.ts:212-312`](../../src/routes/orgs.users.ts) · [`src/services/emailTemplates.ts:253-298`](../../src/services/emailTemplates.ts) · [`prisma/schema.prisma:96`](../../prisma/schema.prisma) (`maxOrgs @default(1)`) |
| **CVSS 3.1 (estimé)** | 3.5 — `AV:N/AC:L/PR:L/UI:R/S:U/C:N/I:L/A:N` |
| **Statut** | ⚠️ confirmé par revue de code — fonctionnalité ajoutée après le 01/10 (commit `7e78c82`) |

---

## Description et localisation

`POST /api/orgs/users/inviteLink/email` envoie un e-mail depuis le SMTP Synco vers l'adresse de son choix. Il faut seulement être propriétaire ou titulaire de `ORG_MEMBERS` dans une organisation, et **tout compte peut créer une organisation** (`maxOrgs @default(1)`).

Le contenu est partiellement contrôlé par l'émetteur :

```ts
// emailTemplates.ts:256
const headline = inviter ? `${inviter} vous invite à rejoindre ${orgName}` : ...;
const subject  = `Invitation à rejoindre ${orgName} sur Synco`;
```

- `orgName` : 255 caractères libres (nom d'org modifiable à volonté via `PATCH /api/orgs/:orgId`) ;
- `inviter` : nom affiché du compte, 2 × 100 caractères via `PATCH /me/name`.

Le HTML est correctement échappé (`escapeHtml`) : pas d'injection de balisage. En revanche, le **sujet** et le **titre** portent un texte arbitraire, signé par le domaine Synco (SPF/DKIM valides).

Aucun quota propre à ce flux : seul le limiteur global `/api` (300 requêtes / 15 min / IP) s'applique, et rien ne limite le nombre d'invitations en attente par organisation. Renvoyer une invitation à la même adresse remplace l'ancienne et renvoie un e-mail (`orgs.users.ts:266-273`).

## Impact

- **Hameçonnage à la marque Synco** : `orgName = "Votre compte Synco sera suspendu — rappelez le 01 23 45 67 89"` arrive dans la boîte de n'importe qui, depuis l'expéditeur légitime.
- **Harcèlement / spam** : ~1 200 e-mails par heure et par IP, à multiplier par le nombre d'IP.
- **Réputation d'envoi** : signalements de spam sur le domaine et l'IP SMTP de Synco, ce qui dégrade la délivrabilité des notifications légitimes (alertes de sécurité, réinitialisations).

## Preuve de concept / scénario d'exploitation

```bash
# Compte neuf : créer une org au nom trompeur, puis inviter en boucle
ORG=$(curl -sk -X POST https://api.synco.one/api/orgs -H "Authorization: Bearer $T" \
  -H 'Content-Type: application/json' -d '{"name":"Sécurité Synco : action requise sous 24h"}' | jq -r .id)
while read addr; do
  curl -sk -X POST https://api.synco.one/api/orgs/users/inviteLink/email -H "Authorization: Bearer $T" \
    -H 'Content-Type: application/json' -d "{\"organizationId\":\"$ORG\",\"email\":\"$addr\"}"
done < cibles.txt
```

## Recommandation de remédiation

1. Quota dédié par utilisateur **et** par organisation (par exemple 20 invitations par heure, 100 par jour), et plafond d'invitations en attente par org.
2. Ne pas envoyer d'e-mail tant que l'organisation est récente ou vide (par exemple moins de 24 h ou un seul membre), ou exiger un e-mail vérifié pour l'inviteur.
3. Neutraliser le contenu libre dans le **sujet** : sujet fixe (« Vous avez reçu une invitation sur Synco »), nom de l'org seulement dans le corps, entre guillemets typographiques et tronqué à 60 caractères.
4. Mettre en place un lien de désinscription / blocage pour le destinataire, et surveiller les taux de rebond et de plainte.
