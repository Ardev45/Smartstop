#!/bin/bash

# Generate self-signed SSL certificate for local HTTPS server
# This is used when the Classic Load Balancer forwards HTTPS traffic to the instance

echo "🔐 Generating self-signed SSL certificate for Smart Stop Backend..."

# Create certs directory if it doesn't exist
mkdir -p certs

# Generate self-signed certificate valid for 365 days
openssl req -x509 -newkey rsa:2048 -nodes -sha256 \
  -subj '/CN=localhost/O=Digital Bay SRL/C=MD' \
  -keyout certs/server.key \
  -out certs/server.crt \
  -days 365

if [ $? -eq 0 ]; then
  echo "✅ Self-signed certificate generated successfully!"
  echo "📜 Certificate: certs/server.crt"
  echo "🔑 Private Key: certs/server.key"
  echo ""
  echo "Note: This is a self-signed certificate for internal use."
  echo "TLS termination should happen at the load balancer in production."
else
  echo "❌ Failed to generate certificate"
  echo "Make sure openssl is installed: brew install openssl (macOS) or apt-get install openssl (Linux)"
  exit 1
fi
