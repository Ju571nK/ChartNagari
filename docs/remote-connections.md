# Local and remote connections

Chart Nagari can use the server that serves the page, or connect from that page
to another Chart Nagari server. This is web-client support, not a native mobile
app or an internet tunnel. Local LLM means local to the **connected backend**, not
necessarily the phone or browser computer. Existing `OLLAMA_HOST` configuration
continues to select the backend's local or remote Ollama endpoint.

## Local use

Existing local startup remains unchanged. The connection disclosure above the
workspace shows the current server. Expand it to choose the web server again,
enter a token if configured, and verify the connection. A configured token is
checked even when local read APIs otherwise retain their legacy anonymous access.

To keep one personal instance running when your PC is off (AWS Lightsail/EC2,
Docker, HTTPS, backups, cost note), follow
[Personal always-on on AWS](aws-personal-always-on.md).

## Enable a remote server

On the target server, use Settings → Advanced to set:

- `API_TOKEN`: a strong, unique random token of at least 32 characters. This is
  the existing **administrator** token, not a read-only user credential.
- `REMOTE_ACCESS`: `true`. This requires authentication for all `/api/` reads as
  well as writes. Existing scripts must send bearer authentication for reads too.
- `REMOTE_ALLOWED_ORIGINS`: exact origins of permitted client apps, comma
  separated, e.g. `https://charts.example.com`. No wildcard, paths, query strings,
  fragments, or embedded credentials. HTTP origins are allowed only for loopback
  development such as `http://localhost:5173`.

Save and restart the backend. The server validates this combination before
starting collectors; saving an enabled remote configuration without a sufficiently
long token is rejected. Do not publish the plain HTTP backend port directly.
Terminate HTTPS at a reverse proxy, keep the backend behind it, forward WebSocket
upgrades and `Sec-WebSocket-Protocol`, and restrict direct backend access. No TLS
certificate, proxy, firewall rule or public listener is created automatically.
The client requires HTTPS for non-loopback servers and rejects URL credentials
and subpath deployments. A valid browser-trusted TLS certificate is required.

## Connect from a browser or phone

1. Expand **Server connections**, enter a name, server origin, and administrator
   token for that server. For example `https://home-charts.example.com`.
2. **Verify and connect** authenticates `/api/connection` and checks protocol
   compatibility and remote mode. It displays the available capability names.
3. Confirm the switch. Unsaved forms and workspace selection reset; pending
   requests and old WebSocket connections are closed. Operations already accepted
   by the previous server are not rolled back or cancelled on that server.
4. API requests, model-download streams, and authenticated file downloads now use
   the selected server. Non-API external links are not rewritten.

Only profile names/addresses are stored in browser local storage. The selected
address is stored in session storage; tokens stay only in memory, are cleared on
server changes/disconnect, and never enter URLs. Reloading returns to a connection
gate, requiring selection/authentication again, rather than falling back silently
to the web server. Failed verification leaves the current connection unchanged.

### Sign in with your Tailscale account instead of the token (opt-in)

If the server is reachable only through `tailscale serve` (for example
`https://chartnagari.<tailnet>.ts.net`), it can let allowed Tailscale accounts in
without the admin token. Off by default; the token keeps working either way.

How it is trusted:

- `tailscale serve` deletes any `Tailscale-User-Login` header a client sends and
  sets its own for requests from tailnet users. It sets none for tagged devices or
  Funnel (public) traffic, and marks Funnel requests with `Tailscale-Funnel-Request`.
- The server honours that header **only** when the TCP connection comes from an
  address in `TAILSCALE_PROXY_ADDRS` (loopback by default), i.e. from the local
  `tailscale serve` process. From any other address the header is ignored, so a
  device that talks to the backend directly cannot claim an identity.
- The login must be listed exactly in `TAILSCALE_ALLOWED_LOGINS` (case-insensitive,
  no wildcards). Other tailnet users, and people you share the machine with, still
  need the token.
- Because the network attaches the identity, any page open in a browser on a
  tailnet device could try to use it. Identity is therefore refused for
  cross-site requests (`Sec-Fetch-Site: cross-site`), and every state-changing
  request must carry an `Origin` equal to the server's own host or one of
  `REMOTE_ALLOWED_ORIGINS` (or, without `Origin`, `Sec-Fetch-Site: same-origin`).
  A client app on another site therefore still uses the token.
- An identity-authenticated request has the same administrator rights as the
  token. `GET /api/connection` reports `authentication_methods` and, for such a
  request, `identity: {provider: "tailscale", login}`.

Server settings (`config/settings.yaml`, or Settings → Advanced, then restart):

