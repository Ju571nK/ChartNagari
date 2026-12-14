# Personal always-on ChartNagari on AWS (phase 1)

Run **one** ChartNagari box that stays up when your PC is off. This is a
personal always-on host for you — not a shared multi-user service and not a
shared database.

Related reading: [Getting started](getting-started.md),
[Local and remote connections](remote-connections.md),
[Architecture](architecture.md).

## What you get

- Collectors, scoring, and Telegram/Discord alerts keep running 24/7.
- You open the same web UI from a phone or another laptop over HTTPS.
- SQLite and YAML stay on one persistent disk (one person, one instance).

## What you deliberately skip

- Shared multi-user control planes (provisioning portals, Cognito, RDS, shared ECS)
- Local Ollama on the small always-on box (use a cloud LLM only if needed)
- Enabling execution adapters on the public host in phase 1

## Architecture

```mermaid
flowchart LR
  User["Browser anywhere"] --> HTTPS["Caddy HTTPS 443"]
  HTTPS --> App["ChartNagari 127.0.0.1:8080"]
  App --> Disk["Persistent disk data config"]
  App --> Ext["Yahoo Binance Telegram Discord"]
  Backup["Snapshot or S3 backup"] --> Disk
```

Default host: **AWS Lightsail** or a small **EC2** instance with Docker Compose.
Always-on SQLite needs a stable local disk; serverless idle savings do not apply.

Bundle files live under [`deploy/aws-personal/`](../deploy/aws-personal/) and
[`scripts/aws-personal/`](../scripts/aws-personal/).

## 1. Create the instance

Suggested starting size (adjust after you measure):

| Item | Starting choice |
| --- | --- |
| Compute | Lightsail 1 GB / 1 vCPU, or `t3.micro` / `t4g.micro` |
| OS | Ubuntu 24.04 LTS |
| Disk | 20–40 GB SSD (SQLite + candle history grows) |
| Network | Static/public IP; open **22** (your IP only), **80**, **443** |
| Region | Closest to you (or to market-data latency you care about) |

Install Docker Engine and the Compose plugin on the instance. Clone this
repository (or copy a release checkout) to a durable path such as
`/opt/chartnagari`.

```sh
sudo mkdir -p /opt/chartnagari
sudo chown "$USER":"$USER" /opt/chartnagari
# clone or rsync the project into /opt/chartnagari
cd /opt/chartnagari
```

## 2. Configure ChartNagari for remote HTTPS

Copy settings only on a **new** install. Existing installs must not overwrite
`config/settings.yaml` with the example file.

```sh
cp config/settings.example.yaml config/settings.yaml
chmod 600 config/settings.yaml
```

Apply the remote checklist in
[`deploy/aws-personal/settings.remote.snippet.yaml`](../deploy/aws-personal/settings.remote.snippet.yaml):

| Field | Value |
| --- | --- |
| `server.env` | `production` |
| `server.host` | `"0.0.0.0"` (container listens; host still binds loopback via Compose) |
| `server.port` | `"8080"` |
| `server.api_token` | ≥32 random characters (`openssl rand -hex 32`) |
| `server.remote_access` | `"true"` |
| `server.allowed_origins` | Exact HTTPS origin, e.g. `https://charts.example.com` |
| `database.path` | `./data/chart_analyzer.db` |

General settings need a **process restart** after save. Do not publish port 8080
on `0.0.0.0` at the host firewall. Leave execution plugins disabled unless you
intentionally accept that risk later.

Generate a token:

```sh
openssl rand -hex 32
```

## 3. Proxy-friendly Compose + HTTPS

Use the standalone AWS stack in
[`deploy/aws-personal/docker-compose.yml`](../deploy/aws-personal/docker-compose.yml).
It is not a Compose override: the local-dev root compose mounts host `web/dist`,
and overrides cannot remove that volume cleanly. The AWS file omits that mount
and serves the UI baked into the image.

```sh
cp deploy/aws-personal/Caddyfile.example deploy/aws-personal/Caddyfile
# Edit Caddyfile: replace charts.example.com with your DNS name
```

The stack:

- Publishes the app on `127.0.0.1:8080` for host-side checks; Caddy reaches
  `server:8080` on the Compose network
- Mounts only `data/` and `config/` from the repo root
- Runs Caddy for automatic HTTPS on ports 80/443

Point your DNS A/AAAA record at the instance IP, then:

```sh
cd /opt/chartnagari
docker compose -f deploy/aws-personal/docker-compose.yml up -d --build
docker compose -f deploy/aws-personal/docker-compose.yml ps
curl -fsS http://127.0.0.1:8080/health
curl -fsSI "https://charts.example.com/health"
```

