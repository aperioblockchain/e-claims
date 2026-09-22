# Renew SSL on e-claims frontend (`.154`)

**Host:** `ubuntu@10.10.101.154` (`eclaim-blockchain-frontend`)  
**Domains:** `eclaim.apeiro-digital.com`, `eclaim-api.apeiro-digital.com` (both terminate TLS here)  
**Nginx cert paths:** `/etc/nginx/sites-available/{fullchain,privkey,chain}.pem`

## Symptom

Browser console: `net::ERR_CERT_DATE_INVALID` when calling `https://eclaim-api.apeiro-digital.com/...`. Local works; production UI loads but API/IDA Agents fail.

## What we did (21 Sep 2026)

1. Confirmed live cert expired (`notAfter=Sep 4 2026`).
2. Used new Let’s Encrypt wildcard from local folder `~/Downloads/Apnew-cert/` (`*.apeiro-digital.com`, valid **Aug 20 → Nov 18 2026**).
3. Copied PEM files to server `/tmp/apnew-cert/`.
4. Backed up old nginx certs to `/etc/nginx/sites-available/ssl-backup-YYYYMMDDHHMMSS/`.
5. Installed new `fullchain.pem`, `privkey.pem`, `chain.pem`, `cert.pem` into `/etc/nginx/sites-available/`.
6. Also refreshed `~/ssl-new/` on the server.
7. `sudo nginx -t && sudo systemctl reload nginx`.
8. Verified HTTPS serves new dates; `https://eclaim.apeiro-digital.com/` and API config return **200**.

## Commands (repeat next time)

From your Mac (with `eclaim.key`):

```bash
# 1) Upload new PEMs (from Apnew-cert or similar)
scp -i ~/Downloads/eclaim.key \
  ~/Downloads/Apnew-cert/{fullchain,privkey,chain,cert}.pem \
  ubuntu@10.10.101.154:/tmp/apnew-cert/
```

On the frontend server:

```bash
ssh -i ~/Downloads/eclaim.key ubuntu@10.10.101.154

STAMP=$(date +%Y%m%d%H%M%S)
sudo mkdir -p /etc/nginx/sites-available/ssl-backup-$STAMP
sudo cp -a /etc/nginx/sites-available/{fullchain,privkey,chain,cert}.pem \
  /etc/nginx/sites-available/ssl-backup-$STAMP/ 2>/dev/null || true

sudo cp /tmp/apnew-cert/fullchain.pem /etc/nginx/sites-available/fullchain.pem
sudo cp /tmp/apnew-cert/privkey.pem   /etc/nginx/sites-available/privkey.pem
sudo cp /tmp/apnew-cert/chain.pem     /etc/nginx/sites-available/chain.pem
sudo cp /tmp/apnew-cert/cert.pem      /etc/nginx/sites-available/cert.pem
sudo chmod 644 /etc/nginx/sites-available/{fullchain,chain,cert}.pem
sudo chmod 600 /etc/nginx/sites-available/privkey.pem
sudo chown root:root /etc/nginx/sites-available/{fullchain,privkey,chain,cert}.pem

sudo openssl x509 -in /etc/nginx/sites-available/fullchain.pem -noout -dates -subject
sudo nginx -t && sudo systemctl reload nginx

# Verify what 443 serves
echo | openssl s_client -connect 127.0.0.1:443 -servername eclaim-api.apeiro-digital.com 2>/dev/null \
  | openssl x509 -noout -dates -subject
```

## Notes

- TLS for **both** FE and API is on `.154`; API is proxied to `10.10.101.155:8001`.
- Public **port 80 is blocked**, so Certbot HTTP-01 auto-renew fails; renew via Cloudflare DNS or drop new PEMs in as above.
- After renew: hard-refresh the browser (or clear HSTS/cert cache if needed).
