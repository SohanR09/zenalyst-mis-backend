# Deploying the backend on AWS EC2 with Docker

The image contains only the Node API. The database stays on **Neon**, and the confidential data pack is **mounted**, never baked into the image.

```
Browser / dashboard ──HTTP(S)──► EC2 :4000 (or Nginx :443) ──► container "api" ──TLS──► Neon Postgres
                                                     │
                                       ./data (read-only), ./output
```

## 1. Prepare the instance (once)

Any instance with 1 GB RAM or more works (t3.micro is enough; the engine needs well under 200 MB).

**Amazon Linux 2023**
```bash
sudo dnf update -y
sudo dnf install -y docker git
sudo systemctl enable --now docker
sudo usermod -aG docker ec2-user
# Compose plugin
sudo mkdir -p /usr/local/lib/docker/cli-plugins
sudo curl -SL https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m) -o /usr/local/lib/docker/cli-plugins/docker-compose
sudo chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
exit   # log out and back in so the docker group applies
```

**Ubuntu 22.04 / 24.04**
```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu
exit   # log out and back in
```

Check: `docker compose version`.

**Security group:** allow inbound TCP **4000** (or 80/443 if you use Nginx, section 6) from your IP or from anywhere, plus **22** for SSH.

## 2. Copy the project and the data

```bash
# from your laptop (or git clone your repo on the server)
scp -i key.pem zenalyst-mis-backend.zip ec2-user@<EC2-IP>:~
ssh -i key.pem ec2-user@<EC2-IP>
unzip zenalyst-mis-backend.zip && cd zenalyst-mis-backend
```

If you cloned from git, the CSVs are not in the repo (git-ignored). Copy them in:
```bash
scp -i key.pem data/*.csv data/opening_balances.json ec2-user@<EC2-IP>:~/zenalyst-mis-backend/data/
```

The container runs as user id 1000, so it must be able to write `output/`:
```bash
mkdir -p output && sudo chown -R 1000:1000 output
```

## 3. Configure

```bash
cp .env.example .env
nano .env
```
| Variable | Set to |
| --- | --- |
| `DATABASE_URL` | Your Neon connection string (keep `?sslmode=require`) |
| `CORS_ORIGIN` | The dashboard's address, e.g. `http://<EC2-IP>:5173` or `https://mis.example.com` (`*` while testing) |
| `AUTO_SEED` | `true` to load `data/` automatically when the database has no run yet |
| `API_PORT` | Host port, default 4000 |

## 4. Start

```bash
docker compose up -d --build
docker compose ps            # STATUS should become "healthy" within ~30 s
docker compose logs -f api   # Ctrl+C to stop following
```

At start-up the container applies the schema (safe every time). With `AUTO_SEED=true` and an empty database it also seeds. Otherwise, seed once by hand:
```bash
docker compose exec api npm run seed
```

## 5. Check it works

```bash
curl http://localhost:4000/api/health
curl http://localhost:4000/api/mis/2026-07
```
From your laptop: `http://<EC2-IP>:4000/api/health`. In Postman, set the collection variable `baseUrl` to `http://<EC2-IP>:4000/api` and run the collection.

## 6. Optional: HTTPS with Nginx (needed if the dashboard is served over HTTPS)

A dashboard on `https://` (Vercel, Netlify…) cannot call an `http://` API: the browser blocks it as mixed content. Put Nginx with a free certificate in front. This needs a domain pointing at the instance.
```bash
sudo dnf install -y nginx certbot python3-certbot-nginx      # Ubuntu: sudo apt install -y nginx certbot python3-certbot-nginx
sudo tee /etc/nginx/conf.d/mis-api.conf >/dev/null <<'NGINX'
server {
  listen 80;
  server_name api.example.com;
  location / {
    proxy_pass http://127.0.0.1:4000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 120s;   # POST /api/runs can take ~10-20 s against Neon
  }
}
NGINX
sudo systemctl enable --now nginx
sudo certbot --nginx -d api.example.com
```
Then set `API_PORT=127.0.0.1:4000` in `.env` so port 4000 is reachable only through Nginx, and run `docker compose up -d`.

## 7. Point the dashboard at it

In `zenalyst-mis-frontend`, build with the API address:
```bash
VITE_API_URL=http://<EC2-IP>:4000/api npm run build      # or https://api.example.com/api
```
Then set `CORS_ORIGIN` in the backend `.env` to where the dashboard is served, and run `docker compose up -d`.

## Everyday commands

| Task | Command |
| --- | --- |
| Logs | `docker compose logs -f api` |
| Restart | `docker compose restart api` |
| Re-import + reconcile | `docker compose exec api npm run seed` (or **Run now** in the dashboard) |
| The scored command | `docker compose exec api node bin/run.js --input data --output output` (files appear in `./output`) |
| New data | Replace the CSVs in `./data`, then re-import |
| Deploy a code change | `git pull` (or copy the files), then `docker compose up -d --build` |
| Reset the database | `docker compose exec api npm run db:reset`, then seed |
| Stop | `docker compose down` |
| Test without Neon | `DATABASE_URL=postgres://postgres:postgres@db:5432/zenalyst` in `.env`, then `docker compose --profile local-db up -d --build` |

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `unhealthy`, and the logs say `Migration failed` | The database can't be reached. Check `DATABASE_URL`, and that the instance has outbound internet (Neon is on port 5432). |
| `self-signed certificate` / SSL errors | Keep `sslmode=require` in the Neon URL. Only for a self-hosted Postgres with its own certificate, set `PGSSL_REJECT_UNAUTHORIZED=false`. |
| `EACCES` writing `output/` | `sudo chown -R 1000:1000 output` |
| Browser shows a CORS error | Set `CORS_ORIGIN` to the dashboard's exact origin (scheme + host + port) and restart. |
| Dashboard on HTTPS can't reach the API | Mixed content: use section 6. |
| Build killed on a 512 MB instance | Add swap: `sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile` |
