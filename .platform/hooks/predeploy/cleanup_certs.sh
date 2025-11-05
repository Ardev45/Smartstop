#!/bin/bash
# Clean up old certificate files that might cause the old code path to execute

echo "Cleaning up old certificate files..."
rm -rf /var/app/current/certs
rm -rf /var/app/staging/certs
echo "Certificate cleanup complete"

