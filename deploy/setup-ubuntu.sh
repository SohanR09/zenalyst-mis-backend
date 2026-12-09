#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu EC2 instance (22.04 / 24.04):
# Docker Engine + Compose plugin, Git, swap on small instances.
#   bash deploy/setup-ubuntu.sh        then log out and back in once
set -euo pipefail

echo "==> Updating packages"
sudo apt-get update -y
sudo apt-get install -y ca-certificates curl git openssl dnsutils

if ! command -v docker >/dev/null 2>&1; then
  echo "==> Installing Docker Engine and the Compose plugin"
  curl -fsSL https://get.docker.com | sudo sh
fi
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"

# Building the image needs some memory; add 1 GB of swap on instances with under 2 GB RAM.
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 2000 ] && ! swapon --show | grep -q /swapfile; then
  echo "==> ${MEM_MB} MB RAM: adding 1 GB swap"
  sudo fallocate -l 1G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

# Ports 80 and 443 must be free for Caddy; a web server preinstalled on the image would block them.
for svc in apache2 nginx; do
  if systemctl is-active --quiet "$svc" 2>/dev/null; then
    echo "==> Stopping and disabling $svc (it holds port 80/443)"
    sudo systemctl disable --now "$svc"
  fi
done

echo
docker --version
sudo docker compose version
echo
echo "Done. Log out and back in (so 'docker' works without sudo), then run: bash deploy/deploy.sh"