Wire Lightsail/EC2 health checks to `/health` on the HTTPS URL or on localhost
8080 from the instance.

### Token and origin checklist

Before you treat the host as safe:

- [ ] `remote_access` is `"true"`
- [ ] `api_token` length ≥ 32 and not committed to git
- [ ] `allowed_origins` is the exact browser origin (scheme + host + port if non-default); no path, `*`, or credentials
- [ ] Host firewall / security group does **not** expose 8080 publicly
- [ ] HTTPS uses a browser-trusted certificate (Caddy/Let’s Encrypt or equivalent)
- [ ] Unauthenticated `GET /api/...` returns 401 while remote mode is on
- [ ] UI: Server connections → verify with the administrator token
- [ ] Settings → Advanced changes still require **Authorize changes** + restart when needed

See [remote-connections.md](remote-connections.md) for client/WebSocket ticket
behavior.

## 4. Run the published image and update automatically

On a 1 GB instance, `up -d --build` compiles Go and the web bundle on the box
itself, which can run it out of memory. Instead, GitHub Actions builds the image
on every push to `main` and publishes it to GitHub Container Registry as
`ghcr.io/ju571nk/chartnagari` (for `linux/amd64` and `linux/arm64`). The host
only pulls it.

| Tag | Meaning |
| --- | --- |
| `main` | Newest build of `main` (what the host follows by default) |
| `latest` | Same as `main` |
| `sha-<short>` | One exact commit, for pinning or rolling back |
| `v<version>` | A release tag, e.g. `v2.17.1.0` |

What stays on the host: `config/` (including `config/settings.yaml` with the
token and API keys) and `data/` (SQLite and collected candles). Both are mounted
into the container exactly as with `docker-compose.yml`, so switching files keeps
all data. The image never contains `config/settings.yaml`: it is gitignored and
listed in `.dockerignore`, and the image is built in GitHub from a clean
checkout.

How the host updates: a systemd timer runs
[`scripts/aws-personal/update.sh`](../scripts/aws-personal/update.sh) every
5 minutes. It pulls the tag, and only if the image changed it recreates the
`server` container, waits for `/health`, and removes the superseded image. No
inbound port, SSH key or GitHub secret is involved; the host only makes
outbound HTTPS requests to `ghcr.io`.

Why a timer and not Watchtower: Watchtower runs as another container with the
Docker socket mounted, which is root access to the host, and it would watch
every container unless you scope it. The timer uses the host's own
`docker compose` with the same file you run by hand, and its result shows in
`systemctl status` and `journalctl`.

### One-time switch on the host

Run from the repository root (for example `/opt/chartnagari` or
`~/ChartNagari`). Pull once so the host has the new compose file and script:

```sh
git pull
docker compose -f deploy/aws-personal/docker-compose.ghcr.yml pull server
docker compose -f deploy/aws-personal/docker-compose.ghcr.yml up -d server
docker compose -f deploy/aws-personal/docker-compose.ghcr.yml ps
curl -fsS http://127.0.0.1:8080/health
```

The new file lives in the same directory as `docker-compose.yml`, so the
Compose project (`aws-personal`), the container name, the network
(`aws-personal_default`) and its gateway address stay the same. A
`tailscale_proxy_addrs` value set for Tailscale sign-in keeps working. If you
also run Caddy, add `--profile caddy` to the `up` command.

Install the update timer (it runs as your user, with access to Docker):

```sh
sed -e "s|/opt/chartnagari|$PWD|g" -e "s|^User=.*|User=$USER|" \
  deploy/aws-personal/systemd/chartnagari-update.service \
  | sudo tee /etc/systemd/system/chartnagari-update.service >/dev/null
sudo cp deploy/aws-personal/systemd/chartnagari-update.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now chartnagari-update.timer
systemctl list-timers chartnagari-update.timer
journalctl -u chartnagari-update.service -n 20
```

After this, merging to `main` is the whole deploy: the image is published a few
minutes later and the host picks it up on its next check.

### Pin or roll back

Create `deploy/aws-personal/.env` (gitignored) with one line, then run the
update script or wait for the timer:

```sh
echo 'CHARTNAGARI_IMAGE_TAG=sha-1a2b3c4' > deploy/aws-personal/.env
./scripts/aws-personal/update.sh
```

Delete the file (or set `main`) to follow `main` again. To stop automatic
updates, run `sudo systemctl disable --now chartnagari-update.timer`.

