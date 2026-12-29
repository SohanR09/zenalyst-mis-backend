#!/usr/bin/env bash
# Build and run the backend on EC2 behind HTTPS. Run it from the repo after every git pull.
#
#   bash deploy/deploy.sh                    pull, build, start, wait for HTTPS
#   bash deploy/deploy.sh --refresh-domain   after attaching or changing the Elastic IP: re-read the
#                                         public IP, update API_DOMAIN in .env, get a new certificate
#   bash deploy/deploy.sh --no-pull          deploy the code as it is (skip git pull)
#   bash deploy/deploy.sh --dashboard ../zenalyst-mis-frontend
#                                         also build the React dashboard (inside a Node container,
#                                         so Node is not needed on the server) and serve it at /
#
# Public ports used: 80 and 443 (Caddy) only. The API container publishes no port.
# With no domain of your own, the domain is <ip-with-dashes>.sslip.io, which always resolves to that IP.
set -euo pipefail

cd "$(dirname "$0")/.."
REFRESH=false
PULL=true
FRONTEND=""
while [ $# -gt 0 ]; do
  case "$1" in
    --refresh-domain) REFRESH=true ;;
    --no-pull) PULL=false ;;
    --dashboard) FRONTEND="${2:-}"; shift ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
  shift
done
DRY_RUN=${DRY_RUN:-false}   # DRY_RUN=true: only prepare .env and folders (used for testing)

say() { printf '\n==> %s\n' "$*"; }
env_get() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- || true; }
env_set() {
  if grep -qE "^$1=" .env; then
    local tmp; tmp=$(mktemp)
    awk -v k="$1" -v v="$2" 'BEGIN{FS=OFS="="} $1==k {print k"="v; next} {print}' .env > "$tmp" && cat "$tmp" > .env && rm -f "$tmp"
  else
    printf '%s=%s\n' "$1" "$2" >> .env
  fi
}

