# NA2 — Serveur PeerJS : le ticket est vérifié *après* l'enregistrement, la file de signalisation en attente est livrée à l'imposteur

|  |  |
|---|---|
| **Sévérité** | 🟡 Moyenne |
| **OWASP** | API2:2023 — Broken Authentication |
| **CWE** | CWE-367 — Time-of-check Time-of-use · CWE-288 — Authentication Bypass Using an Alternate Path |
| **Fichiers** | [`src/peer-server/peer.ts:82-93`](../../src/peer-server/peer.ts) · `node_modules/peer/dist/module.mjs:305-352` et `:538-546` (`peer@1.0.2`) · [`src/utils/peerTicket.ts`](../../src/utils/peerTicket.ts) |
| **CVSS 3.1 (estimé)** | 4.8 — `AV:N/AC:H/PR:N/UI:N/S:U/C:L/I:N/A:L` |
| **Statut** | ⚠️ confirmé par revue de code (synco + bibliothèque) — **contournement partiel du correctif FC6 §4** |

---

## Description et localisation

Le correctif FC6 §4 lie un identifiant de pair PeerJS au compte Synco par un ticket HMAC. Le contrôle est posé dans l'écouteur `connection` :

```ts
// src/peer-server/peer.ts:82
peerServer.on('connection', (client) => {
    const sub = verifyPeerTicket(client.getToken());
    const id = client.getId();
    void (async () => {
        if (!sub || !(await ownsPeerId(sub, id))) {
            client.getSocket()?.close();      // fermeture a posteriori
            return;
        }
    })();
});
```

Or, dans `peer@1.0.2`, cet événement n'est émis qu'**une fois le client enregistré et servi** :

```js
// node_modules/peer/dist/module.mjs
_registerClient({ socket, id, token }) {           // :315
    const newClient = new Client({ id, token });
    this.realm.setClient(newClient, id);            // l'id est pris
    socket.send(JSON.stringify({ type: "OPEN" }));
    this._configureWS(socket, newClient);           // → emit("connection") (:352)
}
...
wss.on("connection", (client) => {                  // :538
    const messageQueue = realm.getMessageQueueById(client.getId());
    if (messageQueue) {
        while (message = messageQueue.readMessage())
            messageHandler.handle(client, message); // :542 — file livrée au nouveau socket
        realm.clearMessageQueue(client.getId());    // puis vidée
    }
    app.emit("connection", client);                 // seulement maintenant : handler Synco
});
```

Lorsqu'un pair est hors ligne (ou en cours de reconnexion), le serveur met en file les messages `OFFER`, `ANSWER` et `CANDIDATE` qui lui sont adressés. Il suffit d'ouvrir un WebSocket `…/webrtc/peerjs?key=peerjs&id=<sub-victime>&token=n-importe-quoi` : le serveur livre la file à ce socket, la vide, puis le handler Synco ferme la connexion. La clé PeerJS est publique par construction. **Aucun compte Synco n'est nécessaire** : un ticket invalide ne déclenche la fermeture qu'après la livraison.

Contenu d'un `OFFER` Synco ([`synco_app/src/composables/useSecurePeer.ts:1252-1258`](../../../synco_app/src/composables/useSecurePeer.ts)) : SDP complet (candidats ICE, donc **adresses IP publiques et privées de l'appelant**, empreinte DTLS), `metadata.publicKeyJWK` (clé de session éphémère) et `metadata.callId`.

## Impact

- **Fuite d'adresses IP** de quiconque appelle un utilisateur hors ligne ou en reconnexion (géolocalisation, réseau d'entreprise interne).
- **Déni de service ciblé des appels** : la file est vidée au profit de l'imposteur, et l'appel légitime n'aboutit jamais. Une boucle de reconnexion rapide sur l'identifiant d'une victime suffit.
- **Squat d'identifiant** pendant la fenêtre d'enregistrement : la vraie victime reçoit `ID-TAKEN`.
- Pas d'interception média démontrée : le handshake applicatif est désormais authentifié par MAC (FC6), et l'imposteur est fermé avant d'avoir pu répondre de façon fiable. Cette conclusion repose sur la revue de code ; la course `ANSWER`-avant-fermeture n'a pas été testée.

## Preuve de concept / scénario d'exploitation

```js
// Node ≥ 18 — aucun jeton Synco requis
import WebSocket from 'ws';
const victim = '1f0c…-keycloak-sub';            // identifiant connu de tout co-membre
setInterval(() => {
  const ws = new WebSocket(`wss://api.synco.one:9001/webrtc/peerjs?key=peerjs&id=${victim}&token=x`);
  ws.on('message', (m) => {
    const msg = JSON.parse(m);
    if (msg.type === 'OFFER' || msg.type === 'CANDIDATE') console.log('[leak]', msg.src, JSON.stringify(msg.payload).slice(0, 300));
  });
}, 500);
```

Pendant qu'Alice appelle Bob (hors ligne), la boucle reçoit l'`OFFER` d'Alice (SDP, candidats ICE avec ses IP) et l'appel d'Alice échoue en silence.

## Recommandation de remédiation

Vérifier le ticket **avant** l'enregistrement, au moment de la mise à niveau WebSocket, et non dans l'événement `connection` :

1. Monter PeerJS avec `ExpressPeerServer` sur un serveur HTTP contrôlé par synco_api, et intercepter l'événement `upgrade` pour valider `token` et `id` (`verifyPeerTicket` + `ownsPeerId`) avant de passer la main au `WebSocketServer` de PeerJS. Toute requête invalide reçoit `401` et `socket.destroy()`.
2. Pour les identifiants `-meet` (vérification asynchrone en base), faire la requête Prisma dans le gestionnaire `upgrade`, avant l'acceptation.
3. Réduire `expire_timeout` / `cleanup_out_msgs` pour limiter la durée de vie des messages en file.
4. Ajouter un test de non-régression : socket avec un ticket invalide pour un id ayant des messages en file → aucun message reçu.

Attention : un simple `server.prependListener('upgrade', async …)` ne suffit pas. L'écouteur `upgrade` de PeerJS s'exécute dans le même tour de boucle et n'attend pas une promesse. Il faut que le gestionnaire Synco soit le **seul** abonné à `upgrade` et qu'il ne délègue à PeerJS qu'après validation :

```ts
// Esquisse : un serveur HTTP dédié dont Synco possède l'événement 'upgrade'
const server = http.createServer();
ExpressPeerServer(server, { path: '/webrtc', key: KEY, allow_discovery: false });
const peerUpgrade = server.listeners('upgrade');      // écouteur(s) installé(s) par PeerJS
server.removeAllListeners('upgrade');

server.on('upgrade', async (req, socket, head) => {
  const u = new URL(req.url ?? '', 'https://peer');
  const sub = verifyPeerTicket(u.searchParams.get('token'));
  const ok = !!sub && (await ownsPeerId(sub, u.searchParams.get('id') ?? '').catch(() => false));
  if (!ok) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  for (const l of peerUpgrade) (l as (...a: unknown[]) => void).call(server, req, socket, head);
});
```

Alternative plus robuste : remplacer le serveur PeerJS par une signalisation WebRTC portée par Socket.IO, déjà authentifiée (les identifiants de pair y transitent déjà, voir P21).
