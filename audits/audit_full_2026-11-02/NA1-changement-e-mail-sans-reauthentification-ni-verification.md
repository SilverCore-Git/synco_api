# NA1 — Changement d'adresse e-mail sans ré-authentification ni vérification : prise de contrôle du compte et usurpation d'adresse

|  |  |
|---|---|
| **Sévérité** | 🟠 Élevée |
| **OWASP** | API2:2023 — Broken Authentication · API6:2023 — Unrestricted Access to Sensitive Business Flows |
| **CWE** | CWE-620 — Unverified Password Change · CWE-306 — Missing Authentication for Critical Function · CWE-345 — Insufficient Verification of Data Authenticity |
| **Fichiers** | [`src/routes/users.ts:789-890`](../../src/routes/users.ts) (`PATCH /me/email`) · [`src/validators/index.ts:243-245`](../../src/validators/index.ts) · [`src/routes/orgs.users.ts:454`](../../src/routes/orgs.users.ts) (acceptation nominative) |
| **CVSS 3.1 (estimé)** | 7.1 — `AV:N/AC:H/PR:L/UI:N/S:U/C:H/I:H/A:N` |
| **Statut** | ⚠️ confirmé par revue de code (comportement Keycloak de réinitialisation à confirmer sur le realm de production) |

---

## Description et localisation

`PATCH /api/users/me/email` change l'adresse **immédiatement**, côté Keycloak puis en base, sur la seule foi du jeton d'accès :

```ts
// src/routes/users.ts:789
router.patch('/me/email', validateRequest(validators.updateUserEmailSchema), async (req, res) => {
    const { email } = req.body;              // aucun currentPassword
    ...
    await kcAdminClient.users.update({ id: userId }, {
        email,
        emailVerified: false,
        ...(usernameFollowsEmail && { username: email }),   // l'identifiant de connexion change aussi
    });
    await prisma.user.update({ where: { id: userId }, data: { email } });
```

La route voisine `POST /me/password` exige au contraire le mot de passe courant ([`users.ts:913-921`](../../src/routes/users.ts)), précisément pour qu'un « *token d'accès volé/rejoué ne suffise pas à changer le mot de passe* ». Le changement d'e-mail, lui, n'a ni ré-authentification ni double opt-in (« choix produit » documenté en commentaire). Il ouvre donc un chemin équivalent au changement de mot de passe, sans la protection de ce dernier :

1. l'e-mail est l'identifiant de connexion (`registrationEmailAsUsername`, le username suit l'e-mail) ;
2. l'e-mail est le canal de « mot de passe oublié » de Keycloak.

La nouvelle adresse n'est jamais prouvée. `User.email` est pourtant utilisé comme identité de confiance ailleurs :

| Usage | Emplacement | Conséquence d'une adresse non prouvée |
|---|---|---|
| Invitation nominative : seul le compte « portant » l'adresse invitée peut l'accepter | [`orgs.users.ts:454`](../../src/routes/orgs.users.ts) | n'importe quel compte qui s'attribue l'adresse passe le contrôle |
| Annuaire de l'organisation (`GET /api/orgs/:orgId`, `member:new`) | `orgs.users.ts:520-527` | un membre s'affiche avec l'adresse d'un dirigeant |
| Détection de doublon à l'invitation (« déjà membre ») | [`orgs.users.ts:260`](../../src/routes/orgs.users.ts) | l'inviteur reçoit un 409 et n'invite pas la vraie personne |

L'alerte envoyée à l'ancienne adresse ([`users.ts:873-880`](../../src/routes/users.ts)) est utile, mais elle arrive **après** le changement et ne permet pas de l'annuler.

## Impact

- **Prise de contrôle durable du compte** à partir d'un simple jeton d'accès (XSS, poste partagé, jeton fuité dans un journal, extension malveillante). Le jeton dure 5 minutes, mais 5 minutes suffisent à changer l'e-mail puis à lancer la réinitialisation. Les sessions SSO existantes de la victime ne sont pas révoquées par ce changement.
- **Usurpation d'adresse sans aucun vol** : n'importe quel utilisateur s'attribue `ceo@client.fr` (si aucun compte ne la porte encore) et l'affiche dans l'annuaire des organisations dont il est membre.
- **Contournement de la liaison nominative des invitations** (ajoutée le 07/10, commit `7e78c82`) pour qui obtient le code (transfert d'e-mail, boîte partagée, capture d'écran).
- **Squat d'adresse** : la vraie personne ne peut plus créer de compte avec son adresse (409 Keycloak), et les invitations qui lui sont destinées échouent.

## Preuve de concept / scénario d'exploitation

**Prise de contrôle à partir d'un jeton volé**

```bash
# 1. Avec le jeton d'accès de la victime (5 min de validité suffisent)
curl -k -X PATCH https://api.synco.one/api/users/me/email \
  -H "Authorization: Bearer $VICTIM_TOKEN" -H 'Content-Type: application/json' \
  -d '{"email":"attaquant@evil.tld"}'
# → 200, username Keycloak = attaquant@evil.tld, emailVerified=false

# 2. Page de connexion Keycloak → « Mot de passe oublié » → attaquant@evil.tld
#    → lien de réinitialisation reçu par l'attaquant → nouveau mot de passe.
# 3. Connexion avec attaquant@evil.tld. La victime est exclue de son compte
#    (son identifiant n'existe plus) ; le PIN E2EE reste à casser (voir NF1 côté app).
```

**Contournement d'une invitation nominative**

```text
Alice (admin) invite bob@client.fr → e-mail avec /invite/<code>, transféré par erreur sur une liste.
Mallory (compte quelconque) : PATCH /me/email {"email":"bob@client.fr"} → 200
Mallory : POST /api/orgs/users/inviteLink/accept {"code":"<code>"} → 200, membre de l'org
L'annuaire affiche « bob@client.fr ».
```

## Recommandation de remédiation

1. **Exiger le mot de passe courant** (même vérification que `/me/password`, et même limiteur `passwordLimiter`) avant tout changement d'e-mail.
2. **Double opt-in** : enregistrer l'adresse demandée comme « en attente », envoyer un lien signé et à durée courte à la **nouvelle** adresse, et n'appliquer le changement (Keycloak + base) qu'après clic. Envoyer en parallèle à l'ancienne adresse un lien d'annulation.
3. Après application : `kcAdminClient.users.logout({ id })` pour révoquer les autres sessions, comme après un changement de mot de passe.
4. Ne jamais utiliser `User.email` comme preuve d'identité tant que `emailVerified` est faux. Pour l'acceptation nominative, vérifier `email_verified` dans le jeton Keycloak, ou, mieux, lier l'invitation à un compte existant au moment de l'envoi.

```ts
// Esquisse
router.patch('/me/email', passwordLimiter, validateRequest(changeEmailSchema), async (req, res) => {
  const { email, currentPassword } = req.body;
  const kcUser = await kcAdminClient.users.findOne({ id: req.user!.sub });
  if (!kcUser?.username || !(await verifyUserPassword(kcUser.username, currentPassword))) {
    return res.status(400).json({ error: 'Mot de passe actuel incorrect' });
  }
  const token = await createPendingEmailChange(req.user!.sub, email);   // TTL 30 min, usage unique
  await sendEmail({ to: email, ...buildConfirmEmailChange(token) });
  return res.status(202).json({ pending: true });
});
```