### Image visibility

The image is public when the GitHub package `chartnagari` is public, and the
host then pulls without logging in. If you keep the package private, log the
host in once with a personal access token that has only `read:packages`:

```sh
echo "$GHCR_READ_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin
```

### Forks

The publish job runs only in `Ju571nK/ChartNagari`. A fork that enables Actions
gets a build check on pull requests and nothing else; to publish your own image,
change the `if:` line and `IMAGE` in `.github/workflows/container-image.yml` to
your repository, and set `CHARTNAGARI_IMAGE` in `deploy/aws-personal/.env`.

## 5. First use on the always-on box

1. Open `https://your-domain`, expand **Server connections**, verify with the token.
2. Add symbols; connect Telegram/Discord only if you want alerts.
3. Confirm alerts still arrive after you close the laptop.
4. Keep Ollama off this small instance.

## 6. Backup and restore

Minimum policy: **at least weekly** backups of `data/` and `config/`.

### Option A — instance / disk snapshot

- Lightsail: create an instance or disk snapshot on a schedule.
- EC2: enable EBS snapshot schedule for the data volume (or whole instance AMI).

Snapshots are the simplest full-box recovery. Test restore once before you rely
on them.

### Option B — file backup to S3

Scripts:

- [`scripts/aws-personal/backup.sh`](../scripts/aws-personal/backup.sh)
- [`scripts/aws-personal/restore.sh`](../scripts/aws-personal/restore.sh)

Example cron (weekly, Sunday 03:15 UTC):

```sh
chmod +x scripts/aws-personal/backup.sh scripts/aws-personal/restore.sh
export CHARTNAGARI_ROOT=/opt/chartnagari
export BACKUP_S3_URI=s3://your-bucket/chartnagari/personal
# Optional: stop the container briefly for a colder SQLite copy
# export BACKUP_STOP_CONTAINER=1
crontab -e
# 15 3 * * 0 CHARTNAGARI_ROOT=/opt/chartnagari BACKUP_S3_URI=s3://... /opt/chartnagari/scripts/aws-personal/backup.sh >>/var/log/chartnagari-backup.log 2>&1
```

Restore sketch:

```sh
export CHARTNAGARI_ROOT=/opt/chartnagari
export BACKUP_S3_URI=s3://your-bucket/chartnagari/personal
# pick an object key from aws s3 ls "$BACKUP_S3_URI/"
./scripts/aws-personal/restore.sh s3://your-bucket/chartnagari/personal/chartnagari-YYYYMMDDTHHMMSSZ.tar.gz
docker compose -f deploy/aws-personal/docker-compose.yml up -d
```

Stop the app before restore so SQLite is not overwritten under a live writer.

## 7. Cost note (fill after the first month)

Use [`deploy/aws-personal/cost-note.template.md`](../deploy/aws-personal/cost-note.template.md).
Hypothesis to validate:

> Monthly AWS cost + ops effort &lt; cost of leaving a PC on, or of missed alerts.

Record actual Lightsail/EC2, disk, snapshots, transfer, and domain line items so
you can judge whether the personal box is worth keeping.

## 8. Operations cheat sheet

Use `-f deploy/aws-personal/docker-compose.yml` from the repo root, or
`-f deploy/aws-personal/docker-compose.ghcr.yml` if you switched to the
published image (or set `COMPOSE_FILE` the same way the backup scripts do).

| Task | Command / action |
| --- | --- |
| Logs | `docker compose -f deploy/aws-personal/docker-compose.yml logs -f server` |
| Restart after YAML change | `docker compose -f deploy/aws-personal/docker-compose.yml restart server` |
| Update app (published image) | Automatic via `chartnagari-update.timer`; by hand: `./scripts/aws-personal/update.sh` |
| Update app (build on host) | `git pull` (or new release), then `docker compose -f deploy/aws-personal/docker-compose.yml up -d --build` |
| Update log | `journalctl -u chartnagari-update.service -n 50` |
| Health | `curl -fsS http://127.0.0.1:8080/health` |
| Rotate token | New ≥32-char token in settings → restart → reconnect clients |

## Out of scope for this runbook

- Turning this personal box into a shared multi-user service
- Changing the single-process SQLite layout for tenancy

Anyone else who wants ChartNagari can self-host with the same open-source
runbook; this guide does not define a hosted product.

## Security reminders

- The API token is an **administrator** credential, not a read-only user role.
- Never commit `config/settings.yaml`, tokens, or backup tarballs with secrets.
- Do not expose an unauthenticated server on the public internet.
