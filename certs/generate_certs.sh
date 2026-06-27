#!/bin/bash

# Script to generate trusted self-signed certificates for development
# This script generates certificates using mkcert (recommended) or OpenSSL

set -e

CERT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
echo "Certificate directory: $CERT_DIR"

# Check if mkcert is available
if command -v mkcert &> /dev/null; then
    echo "✅ mkcert found - generating trusted certificates"
    
    # Create local CA if it doesn't exist
    mkcert -install
    
    # Generate certificate for localhost and 192.168.1.73
    mkcert -key-file "$CERT_DIR/server.key" -cert-file "$CERT_DIR/server.crt" \
        localhost 127.0.0.1 ::1 192.168.1.73
    
    echo "✅ Certificates generated with mkcert (trusted by browsers)"
    echo "   Key:   $CERT_DIR/server.key"
    echo "   Cert:  $CERT_DIR/server.crt"
    
else
    echo "⚠️  mkcert not found - falling back to OpenSSL (self-signed, requires manual trust)"
    
    # Generate self-signed certificate with SAN using OpenSSL
    openssl req -x509 -out "$CERT_DIR/server.crt" -keyout "$CERT_DIR/server.key" \
        -newkey rsa:2048 -nodes -sha256 \
        -subj "/CN=localhost" \
        -addext "subjectAltName=DNS:localhost,DNS:192.168.1.73,IP:127.0.0.1,IP:192.168.1.73" \
        -days 3650
    
    echo "⚠️  Self-signed certificates generated"
    echo "   Key:   $CERT_DIR/server.key"
    echo "   Cert:  $CERT_DIR/server.crt"
    echo ""
    echo "⚠️  WARNING: These are self-signed certificates!"
    echo "   You must add a security exception in your browser:"
    echo ""
    echo "   Firefox:"
    echo "   1. Open: https://192.168.1.73:3467"
    echo "   2. Click 'Advanced' → 'Accept the Risk and Continue'"
    echo "   OR"
    echo "   1. Go to about:config"
    echo "   2. Set security.cert_pinning.enforcement_level to 0"
    echo ""
    echo "   Chrome/Edge:"
    echo "   1. Open: chrome://flags/#allow-insecure-localhost"
    echo "   2. Enable the flag and restart"
    echo ""
fi

# Set proper permissions
chmod 600 "$CERT_DIR/server.key"
chmod 644 "$CERT_DIR/server.crt"

echo ""
echo "📝 Make sure your .env files are configured:"
echo "   Backend (synco_api/.env):  API_USE_HTTPS=true"
echo "   Frontend (synco_app/.env):  VITE_USE_HTTPS=true"
echo ""