```yaml
server:
  remote_access: "true"                     # required
  api_token: "<keep your >= 32 char token>"  # still required, used as fallback
  tailscale_identity: "true"
  tailscale_allowed_logins: "you@github"    # your exact Tailscale login name(s), comma separated
  tailscale_proxy_addrs: ""                 # empty = 127.0.0.1 and ::1 only
```

Your login name is shown in the Tailscale admin console under **Users**, or by
`tailscale status --json` (the `LoginName` of your user). If it does not match,
the server log says `Tailscale identity not in TAILSCALE_ALLOWED_LOGINS` and
names the login it saw (at most once a minute).

**Docker.** With the server in a container and `tailscale serve` on the host,
requests reach the container from the Docker bridge gateway, not from loopback.
Find that address and list only it (a single address, not the subnet, so other
containers on the same network are not trusted):

```bash
docker network inspect aws-personal_default --format '{{(index .IPAM.Config 0).Gateway}}'
# e.g. 172.18.0.1  ->  tailscale_proxy_addrs: "172.18.0.1"
```

The network name is `<compose project>_default`; `docker network ls` lists it.
If the address is wrong, the server log says `Tailscale identity header ignored:
peer is not in TAILSCALE_PROXY_ADDRS` with the peer address it saw. Only
loopback and narrow private addresses (IPv4 /24 or longer, IPv6 /64 or longer)
are accepted. Keep the backend port published on `127.0.0.1` only, as the
provided compose files do: anything that can open a connection from a trusted
address can claim any identity.

**Web app.** When the page is opened from the server itself, the app first asks
`/api/connection` without a token. If the server answers with a Tailscale
identity, the app connects without asking for the token, shows "Connected with
Tailscale account: <login>", and does not use a token remembered for the same
server (the remembered token is kept). Otherwise it falls back to the remembered
token or the token form. **Verify and connect** with an empty token field also
works when the target server accepts your identity.

### Remember the token on one device (opt-in)

By default nothing changes: the token stays in memory. If you tick **Remember the
token on this device** before **Verify and connect**, the verified server origin
and token are saved in that browser's local storage
(`chartnagari.remembered-connection.v1`). On the next load the app verifies them
against `/api/connection` and reconnects without asking; the workspace waits for
that check instead of sending unauthenticated requests.

- A saved token the server rejects (401/403, or the server is no longer in remote
  mode) is deleted from the device and the form is shown again. Any later API
  response of 401 for that token also deletes it.
- If the server cannot be reached, the saved token is kept so a reload can retry.
- **Disconnect**, **Forget the token on this device**, Settings → **Forget
  token**, or connecting again without the box ticked delete it.
- Only one remembered connection is kept per browser.

Trade-off: anyone who can open that browser profile (an unlocked phone, a shared
computer, malware or a script injected into the page) gets the administrator
token, and it stays valid until you rotate `API_TOKEN`. Use it only on your own
device with a screen lock, and keep the server reachable only from a private
network such as a Tailscale tailnet, so a copied token is not usable from the
open internet. Rotate `API_TOKEN` if the device is lost.

The app must be served as a top-level web application on the web server. Native
WebView/file origins, offline native execution, user accounts/roles, automatic
failover, subpath API bases and proxy provisioning are outside this first stage.
Feature capability discovery does not introduce read-only permissions: possession
of the administrator token still grants administrative operations.

## WebSocket authentication

In remote mode, browser sockets require an origin-bound, single-use ticket from
authenticated `POST /api/connection/ws-ticket`. Tickets expire after 30 seconds;
at most 256 unexpired tickets are held. The ticket travels in the WebSocket
subprotocol header, not a URL; the persistent API token is not sent in socket
URLs. The stable negotiated protocol is `chartnagari.browser.v1`. Existing
execution clients retain the hub's independent HMAC protocol validation.

## Verification (2026-09-13)

- Frontend: 182 tests across 28 files and production build passed. Backend:
  `go test ./...` and `go test -race ./internal/api ./internal/config` passed.

- Tested server authentication, local-read compatibility, CORS allowlisting,
  malformed execution-protocol rejection, ticket expiration/origin/replay checks,
  and a real Gorilla WebSocket handshake regression.
- Frontend tests cover secure-origin validation, destination/token isolation,
  aborting old requests, local verification while a remote target is selected,
  secret-free profile persistence and failed verification without switching.
- An isolated two-server browser harness (loopback ports 18081/18082) used only
  temporary YAML, dummy credentials and distinct test calendars. Verified remote
  authentication, real WebSocket connection, remote-only calendar data, switching
  back to local without old data, and reauthentication gate after reload.
- Inspected desktop 1440×900 and mobile 390×844 / Korean 360×800. Mobile document
  width matched viewport width. No browser JavaScript errors were reported.
- No real remote host, public TLS reverse proxy, physical phone or external LLM
  service was used. No existing user settings, server process, notifications or
  order configuration were changed. The harness and browser were stopped afterward.
