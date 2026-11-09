#!/bin/bash

# Script to generate trusted self-signed certificates for development
# This script generates certificates using mkcert (recommended) or OpenSSL

set -e

CERT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Noms et IP couverts en plus de localhost. dev.synco.local : accès depuis la VM Windows
# (fichier hosts de la VM → 192.168.122.1). WebAuthn refuse une IP comme identifiant de site.
DEV_HOSTS=(dev.synco.local)
DEV_IPS=(192.168.122.1 192.168.1.73)
echo "Certificate directory: $CERT_DIR"

# Check if mkcert is available
if command -v mkcert &> /dev/null; then
    echo "✅ mkcert found - generating trusted certificates"
    
    # Create local CA if it doesn't exist
    mkcert -install
    
    mkcert -key-file "$CERT_DIR/server.key" -cert-file "$CERT_DIR/server.crt" \
        localhost 127.0.0.1 ::1 "${DEV_HOSTS[@]}" "${DEV_IPS[@]}"
    
    echo "✅ Certificates generated with mkcert (trusted by browsers)"
    echo "   Key:   $CERT_DIR/server.key"
    echo "   Cert:  $CERT_DIR/server.crt"
    
else
    echo "ℹ️  mkcert absent : autorité de certification locale via OpenSSL"

    # Autorité locale, créée une seule fois puis réutilisée : on ne l'importe qu'une fois dans
    # chaque navigateur / OS client (ex. la VM Windows), et tous les certificats qu'elle signe
    # ensuite sont approuvés. Sans elle, WebAuthn (passkeys) est refusé sur une page en erreur TLS.
    if [ ! -f "$CERT_DIR/dev-ca.key" ] || [ ! -f "$CERT_DIR/dev-ca.crt" ]; then
        openssl req -x509 -new -nodes -newkey rsa:2048 -sha256 -days 3650 \
            -keyout "$CERT_DIR/dev-ca.key" -out "$CERT_DIR/dev-ca.crt" \
            -subj "/CN=Synco Dev CA" \
            -addext "basicConstraints=critical,CA:TRUE" \
            -addext "keyUsage=critical,keyCertSign,cRLSign"
        chmod 600 "$CERT_DIR/dev-ca.key"
        echo "✅ Autorité locale créée : $CERT_DIR/dev-ca.crt"
    fi

    SAN="DNS:localhost,IP:127.0.0.1,IP:::1"
    for h in "${DEV_HOSTS[@]}"; do SAN="$SAN,DNS:$h"; done
    for ip in "${DEV_IPS[@]}"; do SAN="$SAN,IP:$ip"; done

    EXT="$(mktemp)"
    trap 'rm -f "$EXT" "$CERT_DIR/server.csr"' EXIT
    printf 'subjectAltName=%s\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "$SAN" > "$EXT"

    openssl req -new -nodes -newkey rsa:2048 -sha256 \
        -keyout "$CERT_DIR/server.key" -out "$CERT_DIR/server.csr" -subj "/CN=dev.synco.local"
    # 825 jours : durée maximale qu'acceptent Safari / macOS pour un certificat serveur.
    openssl x509 -req -in "$CERT_DIR/server.csr" -CA "$CERT_DIR/dev-ca.crt" -CAkey "$CERT_DIR/dev-ca.key" \
        -CAcreateserial -out "$CERT_DIR/server.crt" -days 825 -sha256 -extfile "$EXT"

    echo "✅ Certificat signé par l'autorité locale ($SAN)"
    echo ""
    echo "   Sur chaque machine cliente, importez UNE FOIS $CERT_DIR/dev-ca.crt :"
    echo "   - Windows : double-clic → Installer le certificat → Ordinateur local →"
    echo "               « Autorités de certification racines de confiance »."
    echo "   - Firefox : Paramètres → Vie privée et sécurité → Certificats → Autorités → Importer"
    echo "               (ou security.enterprise_roots.enabled = true pour reprendre celles de Windows)."
    echo "   - Fedora  : sudo cp dev-ca.crt /etc/pki/ca-trust/source/anchors/ && sudo update-ca-trust"
fi

# Set proper permissions
chmod 600 "$CERT_DIR/server.key"
chmod 644 "$CERT_DIR/server.crt"

echo ""
echo "📝 Make sure your .env files are configured:"
echo "   Backend (synco_api/.env):  API_USE_HTTPS=true"
echo "   Frontend (synco_app/.env):  VITE_USE_HTTPS=true"
echo ""