public_ip() {
  if [ -n "${PUBLIC_IP:-}" ]; then echo "$PUBLIC_IP"; return; fi
  # EC2 instance metadata (IMDSv2); this is the Elastic IP once one is attached.
  local token ip
  token=$(curl -s -m 2 -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 60" || true)
  ip=$(curl -s -m 2 -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4 || true)
  if ! [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then ip=$(curl -s -m 5 https://checkip.amazonaws.com | tr -d '[:space:]' || true); fi
  echo "$ip"
}

# ---------- 1. code ----------
if $PULL && [ -d .git ]; then
  say "Pulling the latest code"
  git pull --ff-only
fi

# ---------- 2. .env ----------
if [ ! -f .env ]; then
  say "Creating .env from .env.example"
  cp .env.example .env
  env_set RUN_API_KEY "$(openssl rand -hex 24)"
  env_set AUTO_SEED true
  # Database password for the Postgres container (used when its volume is first created).
  PGPASS=$(openssl rand -hex 16)
  env_set POSTGRES_PASSWORD "$PGPASS"
  env_set DATABASE_URL "postgresql://postgres:$PGPASS@localhost:5432/zenalyst"
  CREATED=true
else
  CREATED=false
fi

# The database is the "db" container (docker-compose.yml); the api container connects to it as db:5432.
# DATABASE_URL in .env is only used by scripts run on the host against 127.0.0.1:5432.
EMAIL=$(env_get ACME_EMAIL)
if [ -z "$EMAIL" ] || [ "$EMAIL" = "you@example.com" ]; then
  if [ -t 0 ]; then
    read -r -p "Email for Let's Encrypt certificate notices: " EMAIL
    env_set ACME_EMAIL "$EMAIL"
  else
    echo "Set ACME_EMAIL in .env, then run this again."; exit 1
  fi
fi

DOMAIN=$(env_get API_DOMAIN)
if $REFRESH || [ -z "$DOMAIN" ] || [ "$DOMAIN" = "api.example.com" ]; then
  IP=$(public_ip)
  [ -n "$IP" ] || { echo "Could not detect the public IP. Set API_DOMAIN in .env by hand."; exit 1; }
  if $REFRESH && [ -n "$DOMAIN" ] && [[ "$DOMAIN" != *.sslip.io ]] && [ "$DOMAIN" != "api.example.com" ]; then
    echo "API_DOMAIN is your own domain ($DOMAIN): update its DNS A record to $IP; .env is unchanged."
  else
    DOMAIN="${IP//./-}.sslip.io"
    env_set API_DOMAIN "$DOMAIN"
    say "Public IP $IP -> domain $DOMAIN"
  fi
fi
# CORS: keep whatever you set (e.g. the Amplify dashboard URL). Only fill it in when it is empty or a placeholder.
CORS=$(env_get CORS_ORIGIN)
if [ -z "$CORS" ] || [ "$CORS" = "*" ] || [[ "$CORS" == *example.com* ]]; then
  env_set CORS_ORIGIN "https://$DOMAIN"
  CORS="https://$DOMAIN"
fi
echo "CORS_ORIGIN=$CORS  (put your Amplify URL here, comma-separated with others)"

# ---------- 3. folders ----------
mkdir -p data output dashboard
if [ "$(stat -c %u output)" != "1000" ]; then sudo chown -R 1000:1000 output 2>/dev/null || chown -R 1000:1000 output 2>/dev/null || true; fi
if ! ls data/*.csv >/dev/null 2>&1; then
  echo "! data/ has no CSV files: the API will start empty. Copy the data pack, e.g. from your laptop:"
  echo "  scp -i key.pem data/*.csv data/opening_balances.json ubuntu@<ELASTIC-IP>:$(pwd)/data/"
fi

[ -f dashboard/index.html ] || cp deploy/placeholder.html dashboard/index.html

if [ "$DRY_RUN" = "true" ]; then
  echo "DRY_RUN: .env prepared (API_DOMAIN=$DOMAIN). Stopping before Docker."; exit 0
fi

# ---------- 4. ports 80 / 443 ----------
BUSY=$(sudo ss -ltnpH '( sport = :80 or sport = :443 )' 2>/dev/null | grep -v -E 'docker-proxy|caddy' || true)
if [ -n "$BUSY" ]; then
  echo "! Another program holds port 80 or 443:"; echo "$BUSY"
  echo "  Stop it (for example: sudo systemctl disable --now nginx apache2) and run this again."; exit 1
fi

# ---------- 5. DNS check ----------
IP_NOW=$(public_ip)
RESOLVED=$(dig +short "$DOMAIN" A 2>/dev/null | tail -1 || true)
if [ -n "$IP_NOW" ] && [ -n "$RESOLVED" ] && [ "$RESOLVED" != "$IP_NOW" ]; then
  echo "! $DOMAIN resolves to $RESOLVED but this server is $IP_NOW."
  echo "  Own domain: update the A record. sslip.io: run bash deploy/deploy.sh --refresh-domain"; exit 1
fi

# ---------- 6. dashboard (optional) ----------
if [ -n "$FRONTEND" ]; then
  [ -f "$FRONTEND/package.json" ] || { echo "No package.json in $FRONTEND"; exit 1; }
  FRONTEND=$(cd "$FRONTEND" && pwd)
  if [ -d "$FRONTEND/.git" ] && $PULL; then say "Pulling the dashboard code"; git -C "$FRONTEND" pull --ff-only; fi
  say "Building the dashboard in a Node container"
  # Same domain as the API, so VITE_API_URL stays unset and the dashboard calls /api.
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$FRONTEND":/app -w /app node:20-alpine \
    sh -c "npm ci --no-audit --no-fund && npm run build"
  find dashboard -mindepth 1 ! -name .gitkeep -exec rm -rf {} +
  cp -r "$FRONTEND/dist/." dashboard/
  echo "Dashboard copied into ./dashboard"
fi

# ---------- 7. build and run ----------
say "Building the image and starting the API + Caddy"
docker compose up -d --build --remove-orphans
if $REFRESH; then docker compose restart caddy >/dev/null; fi

say "Waiting for the API to become healthy"
for i in $(seq 1 40); do
  STATE=$(docker inspect -f '{{.State.Health.Status}}' zenalyst-mis-api 2>/dev/null || echo starting)
  [ "$STATE" = "healthy" ] && break
  sleep 3
done
echo "API: $STATE"
if [ "$STATE" != "healthy" ]; then echo "Check: docker compose logs api"; fi

say "Waiting for the HTTPS certificate for $DOMAIN (first time can take ~30 s)"
OK=false
for i in $(seq 1 30); do
  if curl -fsS -m 5 "https://$DOMAIN/api/health" >/dev/null 2>&1; then OK=true; break; fi
  sleep 4
done

echo
if $OK; then
  echo "HTTPS is live:"
  echo "  API        https://$DOMAIN/api/health"
  echo "  Dashboard  https://$DOMAIN/   (served from ./dashboard)"
  echo "  Postman    baseUrl = https://$DOMAIN/api ; runApiKey = RUN_API_KEY from .env"
  curl -sS "https://$DOMAIN/api/health"; echo
else
  echo "HTTPS is not answering yet. Look at: docker compose logs caddy"
  echo "Usual causes: port 80 closed in the security group, or the domain not pointing at this IP."
fi
