# Spec: Deployment

Index and Terms: [docs/spec.md](../spec.md).
Related: [Setup token](accounts.md#setup).

## Proxy and sign-in limits
- Per 60 s, web/native sign-in share 20 failures per IPv4 or IPv6 /64 and 5 per normalized Account email. Password change and revoke-others each allow 3 per Session and 5 per Account (#760). Attempts reserve capacity; success releases it. Each map caps at 10,000 keys.
- Standalone and the `none` overlay trust no forwarders by default. Opt in with both `FUKULOW_TRUSTED_PROXIES` (comma-separated IPs/CIDRs) and `FUKULOW_CLIENT_IP_HEADER`. Invalid/partial settings stop startup. CIDR prefixes are unsigned decimal without leading zeros; host bits are ignored. Mapped IPv6 peers use IPv4 budgets and match IPv4 or mapped ranges inside `::ffff:0:0/96` only.
- Only the trusted socket peer may append or overwrite the rightmost IP in one configured header field. Missing, repeated, non-text or invalid rightmost values fall back to the peer; untrusted peers' headers are ignored.
- `COMPOSE_PROFILES` in `.env` selects `caddy` (example default), `nginx` or `none`. Bundled profiles leave app ports unpublished; proxy/app share `edge`, app/migrate/DB share `backend`. `FUKULOW_EDGE_PREFIX` (default `172.30.94`) sets `.0/29`, gateway `.1`, proxy `.2`, app `.3`, dynamic `.4/30`. For overlap pick a free private prefix and recreate. Bundled forwarding fixes trust at `.2` with `X-Forwarded-For`.
- Move legacy host probes to the proxy. For temporary direct HTTP use a Compose override with `services: {app: {ports: ["127.0.0.1:8080:8080"]}}`; its peer is untrusted. Remove afterward.
- Set a random `FUKULOW_SETUP_TOKEN` before upgrading. Missing/empty fails Compose interpolation before recreation. It gates setup only and remains required.
- [Compose security checks](../../scripts/check-compose-security.ts) use disposable resources and ignore deployment `.env`. `CHECK_EDGE_PREFIX` sets the subnet prefix and `CHECK_COMPOSE_IMAGE` reuses an image.

### External proxy (#810)

Set `COMPOSE_PROFILES=none` and `FUKULOW_DOMAIN` to the public Host (include any nondefault port). Run `docker compose -f compose.yml -f compose.external-proxy.yml up -d`. The overlay publishes `FUKULOW_PUBLISH_ADDR:FUKULOW_PUBLISH_PORT` (default `127.0.0.1:8080`); set wider addresses explicitly, reachable only by the proxy. The app binds `0.0.0.0:FUKULOW_CONTAINER_PORT` (default 8080); `FUKULOW_ADDR` is ignored.

Terminate verified HTTPS at the proxy, redirect HTTP, enable HSTS and preserve Host and WebSocket Origin. The overlay pins Secure cookies and sets `FUKULOW_ALLOWED_HOST`; the app rejects foreign Host and keeps readiness on container loopback. Cookie WebSocket Origin defaults to the public HTTPS origin. Trust a forwarding header only when the observed socket peer is exclusive to your proxy; a shared Docker gateway may carry other clients.

Host-side examples: [nginx](../../deploy/external-nginx.conf), [Traefik](../../deploy/external-traefik.yml), [Cloudflare Tunnel](../../deploy/external-cloudflared.yml). [CI](../../scripts/check-external-proxy.ts) tests HTTPS/WSS and forwarding on nginx/Traefik and validates tunnel ingress. Check live Tunnel HTTPS, redirect and authenticated WSS after setting up the zone.

## Database deployment and upgrade (#194 B)
- Require UTF-8 PostgreSQL 18.6–18.x, Unicode 16.0 and Search writer parity. Compose migrates as owner `fukulow` before app starts as `fukulow_app`. Standalone uses `DATABASE_URL`.
- Startup checks role, migration history, `statement_timeout=10s` and `jit=off`. Connection parameters take precedence. Use HTTP readiness. Migrations disable statement/transaction timeouts with 5 s lock waits.
- `fukulow_app` is LOGIN without superuser, CREATEDB, CREATEROLE, INHERIT, REPLICATION or BYPASSRLS. It owns nothing and has no memberships. It gets CONNECT, schema USAGE, table DML and sequence USAGE. Exceptions are SELECT/INSERT on the mutation log, SELECT/INSERT and mutable-column UPDATE on Messages, SELECT on migration history and no Organization epoch writes. No CREATE, TEMP, TRUNCATE or trigger changes. Other databases keep PUBLIC privileges. Setup has app-only EXECUTE. RLS scopes runtime to its Organization or read-only Account Membership lookup. Owner handles migrations, backup and generation rotation.
- Initdb runs `deploy/init-db-roles.sh` on new volumes. Set distinct passwords and URL-safe `POSTGRES_APP_PASSWORD`. With writers stopped, run `docker compose run --rm migrate roles` as superuser to apply password/grants idempotently. Missing role aborts migration before DDL. For upgrades pull the [release](#releases-808) and run `docker compose up -d`. Recreate app on password rotation and preserve the volume.
- [Populated-volume upgrade check](../../scripts/check-db-upgrade.ts) · [Restore](#production-recovery-maintainer-operated)

### Shared Unread positions (#1330)

Keep production off. For tests, the owner inserts the Organization UUID into `public.unread_snapshot_enabled`. Deleting that row stops snapshot creation. GC still reclaims the Organization's unreferenced snapshots. Keep snapshot-aware readers.

To convert forward, set local `fukulow.organization_id` in each owner READ COMMITTED transaction. Call `public.unread_snapshot_convert(org, channel, member)` until each pointer clears. Require an empty `message_counts_check(org)`. Older binaries need a pre-upgrade restore.

### Search term maintenance

Set `ORG` to the Organization UUID. Both use the app's `fukulow_app` `DATABASE_URL`. For standalone, omit the Compose prefix.

```sh
docker compose exec -T app fukulow-server search-terms verify "$ORG"
docker compose exec -T app fukulow-server search-terms repair "$ORG"
```

Traffic may continue. Verify is read-only. Repair re-verifies. Rerun if interrupted. Exit 0 clean, 1 mismatch, 2 incomplete/error. Counts cover completed checks. Wrong timestamps count as extra. Each pass shows failure totals and ≤20 IDs with reasons. `log_min_duration_statement` can log terms.

### Create replay cutover (#620)

Optional read-only preflight before outage: pipe `node scripts/replay-cutover.ts validate-sql` with shell pipefail to owner `psql -X -v ON_ERROR_STOP=1`. On Compose use `docker compose exec -T db psql -U fukulow -d fukulow -X -v ON_ERROR_STOP=1`. Close ingress, stop all writers, then take and [drill](#disposable-restore-drill) a pre-upgrade backup.

Keep writers stopped. With the matching release run `docker compose run --rm --no-deps migrate`. Validation and swap commit atomically or abort on mismatch. Lock-wait cap excludes validation and copy. Pipe the tool's `verify-sql` to owner psql, rotate all generations per recovery step 6, then start the matching app and verify before reopening. After commit, roll back with the backup and matching old release via [production recovery](#production-recovery-maintainer-operated), including C8 rotation.

`node scripts/replay-cutover.ts rehearse [channels [messages-per-channel [members]]]` reports phase timings on disposable PostgreSQL. Full scale needs maintainer approval.

### External PostgreSQL (#810)

1. Create a database owned by the migration login and reserve the cluster-wide `fukulow_app` login for it. Operator, app and migrate must reach it over TLS.
2. Put `fukulow-bootstrap` (TLS host, database, admin login, `sslmode=verify-full`, CA) in a private `.pg_service.conf` with a 0600 passfile. The admin must be superuser-equivalent (to suppress logging and assume the owner); else the creator gets ADMIN on `fukulow_app` (unsupported).
3. With a distinct private `POSTGRES_APP_PASSWORD`, run from the checkout (your migration login replaces `fukulow`): `PGSERVICE=fukulow-bootstrap FUKULOW_DB_OWNER=fukulow deploy/init-db-roles.sh --external`.
4. Set URL-encoded `FUKULOW_APP_DATABASE_URL` (`fukulow_app`) and `FUKULOW_MIGRATE_DATABASE_URL` (owner) for that database; `sslmode` below `verify-full` is unsupported. For a private CA, mount its PEM read-only in app/migrate and add `sslrootcert=<path>` to both. Remove bundled password settings. Run `docker compose -f compose.yml -f compose.external-db.yml up -d`.

To leave bundled: stop writers, back up, restore externally, stop the bundled DB as configured; keep its volume. Upgrade or rotation: back up and drill, pull the release, stop writers, rerun step 3 (rotation: new `POSTGRES_APP_PASSWORD`, matching URL), then step 4's `up`.

## Deployment (#194 C)
- All Compose proxy/DB combinations support `FUKULOW_SEARCH_ENGINE=disabled` (default) or `d3r` (dev/test via `services.app.environment` pending #689). Stack applicable overlays.
- UID/GID 10001 runs the root-owned binary. Pin base and deployment/load images by tag and registry-verified multi-platform SHA-256. Review and check weekly Dockerfile/Compose Dependabot updates.
- App/migrate use read-only roots, no writable mounts/tmpfs, drop ALL capabilities and forbid new privileges in deployment/load, on fresh installs and upgrades. DB/proxy keep separate state. [Invariants](../invariants/deployment.md)
- App and bundled proxies send COOP `same-origin` and the same `Permissions-Policy` allowlists (empty but `clipboard-write=(self)`) on success, 404 and upstream errors. Unlisted features keep browser defaults (no wildcard); editing/paste works. Proxies replace app copies via Caddy's shared normal/error policy and nginx’s http-scope `add_header ... always` without child overrides.
- #401 requires maintainer/orchestrator production-equivalent browser acceptance per deployed TLS profile, covering setup, Sign in/out, WebSocket send/reconnect, Channel/Topic/Reply, DM, Mention, Search and any external-window/file flow; HTTP/container checks alone cannot pass. Regressions require a decision before weakening headers.
- If the host interface MTU is below 1500, set the Docker daemon `mtu` and the bridge `default-network-opts` MTU to match it, restart Docker and recreate Compose networks. Otherwise larger container and build traffic can stall.
- All deployment/load services bound Docker-local `json-file` logs to `max-size: 10m`, `max-file: 3` per container. Recreate to apply and arrange separate retention if needed.
- Set `FUKULOW_DOMAIN` (default `localhost`) and keep `FUKULOW_COOKIE_SECURE=true` (standalone accepts literal `true`/`false`, default true). Persist `caddy_data` and verify HTTPS before setup/sign-in. Trust a local certificate only for local checks.
- Bundled profiles share domain, edge and trusted peer. Public TLS needs public DNS to the VPS and reachable TCP 80/443 (see restricted procedure). nginx uses the official image’s ACME package, main-context config and HTTP-01 by default. Only challenge paths avoid configured-domain redirects. Both deny foreign Host, unknown/missing SNI and Host/SNI mismatches. nginx checks raw Host on absolute-form requests; Caddy forwards canonical authority. TLS alone gets HSTS. WSS preserves Host/client IP. API responses, including proxy readiness 404s/upstream errors, are no-store and uncompressed.
- nginx master/workers run as nginx and reuse `nginx_acme` keys across restarts/recreation. State belongs to nginx (0700 dirs, 0600 files). Keep contents out of inspection, exports, logs and artifacts. Binding 80/443 needs Docker’s per-network-namespace `net.ipv4.ip_unprivileged_port_start` ≤80 (normally 0). Otherwise startup fails clearly. nginx lacks DNS-01, so closed 80/443 preclude unattended renewal. TLS-ALPN-01 is optional and outside the tests.
- For public assets, serve embedded sidecars with `Content-Encoding: br` only when Brotli has a positive negotiated q-value. Explicit `br` overrides `*`. Missing/empty `Accept-Encoding` and `br;q=0` use identity. Assets always vary on `Accept-Encoding`. Proxies preserve both representations uncompressed. Apply MIME/cache on the original path (`application/wasm` for wasm). Only Vite manifest outputs are immutable for one year. HTML/SPA fallback/unhashed files use `no-cache`. Sidecar URLs/private Vite metadata return 404.
- Update the nginx tag+digest and exact `NGINX_ACME_PACKAGE_VERSION` in one reviewed PR, manually checking `dpkg-query` on the proposed image. `check-versions.ts` rejects ABI drift and startup verifies the package and loads it with `nginx -t`. Neither module builds nor a custom image are needed. Update Pebble’s tag+digest in `scripts/compose-acme.ts` with `PEBBLE_COMMIT` in its Dockerfile, then rerun the checks.
- The full browser/TLS lifecycle gate (`CHECK_COMPOSE_ACCEPTANCE=1 node scripts/check-compose-security.ts`) runs on main pushes/manual dispatch; PRs run the shorter check. `CHECK_COMPOSE_PROFILE` narrows and `CHECK_COMPOSE_WORK_DIR` relocates a local run. Pinned Pebble, rebuilt so it never reuses authorizations (#939), uses real HTTP-01 and ten-minute certificates; a test-only directory omits ARI for lifetime renewal. After restart/recreation, observe reuse from directory health and the first persisted serial: 15 s with unchanged serial, order and account counts, rejecting new orders before nginx’s earliest renewal at 48% of validity, truncated to seconds (nginx 0.4.1 varies half-life by 2%). Caddy scans every 5 s at half life. Count only a later new order and serial before original expiry without restart.
- **Switching the proxy.** Set `COMPOSE_PROFILES` to the target, then from the checkout run `deploy/switch-proxy.sh caddy|nginx|none` with the same Compose options used elsewhere, including any ports override. Requires bash, Docker and host curl.
  0. If the active profiles (`COMPOSE_PROFILES` or `--profile`) do not select exactly the target, exit 2 without changes, so a later plain `up -d` cannot restart the old proxy. `none` also requires `SWITCH_PROXY_URL=https://<domain>` (optional `SWITCH_PROXY_CONNECT_TO=host:port`).
  1. Record which other proxy is running. Except for `none`, create the target without starting it. If its published ports differ from the running proxy’s, exit 2 without changing live bindings. Use `SWITCH_PROXY_ALLOW_PORT_CHANGE=1` only for deliberate changes.
  2. Stop every other bundled proxy. Except for `none`, start the target with `up --wait`; container port 80 must answer HTTP for `FUKULOW_DOMAIN` (redirect).
  3. Within `SWITCH_PROXY_HTTPS_TIMEOUT` (default 180 s), `https://$FUKULOW_DOMAIN/api/v1/health` through published 443 (for `none`: `$SWITCH_PROXY_URL/api/v1/health` through your proxy) must return `ok` with matching hostname and trusted chain (host trust store or `SWITCH_PROXY_CACERT`). Failed issuance or trust fails the switch.
  4. On failure stop the target and restart the previous proxy only if previously running, using the same health and HTTPS checks, then set `COMPOSE_PROFILES` back. Exit 1. If restoration fails, check manually.
  - For `none` pass `-f compose.yml -f compose.external-proxy.yml` plus any other stack overlays. The script stops bundled proxies, starts the published app and verifies your proxy. Bundled rollback omits the external overlay. Stop your proxy before switching back and omit that overlay on future `up` commands.
  - Shared edge IP `<prefix>.2` (and production ports 80/443) prevents simultaneous proxies. Never `up` both profiles. Switching preserves both state volumes (`caddy_data`, `nginx_acme`). Each first start issues a certificate against CA rate limits. Returning reuses cert/account without a new order. `unless-stopped` keeps the other proxy stopped across Docker restarts.
  - Main pushes and manual e2e-compose dispatch check switching in every direction (caddy, nginx, none) against Pebble, including running services, published ports, rollbacks and refusal paths. [Switch check](../../scripts/check-compose-switch.ts); script decisions: [stub tests](../../scripts/switch-proxy.test.ts)
- The binary is PID 1, with Docker’s default SIGTERM and a 75 s stop grace (#195). It starts no children and needs no init wrapper.

### Releases (#808)
- The maintainer limits `v*` creation/moves/deletion by ruleset and tags `vX.Y.Z` or `vX.Y.Z-pre` on `main` after successful `ci`, `e2e-compose`, `gitleaks` and `security` push runs. `release.yml` rejects other tags, off-main commits and unfinished/failed CI. Retry after CI; never move a tag.
- Native runners build `linux/amd64` and `linux/arm64` from source without cache. Before push by digest each exact archive passes platform, non-root user, OCI label, license and Compose security checks. Only publish gets `packages: write` plus `id-token`/`attestations` for per-platform and index SBOM/provenance. A fresh runner pulls the index via `compose.yml`, verifies attestations and repeats the smoke before creating the GitHub Release with digests, migration/config changes since the prior release and generated notes.
- Tags: `X.Y.Z`, plus `X.Y` and `latest` only when no newer release exists in that line or at all (`0.x` until 1.0). Pre-releases publish only `X.Y.Z-pre`. A published version tag is never overwritten.
- Upgrade: check out the tag, set `FUKULOW_VERSION=X.Y.Z@sha256:<index>`, then follow the database upgrade above. Rollback limits: [workflow §15](../workflow.md#15-releases).
- New bundled DB: in the Compose directory run `docker run --rm --read-only --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work <image> init --version <release-pin> [--domain HOST] [--proxy caddy|nginx|none]` with the matching image. You own `.env`; its three secrets are 32 OS-random bytes as 64 lowercase hex.

### Restricted access through SSH (#392; preparation for #285)

SSH is the first restricted-access candidate, pending maintainer deployment. Allow only SSH on public ingress. Close 80/443 on every public IPv4/IPv6 address, including Docker publications that can bypass host firewall rules. Leave app/DB unpublished. Tunnel unchanged TLS to Caddy for `FUKULOW_DOMAIN=<app-domain>` with a valid domain cert and persistent `caddy_data`. Never tunnel directly to app HTTP.

**Loopback-only proxy ports.** Docker’s base `80:80`/`443:443` binds every host address. Keep a private Compose override outside the checkout for both proxies so switching preserves loopback-only access.

```yaml
services:
  caddy:
    ports: !override
      - "127.0.0.1:443:443"
  nginx:
    ports: !override
      - "127.0.0.1:443:443"
```

Use Compose ≥2.24.4 and `!override`. A plain `ports:` list appends base mappings, leaving public 80/443. Pass both files to every Compose and switch command or recreation can republish those ports. Publish loopback 443 only. Closed ports require an approved nginx renewal window. Run the whole check block on the VPS before and after each change.

```sh
# Before switching: both proxies must render loopback-only ports.
docker compose -f compose.yml -f '<override>' --profile caddy --profile nginx config caddy nginx | grep -A3 'ports:'   # expect host_ip: 127.0.0.1 for both
docker compose -f compose.yml -f '<override>' --profile caddy port caddy 443   # running proxy (or nginx): expect 127.0.0.1:443
ss -ltnH '( sport = :80 or sport = :443 )'                                    # expect only 127.0.0.1:443
```

The maintainer chooses how to issue and renew certificates.

- DNS-01 keeps 80/443 closed. Use a reviewed, pinned custom Caddy build with a DNS provider module (absent from stock), a private least-privilege DNS API token outside the checkout, and outbound DNS/ACME. Account for DNS propagation and token custody.
- HTTP-01 (80) or TLS-ALPN-01 (443) needs correct public DNS and a deliberate short public opening. Isolation weakens during the opening. Renew in another approved window before expiry or switch to DNS-01. One opening cannot renew unattended. An opening has two layers, both temporary:
  - the provider packet filter (and any host firewall) allows the port;
  - Compose publishes it on the public address: prefer a private temporary override whose `ports: !override` lists the loopback 443 plus only the challenge port (for example `"80:80"`), so no other port is published. A plain `ports:` list appends to the base.
  - The filter change can take effect with a delay. Before requesting the certificate, confirm the port is reachable from an external source. A first attempt that fails before the filter applies can be retried in the same window.
  - After issuance, close the filter and restart the proxy with the loopback-only override. Then rerun the check block above and the restriction checks below.

After approval, on the operator machine (replace placeholders privately):

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8443:127.0.0.1:443 '<ssh-user>@<vps-host>'
```

Map `<app-domain>` to `127.0.0.1` locally and browse `https://<app-domain>:8443` (unprivileged port). Keep `<vps-host>` resolving to the VPS. Preserve domain SNI and Host (including `:8443`). Loopback URLs or changing Host alone fail certificate/SNI checks. Keep certificate verification and `FUKULOW_COOKIE_SECURE=true` for Secure/`__Host-fukulow_session` cookies. The browser uses `wss://<app-domain>:8443`. Cookie WebSockets default to an HTTPS same-Host Origin including port. If `FUKULOW_WS_ALLOWED_ORIGINS` is set, require an exact allowlist match and include `https://<app-domain>:8443`. Forwarded headers do not determine Origin. [Auth decisions](../decisions/auth.md)

In one run with tunnel/app healthy, test each public address from an external non-allowlisted source, bypassing local DNS overrides. Both ports must refuse or time out. DNS failure proves nothing and any TCP success fails the check.

```sh
nc -4 -vz -w 5 '<vps-public-ipv4>' 80
nc -4 -vz -w 5 '<vps-public-ipv4>' 443
nc -6 -vz -w 5 '<vps-public-ipv6>' 80
nc -6 -vz -w 5 '<vps-public-ipv6>' 443
```

Test every global IPv6 address from an IPv6-capable source. Skip only if `ip -6 addr show scope global` on the VPS is empty, and record that result.

In the same run on the operator machine require HTTPS 200 (`ok`) and a TLS WebSocket upgrade (`101 Switching Protocols`) through the tunnel.

```sh
curl --noproxy '*' --resolve '<app-domain>:8443:127.0.0.1' --connect-timeout 5 --max-time 10 -sS -D - 'https://<app-domain>:8443/api/v1/health'
curl --noproxy '*' --resolve '<app-domain>:8443:127.0.0.1' --connect-timeout 5 --max-time 10 --http1.1 -sS -D - -o /dev/null \
  --cookie '<private-cookie-jar>' -H 'Origin: https://<app-domain>:8443' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: <base64-16-byte-nonce>' \
  'https://<app-domain>:8443/api/v1/orgs/<organization-id>/ws'
```

Use a valid signed-in Member’s cookie jar (0600, outside checkout) and a base64-encoded 16-byte nonce. Keep credentials out of commands/logs. Require the actual TLS `101` even if curl later times out. Allowed Origin without credentials returns 401 before upgrade. Missing/disallowed cookie Origin returns 403 `origin_not_allowed`.

**Image and operator.** The VPS never builds: it runs the `ghcr.io/tkakkie/fukulow` [release](#releases-808) pinned by `FUKULOW_VERSION` from the matching tag checkout (record both). Only development, CI and load harnesses build, with `-f compose.yml -f compose.dev.yml`. Keep deployment `.env` as `root:fukulow-backup` 0640 ([backup runbook](#operator-runbook-and-production-hold-316)). A non-root operator runs `sudo docker compose ...` instead of widening `.env` or joining `fukulow-backup`; Docker access is root-equivalent either way.

**Client IP through SSH.** The VPS/Docker loopback peer (typically the bridge gateway) is shared. One operator can exhaust the shared per-IP sign-in budget (20 per IPv4 address or IPv6 /64 per 60 s). Identify operators by Account, since IP logs/metrics cannot distinguish them. Never add forwarded headers or widen `FUKULOW_TRUSTED_PROXIES` to recover original IPs. Only clients connecting directly to public Caddy regain per-client IPs after lifting the restriction.

[R2 backup, alert and restore gates](#operator-runbook-and-production-hold-316) still apply. Keep credentials, endpoints and account values private. The maintainer owns provisioning, contracts, DNS, certificates, credentials, deployment and lifting the restriction. #285 stays blocked. [Workflow §12](../workflow.md#12-needs-the-maintainer)

## Send limit (#306)
- Per (Organization, Member), `FUKULOW_SEND_BURST` and `FUKULOW_SEND_REFILL_PER_SECOND` default to 10 and 1. The separate `FUKULOW_REACTION_BURST` and `FUKULOW_REACTION_REFILL_PER_SECOND` default to 20 and 2. Each accepts 1..=1,000,000. Restart to apply. Buckets start full.
- Compose treats empty send settings as unset. Standalone and Reaction settings reject empty values. Keep production send defaults. CI can raise them for tests.
- Reaction writes are available only in server tests until client convergence ships (#629).

## HTTP availability
- `/api/v1/health` is liveness only (plain `ok`, no DB/worker check), subject to shutdown below. Internal `GET /api/v1/ready` returns 200 plain `ok` after DB `SELECT 1` and bounded cleanup succeed, provided the fallback supervisor has not observed an abnormal exit. Unstarted is normal. The latch does not detect a hung worker or an exit the supervisor has yet to observe.
- Readiness failure returns 503 `ErrorBody` `not_ready`, `Retry-After: 1`, without internal details. Health and readiness are no-store. Worker failures need process replacement (#163). DB recovery can restore readiness in-process.
- Overlapping readiness callers share one result. The first caller after completion starts a new check. Acquire, query and return each get 200 ms (600 ms total). Errors or query cancellation discard the socket. Return cancellation or timeout drops the socket and permit. Admission lasts through cleanup even on disconnect. Readiness uses at most one FIFO app-pool slot and no send/watermark permits (#156/#158).
- Compose app/load runs `fukulow-server probe` every 10 s (1 s internal and 2 s Compose timeouts, 3 failures, 10 s startup allowance). It probes `FUKULOW_ADDR` (default `0.0.0.0:8080`), maps wildcard IPs to loopback and tries resolved addresses within one deadline. Its own current-thread runtime exits without waiting for stalled DNS.
- Probes bypass both proxies, which 404 the exact `/api/v1/ready` path and still route `/api/v1/health`. Proxy depends on `service_started`. Unhealthy alone never restarts Compose, which retains #163 abnormal-exit recovery and `restart: unless-stopped`.
- On graceful shutdown outer middleware rejects new API requests, including health and WebSocket handshakes, before auth, extraction or admission. It sends 503 JSON `ErrorBody` `shutting_down`, jittered `Retry-After` of 1–5 seconds and no-store.
- Honor `Retry-After`. Reuse the send `client_message_id` (C6) on retries, including after later receipt lookup failures. Capacity refusals are operation-scoped 503s with the shutdown retry range and no-store.
  - `send admission unavailable` covers preflight acquire timeout before charge and a full queue or 30 s wait expiry before persistence.
  - `projection admission unavailable` covers projection or watermark refusal.
  - `channel list admission unavailable` covers queue saturation or expiry before the snapshot. Queued lists can run or expire during shutdown.

## Logs and aggregates (#198 B)

Read stderr JSON with `docker compose -f compose.yml logs --no-log-prefix --since 10m app`. Docker rotation bounds history. Keep incident extracts private. There is no metrics endpoint, service or persistent metrics store.

- `fields.event=http_completed` carries an `http_request` span through response creation, excluding streaming/WebSocket lifetime. It records `request_id` (fresh UUID per request), method (`OTHER` for extensions), matched route template (`<unmatched>` if unknown), numeric `status` and `duration_ms`. Ignore inbound `X-Request-Id` and add no response header. Never record headers, raw paths/queries or bodies.
- `websocket_opened`, `websocket_closed` and `websocket_disconnected` retain the upgrade span. Fixed `websocket_closed.code` buckets count server attempts, even failed/timed-out writes. Peer Close and transport EOF/error count separately as `peer_or_transport_end`, without peer Close reason/text or arbitrary codes. Disconnect includes cancellation, which may have no Close attempt.
- One `fields.event=metrics` line emits every 60 s, first after 60 s, skipping missed ticks. `active_websockets` counts established callbacks until exit/cancellation and excludes pending/failed handshakes. Close, peer/transport and admission counters are cumulative since start. Atomic reads give approximate snapshots. Restart resets counters and a crash before a tick can lose unreported counts. [Metric fields](../../server/src/observability.rs)
- Admission increments counters at the refusal site without per-rejection diagnostics. Emit at most one `fields.event=admission_rejected` line per nonzero `kind` per tick, with cumulative `count`. Compare deltas for growth. Kinds and Close buckets are fixed and carry no Organization, Channel or Account labels. HTTP completion and socket lifecycle still log individual requests/connections. [Admission kinds](../../server/src/observability.rs)
- `database_failure.kind` is limited to `pool_timeout`, `pool_closed`, `deadline`, `io`, `database`, `other`. Non-DB internal failures (#290) add `failure_kind`: `deadline`, `invariant`, `unavailable` or `send_replay`. Synthetic WouldBlock admission errors only count at admission. Worker stop, cleanup/work deadlines and missing Unread positions have named events without raw errors or entity IDs. Only reviewed `fukulow` events are enabled. `RUST_LOG` cannot enable SQL, parameter or dependency diagnostics. Never log cookies, bearer credentials, passwords, setup/Invite tokens or Message bodies.
- Cleanup DB failures use `span.operation=session_cleanup`. Install the panic hook before tracing/Tokio so startup, task and thread panics emit only fixed stderr JSON `fields.event=panic`, without payload/backtrace. Usual unwind/termination still applies.

### Application pool statistics (#426)

- Emit one JSON line per pool (`general`, `send_preflight`, `send_admitted`) with `fields.event=pool_stats`, `version=3` every 1 s (first after 1 s), skipping missed ticks. `sample_sequence` starts at 1. `sample_elapsed_ms` measures monotonic time since the prior sample (or reporter start). `interval_ms=1000` is the target. Check gaps before reading occupancy. Never fabricate missing samples.
- Measure all runtime checkouts, including startup validation. Locked setup reuses its checkout.
- `FUKULOW_DB_MAX_CONNECTIONS` defaults to 20 (3..=100). `FUKULOW_DB_SEND_CONNECTIONS` and `FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS` default by total (4 and 2 at 20). Overrides (1..=8 each) must leave a general connection. `FUKULOW_DB_ACQUIRE_TIMEOUT_MS` defaults to 5000 ms (1..=5000). Work deadlines stay fixed.
- `FUKULOW_CHANNEL_LIST_CONCURRENCY` defaults to general pool size minus 2, clamped to 1..=6. Override range is 1..=clamp(general − 2, 1, 32). Invalid settings stop startup.
- `coverage="application_after_connect"`, `uncovered_paths="startup_connect,migration_commands"`. Initial SQLx connection checkout and one-shot owner commands are excluded. Pool maintenance is also unmeasured. Connection failure at serving startup has no sample. These exclusions do not create request-time gaps.
- Wait buckets are inclusive and cumulative in microseconds, with `wait_count` as +∞. Round waits up so values just over 10/50 ms cannot enter those budget buckets. Each success, failure or cancellation counts once at completion. In-flight waits enter a later window. [Wait and occupancy fields](../../server/src/database/stats.rs)
- Outcomes are cumulative success, SQLx `PoolTimedOut`, pool closed, I/O, database, other and cancelled. `waiting` gauges in-flight checkouts. Record the final result, including when SQLx retries a connection error and returns `PoolTimedOut`. Dropped acquires count as cancelled, without distinguishing caller disconnect from deadline. [Pool outcome fields](../../server/src/database/stats.rs)
- `in_use` is SQLx size minus idle (clamp idle to size as reads can race returns/maintenance). `idle` is the idle count. Each line adds one sampled occupancy observation. `occupancy_count` is +∞. Derive p95 from bucket deltas or raw samples, sampled peak from max `in_use`. Each cut emits checkout/acquire peaks and seeds the next interval with live counts. Invalid peaks are flagged. Only general carries watermark bins.
- For a window subtract cumulative endpoint values. The first bucket reaching ceil(q × delta count) bounds percentile q. Exact edges 10,000/50,000 µs and 24/32 allow DM budget checks without interpolation. Require delta `acquire_timeout=0` for no timeout. Review cancellation and other error deltas separately. Expose missing baselines/samples/lines and process replacement to the runner. Process replacement resets counters and concurrent reads make snapshots approximate. No SQL, raw errors, tenant IDs, credentials or request context.

## Operations: backup and restore (#198 C)

### Backup and custody

Use deployment `.env` (0640, group `fukulow-backup`, no other reader), pinned Node, Docker Compose and deployment `COMPOSE_PROJECT_NAME`. Scripts find the root via `import.meta.url`. Run manual commands from checkout root. Backup needs PostgreSQL 18 in `db`. The drill reads the literal pinned `services.db.image` only from tracked `compose.yml`, without running Compose or loading secrets. Update that single definition. Scripts ignore `DATABASE_URL` and suppress diagnostics. Never use `set -x`, print environment/`docker compose config`, save raw errors or put credentials/URLs in cron/arguments/logs. Keep records private.

```sh
umask 077
mkdir -p /srv/fukulow-backups
chmod 700 /srv/fukulow-backups
node scripts/backup.ts /srv/fukulow-backups
```

Use an operator-owned 0700 non-symlink directory below a trusted parent outside checkout/web root. Publish only 0600 `fukulow-*.dump` finals. After dump, flush and `pg_restore --list`, rename and fsync the destination directory. Failed fsync reports failure, preserves new/older archives and requires manual durability/integrity confirmation before copy. Backup/drill failure exits 1 with allowlisted stage/error only. Success prints fixed text without archive path. `--list` checks structure, so also drill. Separately protect roles, server configuration, TLS keys and `.env`. Record code/migration versions. Never migrate the sole restored copy with newer code.

All local writers hold `.backup-run.lock` through dump, encryption, upload, final read-back and cleanup. Under it, sweep only owned 0700 non-symlink directories named `.partial-` or `.partial-age-` plus six alphanumerics. Preserve all other entries and finals. Never copy partials. A stale lock is refused regardless of age/PID. Stop all writers before removing it manually. The next run sweeps remnants. Use trusted parents and the same lock for all writers.

Schedule daily (e.g. 02:15 UTC). Provision space and check free space/success daily. Keep ≥14 successful daily VPS archives, ≥30 off VPS and the latest drilled archive until its replacement passes. Prune VPS finals manually only after verifying off-VPS copies. Never prune the last good copy or prune merely because a job ran.

**External PostgreSQL.** Use provider backups or a custom-format dump, drilled on an isolated target with the same custody and capture-age checks; #316 automation needs the Compose DB.

1. Dump with `pg_dump` ≥ the server version over a verified-TLS owner service in `umask 077` staging: `PGSERVICE=fukulow-backup pg_dump --format=custom --file="$archive"`, then check `pg_restore --list "$archive"`.
2. Recover the snapshot to a fresh target or restore as owner: `PGSERVICE=fukulow-restore pg_restore --exit-on-error --single-transaction --no-owner --no-acl "$archive"`. Stop writers before cutover; keep the old DB.
3. With app stopped, rerun external bootstrap, switch both URLs and run the [recovery checks](#production-recovery-maintainer-operated) on the target.

### Automated off-VPS backup (#316; mock implementation)

Use a dedicated R2 backup bucket separate from future images, with no lifecycle expiry. VPS token is restricted to backup objects. Keep image credentials out of backups. Checker reads/deletes backups and only lists images for capacity. Maintainer holds a separate read-only restore token. Keep user-owned 0600 token/config files outside checkout, Compose environment and app. Diagnostics/events reveal no private values.

Tracked systemd units match `backupSchedule` in `scripts/backup-r2.ts`: daily 02:15 UTC with persistent catch-up. Hourly Worker cron invokes one named SQLite Durable Object (DO) independently of the VPS. After preflight and immediately before PostgreSQL 18 custom dump, timestamp a conservative capture bound. After structural check, encrypt to an age X25519 public recipient and upload ciphertext only. Maintainer keeps the identity offline in at least two places.

Write `backups/<capture-UTC>-<attempt>/archive.dump.age`, then `manifest.json`, then `verified.json`. Strict v1 manifest records capture time, PG major, positive plaintext/ciphertext sizes, their SHA-256 and recipient SHA-256. Marker records manifest SHA-256 and verification time. PUT uses hex SigV4 SHA-256 and base64 checksum. HEAD enables checksum mode and verifies size/checksum. Fully GET-verify archive and manifest before marker, then verify marker too. curl retries all errors (three retries, bounded time). Reconcile uncertain PUT with HEAD. Mismatch abandons the generation and retries a fresh suffix (max three attempts), without overwriting uncertain objects.

Count only a parsed marker matching the strict manifest’s hash, capture matching prefix and at most five minutes ahead, and archive HEAD matching ciphertext size/checksum. Without a valid marker, a known generation is in progress until the newest object upload is six hours old in either namespace. At six hours it alerts as malformed and freezes pruning. Count partial capacity only, excluding freshness, verified totals, selection and pruning. Unknown prefixes are malformed and invalid finals earn no verified credit. Daily VPS check fully reads the newest verified archive. The independent checker uses small JSON and HEAD only. Restore uses the same predicate and verifies the full download against the expected ciphertext hash before decrypting and drilling.

Lock `backups/` for 35 days and `restore-verified/` for 40 days, without lifecycle expiry. Prune at most five generations per check, after every object’s lock, outside the newest 30 verified backups, and never the latest drilled copy or its source capture. An older drilled copy requires a newer one and lock expiry. Freeze all deletions and alert for fewer than 30 verified backups, newest capture ≥24 h old or malformed inventory. After successful monthly drill the maintainer copies all three objects to `restore-verified/<capture-UTC>/`. Latest of the three upload times determines which copy is latest and its drill age. Alert at 35 days without a new one.

Alert on stale/missing backups, malformed or insufficient inventory, failed checks, overdue drills and newest ciphertext <50% or >200% of the previous seven verified archives’ median. Daily alive includes newest capture, backup/image/total bytes, share of decimal 10 GB and account Class A/B usage. Alert at 70%/90% capacity and 70% of 1M Class A/10M Class B ops. Injectable analytics queries the account-wide dataset by UTC day, selecting `dimensions { actionType }` without bucket filter or `groupBy`. Persist validated daily Class A/B totals in the Worker’s current UTC month cache only once six hours have elapsed since that day ended in UTC. Verify this lag margin with the provider before activation. Query today unless empty at midnight and up to three oldest uncached days per run, re-querying recent days until cacheable. All elapsed days need evidence. Cold backfill freezes pruning with `operations-unknown` until complete. Persist closed-day successes even after later errors. Drop the old cache at UTC month rollover. Count actions the provider’s pricing page lists as neither Class B nor free as Class A, accepting overcounting. An empty response for a UTC day closed past the lag counts as zero only when every earlier day of the month is known with zero usage (before the account’s first usage). An empty range for today counts as zero: today is never cached and is requeried, and it is always empty at the first run after UTC midnight, which sends the daily alive. Unnamed actions, other empty and incomplete/capped responses, invalid counts and failed requests yield `operations-unknown`, null usage and frozen pruning. The backup job never refuses a backup to save cost.

Follow opaque S3 ListObjectsV2 tokens through the last page. Each page must match an unfiltered request (absent/empty Prefix, StartAfter and Delimiter, no CommonPrefixes/EncodingType). Scope mismatches even on continuation, missing/repeated/inconsistent tokens, duplicate keys, bad metadata/counts/XML, failed pages or the 10,000-page cap fail the whole inventory. No pruning on partial evidence. `backups/verification-<UUID>/` probes count capacity only and require manual removal after lock expiry.

Both runtimes validate strict v1 checker state with optional `usageCache: {month, days}` (exact UTC dates in month, exact nonnegative safe-integer A/B, no extra cache fields). DO rejects days before the six-hour lag. Corrupt cache is corrupt state, not zero usage. DO state writes are transactional. Node uses an external owned 0600 file with nonblocking/no-follow descriptor checks and fsync/atomic rename/directory fsync. After delivery persist alive UTC day/sent active alerts. Dedup until resolution and retry failures. Missing/corrupt state alerts and freezes pruning that run. Preserve the warning until successful notification, then save valid state only to safe destinations. Retries give at-least-once delivery semantics. A crash between delivery and persistence can duplicate notifications, and delivery is never guaranteed.

VPS uses only the local backup lock. DO sets live busy before first await and takes a transactional run-ID lease. Input gates do not serialize network awaits and long runs exceed `blockConcurrencyWhile`’s safety window. Hold busy through release, refusing live takeover even after expiry. Fence R2/HTTP operations before/after awaits with ownership and a ten-minute action deadline. State writes check run ID transactionally. Twenty-minute lease exceeds the scheduled Worker’s fifteen-minute wall limit. DO fetches have no such bound. After instance death recover at expiry. Stale runs cannot write state, issue deletes or clear successors. Issued deletes may finish after a crash. Delete marker first so remnants freeze the next run. Failed release waits for expiry. Corrupt lease fails closed for inspection. For manual restore-copy/cleanup pause checker and wait for active jobs. Preserve latest drilled source during copy. Daily VPS uploads may overlap checks.

### Worker configuration and free-tier budget (#316)

`workers/backup-checker/wrangler.toml` specifies `new_sqlite_classes` and only bucket placeholders. After approval substitute buckets and privately set Worker secrets `DISCORD_WEBHOOK_URL`, `ANALYTICS_URL`, `ANALYTICS_TOKEN`, `ANALYTICS_ACCOUNT`. Images permit list only. Backups allow paginated list, HEAD with stored SHA-256, JSON GET ≤16 KiB and guarded deletion. Notifiers share fixed event text. Fetches time out after 30 s.

Budget Workers Free limits of 50 external fetches, 1,000 internal-service subrequests (R2/DO) and six open connections per invocation. One counter checks before each analytics/Discord fetch. Allow 12 at most, nine normal and three reserved for `checker-failed` only. Expected worst case 4 analytics + 3 summary + 3 failure = 10. Exhausting normal allowance fails the run and invokes the reserved notifier even when analytics would otherwise return unknown. Reserve guarantees attempts within ownership/deadline fences. Receipt depends on provider/network.

Worker sends all newly active alerts and daily alive in one sanitized Discord message (<2,000 characters). Save their state together after delivery. Failures stay retryable. Optional Node runner sends individual notices. Await each operation and consume/cancel each response body sequentially to stay below six open connections.

Count R2 and conservative DO storage calls (transaction entry and each get/put/delete) against 800/run, stopping normal work at 720 and reserving 80 for notification guards, state saves and release. List page/JSON GET/HEAD/DELETE costs one R2 op. Reading a body adds a fenced storage read only. Excess backup pages/generations fail with `checker-failed` and marker-first interruption safety. Check image headroom (four operations) per page. On exhaustion discard partial totals, alert `capacity-unknown`, report null image/total/percentage and freeze all pruning.

Planning example at 38 generations (36 backups and two drill copies), five prunes and one list page per bucket takes 708 counted internal calls before notification, at most 27 more for guards, state and release. Hourly checks give 24 requests/day each to Worker and DO (Free 100,000 each), up to five SQLite writes/run or 120/day (Free 100,000/day) and 19,200 counted reads/day (Free 5M/day). Two bounded keys (state with ≤30 cached days and lease) hold <16 KiB of values plus SQLite overhead (Free 5 GB). In 31 days checker lists/checks use 1,488 A and 141,360 B. Uploads add about 93 A plus verification reads. More inventory, other traffic and retries add usage. Account-wide monitoring is mandatory under the shared 10 GB-month allowance. At 24 ten-minute 128 MiB runs, model 1,800 GB-s/day vs. 13,000 free. Estimates do not prove CPU/wall time. R2 awaits may outlast the deadline with busy held. Confirm provider quotas, CPU/runtime and analytics lag on representative inventory before approval. Quota exhaustion fails closed without paid usage.

### Operator runbook and production hold (#316)

Before activation the maintainer must create production buckets/least-privilege tokens, confirm locks without lifecycle, key custody, Free eligibility/quotas and private Discord delivery, and approve deployment. Use Workers Free, SQLite-backed DO Free and R2 Standard free allowances. No paid configuration. Production login, probes, deployment (including wrangler) and first R2 drill remain on hold. #316 stays open and #285 real-data operation blocked until the VPS completes a full R2 cycle and receives a forced-failure alert, and the maintainer’s machine passes a decrypting R2 drill. Mock tests do not count.

After approval measure a representative encrypted dump before fixing the proposed 5 GB budget. Install the tracked schedules with private configuration outside the checkout. Run daily newest full read-back and monthly download/hash/decrypt/disposable drill, then copy all three objects to `restore-verified/`. Failures emit sanitized events and preserve prior generations. Investigate without printing raw diagnostics. A stale checker freezes pruning. Revoke compromised VPS tokens promptly. Locks protect recent objects, with unlocked objects and forged uploads still at risk. Plausibility checks and decrypting drills provide additional evidence.

An abandoned partial freezes pruning when newest upload reaches six hours, even after a successful retry. Pause backup/copy writers and automatic pruning. Inspect the exact prefix and confirm no upload is still active. Verify a separate complete replacement with the shared predicate and full archive read-back/hash. Preserve ≥30 verified backups, a fresh newest capture and latest drilled copy/source. Record the prefix/reason privately. If still locked, resume scheduled backups with pruning frozen, then repeat all checks after expiry. Once every object is past its 35/40-day prefix lock, remove only that abandoned prefix, marker first if present, then manifest/archive. Never bypass locks or fabricate markers. Re-list and validate, resolve other malformed prefixes, resume writers/checker and confirm freeze alert clears. On any failed check keep pruning frozen and investigate.

Platform/channel outages or missed messages can hide alerts. Use daily alive and weekly manual newest-capture checks during early dogfooding. Inspect growth at 70%. At 90% promptly reduce optimized image variants, consider stronger compression or regenerable data exclusions, then seek paid-usage approval or move provider. Keep originals downloadable. Never delete them, cut retention or refuse backups to save cost. R2 has no spending cap. Alerts cannot cap bills.

Credential-free VPS wiring pending activation
- `node scripts/backup-r2-daily.ts <operator-config>` reads owned 0600 external JSON with absolute file paths using `directory` (0700), `recipientFile` (owned 0600 public age recipient), `curlConfigFile`, `baseUrl`, `notifierConfigFile`. On failure attempt `backup-failed` and exit 1 with fixed diagnostics. Success prints fixed text. The local lock covers all work including final newest read-back.
- Notifier JSON is an external owned 0600 regular file with only `webhookUrl`. Discord receives fixed text or reconstructed numeric alive data only. URL stays on curl stdin. Retry network/429/5xx up to three attempts, `Retry-After` ≤30 s. Other 4xx fail immediately. No raw transport diagnostics.
- After approval manually install the units with pinned Node, age, curl and Docker/Compose. Adapt `/opt/fukulow` and `/usr/bin/node`. Use unprivileged `fukulow-backup` with required file/Docker access only, including group read of deployment `.env`. Docker access already grants host-root-equivalent authority. Set `FUKULOW_BACKUP_CONFIG` in operator-owned `/etc/fukulow/backup-path.env` to an absolute config path only. Use persistent external paths outside private tmp. Keep backup credentials out of units, environment files, Compose and the app container.
- `node scripts/restore-from-r2.ts <restore-config>` runs on the maintainer’s machine with pinned Node, age, curl and Docker. Keep restore token/identity off the VPS. Owned 0600 external JSON sets read-only `curlConfigFile`, `baseUrl`, offline `identityFile` and optional exact verified `prefix`. Default to newest verified capture across both namespaces. Store downloaded archive/manifest in 0700 temp. Verify ciphertext hash before decrypting, then plaintext hash/size before disposable drill. Stage verified identity bytes as a 0600 copy to fence check/use races. Never log identity. Remove temp files on success/handled failure. After crash/kill/power loss manually remove `backup-restore-*` leftovers. The command neither switches production DBs nor makes a restore-verified copy.
- `node scripts/backup-r2-verify.ts <verification-config>` is an opt-in gate for approved buckets and external owned 0600 JSON (`curlConfigFile`, `baseUrl`, optional `usageConfigFile` with `curlConfigFile`/`account`). SigV4 curl `user` is `access-id:signing-secret`; negative auth uses same ID and random wrong secret on stdin. Output fixed PASS/FAIL/UNSUPPORTED, exit 1 on FAIL. Write only unique `verification/<UUID>/` and locked `backups/verification-<UUID>/` keys. Verify real SigV4, hex payload and base64 SHA-256 on PUT/HEAD/full GET (including bad-checksum refusal), one-key pagination, lock overwrite/delete denials and optional analytics (whole-month backfill repeated on one in-memory cache while it grows). Clean up unlocked probes and leave the locked probe. Conditional DELETE is informational because checker exclusion uses leases. Inspect actual 35/40-day lock durations and drilled-copy lock separately.

### Mock stage and production gates (#316)

Adapter tests use local fakes. Before production verify provider pagination, retention, analytics query/schema/permissions (including actionType grouping), DO lifecycle and Free CPU/subrequest budgets in an approved real environment. Require SigV4, checksum and Bucket Lock denial checks, and confirm enforcement during the 35/40-day lock windows. [Activation gate](#operator-runbook-and-production-hold-316)

### Disposable restore drill

```sh
node scripts/restore-drill.ts /private/backups/fukulow-EXAMPLE.dump
```

Use trusted archives (they execute SQL). Size disposable tmpfs or arrange larger disposable capacity. Never mount existing data. Random `fukulow-restore-drill-*` runs without network, ports, mounts, Compose or production URL. After final-server readiness, check archive, restore with `--exit-on-error --single-transaction --no-owner --no-acl` to validate constraints, end all Sessions, then run bundled `pg_amcheck --install-missing --heapallindexed`. Any failure fails the drill. Cleanup removes container and anonymous volumes in `finally`. After interruption inspect/remove only the exact drill container. Never prune globally.

Drill monthly and after schema/image/backup/procedure changes. Privately record size, image/version, counts, time, resources and results.

### Production recovery (maintainer-operated)

Run each recovery command after its predecessor succeeds. Keep stderr private.

1. Retrieve a trusted drilled final, verify off-VPS hash and select matching code. Declare maintenance, stop **all** app instances/writers (`docker compose -f compose.yml stop app`) to disconnect WebSockets, and close ingress separately. HTTP maintenance alone cannot stop writes. Preserve the database and take an incident backup if readable. Never use `compose down -v`, `pg_restore --clean` or overwrite the only database.
2. Use a fresh incident database on production PostgreSQL 18 and replace all example names. If `createdb` finds an existing DB, stop and investigate.

   ```sh
   docker compose -f compose.yml exec -T db createdb -U fukulow -O fukulow fukulow_restore_20261111
   docker compose -f compose.yml exec -T db pg_restore --list < /srv/fukulow-backups/fukulow-EXAMPLE.dump > /dev/null
   docker compose -f compose.yml exec -T db pg_restore -U fukulow -d fukulow_restore_20261111 --exit-on-error --single-transaction --no-owner --no-acl < /srv/fukulow-backups/fukulow-EXAMPLE.dump
   ```

3. **Restore revives ended Sessions and old permissions. End every Account Session and reconcile all post-capture permission changes before reopening.** Keep writers stopped. Auth SQL deletes Sessions across Accounts/Organizations transactionally with bounded waits and an empty-table assertion, without live signals. On failure stay stopped. Verify zero rows and require fresh Sign in. Single-Session API/cookie/expired-Session clearing is insufficient.

   ```sh
   docker compose -f compose.yml exec -T db psql -X -U fukulow -d fukulow_restore_20261111 -v ON_ERROR_STOP=1 < server/src/auth/end-all-sessions.sql
   docker compose -f compose.yml exec -T db psql -X -U fukulow -d fukulow_restore_20261111 -v ON_ERROR_STOP=1 -Atc 'SELECT count(*) FROM public.account_sessions'
   ```

   Session revocation leaves permissions unchanged. Reconcile deactivation/reactivation, Organization Memberships, all Roles, private grants/removals and Membership revisions against incident records. Apply reviewed Organization-scoped corrections without blindly reactivating/copying grants. For unknown changes close affected access pending maintainer resolution.
4. Before the database-name switch, compare the versions and checksums in `public._sqlx_migrations` against the matching release’s migrations and verify all rows have `success=true`. Compare Organization/Account/Member/Channel/Message counts with records. Verify public/private history and attribution, watermark coverage (matching release; #620 uses `verify-sql`), all constraints validated and indexes valid. Run the drill’s `pg_amcheck`, then `ANALYZE`. Resolve failures before switch. Checks cannot recover post-capture writes.
5. Keep app stopped, confirm names and connect through `docker compose -f compose.yml exec -T db psql -X -U fukulow -d postgres -v ON_ERROR_STOP=1`. Block and terminate original connections, then rename. Run each statement outside a transaction.

   ```sql
   ALTER DATABASE fukulow WITH ALLOW_CONNECTIONS false;
   SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'fukulow' AND pid <> pg_backend_pid();
   ALTER DATABASE fukulow RENAME TO fukulow_before_restore_20261111;
   ALTER DATABASE fukulow_restore_20261111 RENAME TO fukulow;
   ```

   Confirm the new DB is connectable and original closed. On failure inspect names/state and stay stopped without dropping/overwriting. To revert, stop writers, preserve both, rename deliberately, enable only the chosen DB and repeat Session/permission corrections for either copy. Keep the incident copy until maintainer acceptance.
6. After switching names, reapply the app role/password and grants omitted by `--no-acl` with the matching release (`docker compose -f compose.yml run --rm migrate roles`), using private `POSTGRES_APP_PASSWORD` and no role passwords from SQL. Before starting app or reopening traffic, run matching migrations if required and rotate every restored Organization with `docker compose -f compose.yml run --rm --no-deps --entrypoint fukulow-server migrate rotate-history-generation --all`. Use an Organization UUID instead for a scoped destructive/incompatible replacement. Rotate even if restored counters exceed old cursors. Keep writers stopped on failure. With ingress closed, start matching app (`docker compose -f compose.yml up -d --no-deps app`). Check startup/migrations, liveness, fresh Sign in, old cookie/bearer rejection, Organization isolation and private denial. From a fresh browser check authorized history, send/retry and live delivery. Reopen after maintainer accepts permissions/checks, then take and drill a new backup.
7. Rehearse C8 in isolation with writes paused. Hold a cursor N newer than the backup. Restore and reconnect below N, then verify `subscribed.caught_up_seq=K` below the sent `after_seq=N`, window/cursor discard, unsubscribe, latest bootstrap and live delivery without stale collisions. Unknown sends keep `client_message_id`. Clamp never auto-resends. Use fresh Sign in/history in production and never admit revived Sessions. Also rehearse rotation when restored counters exceed the old cursor. Old-generation subscribe returns `history_generation_changed`, all held Channels reset, pending-send keys survive and bootstrap uses the explicit event watermark even with no visible Messages. Run the server/web recovery suites and Compose generation E2E. [Server](../invariants/realtime.md) · [Client and shared fixtures](../invariants/sync.md)

### Recovery window

RPO target 24 h (#296) and loss estimates use capture time of the newest accessible, verified off-VPS snapshot. Job start, copy and verification times do not count. Later writes may be lost. There is no RPO guarantee or RTO target. Daily gaps include interval plus dump/copy lag and grow on failures or loss of VPS-only copies. Daily backup/copy/hash and alerts on failure or capture age ≥24 h remain mock only under #316. WAL archiving/PITR wait until after first dogfooding (#285). Measure representative recovery hardware before estimating downtime.

Initial drill conditions, result and timing limits: [measurements: backup restore drill](../measurements.md#backup-restore-drill-198-c).
