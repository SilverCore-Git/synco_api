#!/usr/bin/env sh
# AC de développement pour le cachet de signature électronique
# (vibe/features/E_SIGNATURE_FEATURE.md §5.1).
#
#   sh scripts/signature-dev-ca.sh [dossier]   (défaut : secrets/signature)
#
# Produit, en ECDSA P-256 :
#   ca.key / ca.crt          AC racine de dev (10 ans) — à faire confiance dans le
#                            lecteur PDF pour voir une signature « valide »
#   seal.key                 clé privée du cachet, PKCS#8 (SIGN_SEAL_KEY_FILE)
#   seal-chain.pem           certificat du cachet puis l'AC (SIGN_SEAL_CERT_CHAIN_FILE)
#
# JAMAIS en production : la prod utilise un certificat de cachet délivré par un
# prestataire de confiance européen (QTSP), même format de fichiers.
set -eu

DIR="${1:-secrets/signature}"
mkdir -p "$DIR"
umask 077

if [ -e "$DIR/seal.key" ]; then
    echo "Le cachet existe déjà dans $DIR : supprimez-le d'abord pour en générer un autre." >&2
    exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/ca.cnf" <<'EOF'
[req]
distinguished_name = dn
prompt = no
[dn]
C = FR
O = Synco (developpement)
CN = Synco AC de developpement
[ca_ext]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
EOF

cat > "$TMP/seal.cnf" <<'EOF'
[req]
distinguished_name = dn
prompt = no
[dn]
C = FR
O = Synco (developpement)
CN = Synco Cachet de signature (developpement)
[seal_ext]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, nonRepudiation
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
EOF

openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$DIR/ca.key"
openssl req -new -x509 -key "$DIR/ca.key" -sha256 -days 3650 -config "$TMP/ca.cnf" -extensions ca_ext -out "$DIR/ca.crt"

openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$DIR/seal.key"
openssl req -new -key "$DIR/seal.key" -config "$TMP/seal.cnf" -out "$TMP/seal.csr"
openssl x509 -req -in "$TMP/seal.csr" -CA "$DIR/ca.crt" -CAkey "$DIR/ca.key" -CAcreateserial -CAserial "$TMP/ca.srl" \
    -sha256 -days 1095 -extfile "$TMP/seal.cnf" -extensions seal_ext -out "$TMP/seal.crt"

cat "$TMP/seal.crt" "$DIR/ca.crt" > "$DIR/seal-chain.pem"
chmod 600 "$DIR"/*.key

echo "Cachet de dev créé dans $DIR. À mettre dans .env :"
echo "  SIGN_SEAL_KEY_FILE=$DIR/seal.key"
echo "  SIGN_SEAL_CERT_CHAIN_FILE=$DIR/seal-chain.pem"
