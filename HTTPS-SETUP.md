# HTTPS Configuration for SmartStop Backend

## Overview

The SmartStop backend now supports dual-port listening on both HTTP (port 80) and HTTPS (port 443) to work with AWS Classic Load Balancer configurations.

## Architecture

```
Internet → Classic Load Balancer (TLS Termination) → EC2 Instance (HTTP:80 + HTTPS:443)
```

The server listens on both ports:
- **Port 80 (HTTP)**: For health checks and HTTP traffic
- **Port 443 (HTTPS)**: For HTTPS traffic forwarded by the load balancer

## Self-Signed Certificate

Since TLS termination happens at the load balancer, the backend uses a **self-signed certificate** for local HTTPS handling. This certificate is automatically generated on first startup.

### Automatic Generation

The server will automatically generate a self-signed certificate on first startup if one doesn't exist:

```bash
npm start
```

The certificate will be stored in:
- `certs/server.crt` - Certificate file
- `certs/server.key` - Private key file

### Manual Generation

You can also generate the certificate manually using the provided script:

```bash
./generate-cert.sh
```

Or using openssl directly:

```bash
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes -sha256 \
  -subj '/CN=localhost/O=Digital Bay SRL/C=MD' \
  -keyout certs/server.key \
  -out certs/server.crt \
  -days 365
```

## Environment Variables

Configure the ports using environment variables:

```bash
HTTP_PORT=80          # Default: 80
HTTPS_PORT=443        # Default: 443
ENFORCE_HTTPS=true    # Redirect HTTP to HTTPS
```

## Security Notes

1. **Self-Signed Certificate**: The certificate is self-signed and only used for internal communication
2. **TLS Termination**: Actual TLS termination should happen at the load balancer
3. **Certificate Validity**: Certificate is valid for 365 days
4. **Not in Git**: Certificates are excluded from version control via `.gitignore`

## Load Balancer Configuration

### Classic Load Balancer Setup:

1. **Listener Configuration**:
   - Frontend: HTTPS:443 → Backend: HTTPS:443
   - Frontend: HTTP:80 → Backend: HTTP:80

2. **Health Check**:
   - Protocol: HTTP
   - Port: 80
   - Path: `/healthz`

3. **Security Group**:
   - Allow inbound on port 80 (HTTP)
   - Allow inbound on port 443 (HTTPS)

## Deployment

When deploying to AWS Elastic Beanstalk with a Classic Load Balancer:

1. The load balancer handles TLS termination with a valid SSL certificate
2. The backend receives traffic on both HTTP and HTTPS ports
3. The self-signed certificate is used for internal HTTPS handling
4. Health checks use HTTP on port 80

## Troubleshooting

### Certificate Generation Fails

If automatic certificate generation fails:

1. Ensure `openssl` is installed:
   ```bash
   # macOS
   brew install openssl
   
   # Ubuntu/Debian
   apt-get install openssl
   ```

2. Run the manual generation script:
   ```bash
   ./generate-cert.sh
   ```

3. Check permissions on the `certs` directory

### Port Permission Issues

Running on ports 80 and 443 requires elevated privileges:

```bash
# Development (use higher ports)
HTTP_PORT=8080 HTTPS_PORT=8443 npm start

# Production (requires sudo or proper user permissions)
sudo npm start
```

### HTTPS Not Working

1. Check if certificate files exist: `ls -la certs/`
2. Check server logs for certificate loading errors
3. Verify ports are not already in use: `lsof -i :80 -i :443`
4. Check firewall rules allow traffic on ports 80 and 443

## Production Deployment

For production deployment on AWS:

1. Deploy application to Elastic Beanstalk
2. Configure Classic Load Balancer with SSL certificate
3. Set environment variables via Elastic Beanstalk console
4. Ensure security groups allow traffic on ports 80 and 443
5. The application will automatically generate self-signed certs on first run

## Certificate Renewal

The self-signed certificate is valid for 365 days. To renew:

```bash
rm -rf certs/
./generate-cert.sh
# Or restart the server to auto-generate
```

## Contact

For questions about HTTPS configuration:
- Technical Support: support@stopassistant.com
- Security Issues: security@stopassistant.com
