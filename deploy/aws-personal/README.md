# Personal always-on AWS bundle

Phase-1 files for a single-operator ChartNagari host. Full procedure:
[docs/aws-personal-always-on.md](../../docs/aws-personal-always-on.md).

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | Server + Caddy stack built on the host (image UI; no host `web/dist` mount) |
| `docker-compose.ghcr.yml` | Same server, run from the published `ghcr.io/ju571nk/chartnagari` image (no build on the host); Caddy behind `--profile caddy` |
| `systemd/chartnagari-update.{service,timer}` | Every 5 minutes, pull the image and restart the server only if it changed |
| `Caddyfile.example` | Copy to `Caddyfile` and set your hostname |
| `settings.remote.snippet.yaml` | Keys to merge into `config/settings.yaml` |
| `cost-note.template.md` | Fill after month one to record personal AWS cost |

Backup/restore and update scripts: [`scripts/aws-personal/`](../../scripts/aws-personal/).
