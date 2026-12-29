# Deploying on AWS EC2 (Ubuntu) with Git, Docker and HTTPS

```
git push (laptop) ──► git pull (EC2) ──► docker compose build ──► containers:
   caddy  :80  ──► redirect to HTTPS
   caddy  :443 ──► /api/*  ──► api (internal :4000, no host port) ──► db (PostgreSQL, volume zenalyst-mis-pgdata)
                   /       ──► ./dashboard (React build)
```

**Ports:** only **80** and **443** are used on the server, and only by Caddy. The API container publishes no port, so it can't clash with anything and needs no extra security-group rule. The security group you have (22, 80, 443) is enough.

**SSL:** Caddy requests the Let's Encrypt certificate on first start, installs it, and renews it automatically. You never run certbot. Without a domain of your own, `deploy.sh` uses `<elastic-ip-with-dashes>.sslip.io`, a free name that always resolves to that IP.

---

## 1. Elastic IP (AWS console, once)
EC2 → **Elastic IPs** → *Allocate* → *Actions → Associate* → your instance. Use this IP for SSH from now on.

## 2. Prepare Ubuntu (once)
```bash
ssh -i key.pem ubuntu@<ELASTIC-IP>
git clone https://github.com/<you>/zenalyst-mis-backend.git
git clone https://github.com/<you>/zenalyst-mis-frontend.git      # optional: the dashboard
cd zenalyst-mis-backend
bash deploy/setup-ubuntu.sh        # Docker + Compose, swap on small instances, frees ports 80/443
exit                               # log out and back in so 'docker' works without sudo
```
For a private repo, use a GitHub personal access token as the password, or add an SSH deploy key.

## 3. Copy the data pack (once; it is git-ignored)
From your laptop:
```bash
scp -i key.pem data/*.csv data/opening_balances.json ubuntu@<ELASTIC-IP>:~/zenalyst-mis-backend/data/
```

## 4. Deploy
```bash
ssh -i key.pem ubuntu@<ELASTIC-IP>
cd ~/zenalyst-mis-backend
bash deploy/deploy.sh --dashboard ../zenalyst-mis-frontend     # or just bash deploy/deploy.sh for the API only
```
The first run asks for an **email** for certificate notices. It also:
- creates `.env` with a random `RUN_API_KEY`, a random `POSTGRES_PASSWORD` and `AUTO_SEED=true`,
- reads the Elastic IP and sets `API_DOMAIN=<ip-with-dashes>.sslip.io` and `CORS_ORIGIN`,
- checks that ports 80/443 are free and that the domain points at this server,
- builds the image, starts PostgreSQL (Docker volume), the API and Caddy, seeds the database on first start,
- waits for the API to be healthy and for HTTPS to answer, then prints the URLs.

```
HTTPS is live:
  API        https://13-201-45-7.sslip.io/api/health
  Dashboard  https://13-201-45-7.sslip.io/
```

## 5. Every update after that
Laptop: `git push`. Server:
```bash
cd ~/zenalyst-mis-backend && bash deploy/deploy.sh --dashboard ../zenalyst-mis-frontend
```

## 6. Elastic IP changed (or attached later)
```bash
bash deploy/deploy.sh --refresh-domain
```
This reads the new public IP, updates `API_DOMAIN`/`CORS_ORIGIN` in `.env`, and Caddy gets a certificate for the new name. With your own domain, update its DNS A record to the new IP instead; the script reminds you.

## Using your own domain instead of sslip.io
Add a DNS A record `mis.yourdomain.com → <ELASTIC-IP>`, set `API_DOMAIN=mis.yourdomain.com` in `.env`, and run `bash deploy/deploy.sh`.

---

## Everyday commands (in `~/zenalyst-mis-backend`)
| Task | Command |
| --- | --- |
| Status | `docker compose ps` |
| Logs | `docker compose logs -f api` · `docker compose logs -f caddy` |
| API from inside the server | `docker compose exec api wget -qO- http://127.0.0.1:4000/api/health` |
| Re-import + reconcile | `docker compose exec api npm run seed` |
| The scored command | `docker compose exec api node bin/run.js --input data --output output` |
| Show the API key | `grep RUN_API_KEY .env` |
| Restart | `docker compose restart` |
| Stop | `docker compose down` (never add `-v`: that deletes the database volume and the certificates) |

## Troubleshooting
| Symptom | Fix |
| --- | --- |
| "Another program holds port 80 or 443" | `sudo systemctl disable --now nginx apache2`, then deploy again |
| "HTTPS is not answering yet" | `docker compose logs caddy`. Check that port 80 is open in the security group and that the domain resolves to the Elastic IP (`dig +short <domain>`). |
| "resolves to X but this server is Y" | sslip.io: `bash deploy/deploy.sh --refresh-domain`. Own domain: fix the A record. |
| `api` is unhealthy | `docker compose logs db api`; the API waits for the `db` container to be healthy. |
| Dashboard data calls fail | `CORS_ORIGIN` must be `https://<API_DOMAIN>`; deploy fixes it automatically. |
| 401 on **Run now** / Postman POST | Use the key from `grep RUN_API_KEY .env`. |
| `too many certificates` | Let's Encrypt limit: wait, and don't delete the `caddy_data` volume. |
| `Permission denied` running a script | Run it with `bash` as shown (Windows commits drop the executable bit). |
| `/bin/sh^M` or `bad interpreter` | The scripts got Windows line endings. `.gitattributes` prevents it; fix once with `sed -i 's/\r$//' deploy/*.sh docker-entrypoint.sh`. |
