# Layer 3 Network Egress & Exposure Rules (Platform Owner Reference)

> **Note:** Layer 3 firewall rules are applied by the platform owner on the host at deploy time. This repo does **not** run `iptables`, `nftables`, `ufw`, or deploy scripts.

---

## 1. Why `DOCKER-USER` Is Required (Not UFW)

On Linux hosts running Docker, Docker inserts NAT/forwarding rules directly into `iptables`/`nftables` that bypass `UFW` input/forward defaults for Docker-published ports and container-routed egress.
All host-level egress restrictions for the `fetch-service` bridge network **must** be inserted at the top of the `DOCKER-USER` chain (which Docker evaluates before its own `DOCKER` chain).

---

## 2. Egress Blocklist for `fetch-service` Containers

The `app` container only needs outbound TCP `80`/`443` to public Internet hosts (plus internal bridge traffic to its own `postgres` container). Block outbound traffic from the `fetch-service` container subnet (`$FETCH_NET`, e.g. `172.22.0.0/16`) to:

1. **RFC1918 private networks:** `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`
2. **CGNAT / Tailscale / Tailnet:** `100.64.0.0/10`
3. **Link-local & cloud instance metadata:** `169.254.0.0/16`
4. **Loopback, reserved, benchmarking, multicast:** `127.0.0.0/8`, `0.0.0.0/8`, `192.0.0.0/24`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`
5. **IPv6 private, link-local, NAT64, 6to4:** `::1/128`, `fc00::/7`, `fe80::/10`, `64:ff9b::/96`, `2002::/16`, `ff00::/8`
6. **Other Docker / Coolify bridge networks** on the host (allow only the dedicated `fetch-service` bridge to reach its paired `postgres` container on `5432`, drop all other RFC1918/Docker bridges).

### Example `iptables` (`DOCKER-USER`) template for the platform owner

```sh
# Replace br-<id> with the Docker bridge interface of fetch-service_default
# and 172.22.0.2 with the fetch-service postgres container IP (or allow ESTABLISHED,RELATED first).

iptables -I DOCKER-USER 1 -i br-fetch -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
# Allow app -> its own postgres container only
iptables -I DOCKER-USER 2 -i br-fetch -d <POSTGRES_CONTAINER_IP> -p tcp --dport 5432 -j RETURN

# Drop private, CGNAT/tailnet, metadata, loopback, multicast, reserved ranges
for CIDR in \
  0.0.0.0/8 \
  10.0.0.0/8 \
  100.64.0.0/10 \
  127.0.0.0/8 \
  169.254.0.0/16 \
  172.16.0.0/12 \
  192.0.0.0/24 \
  192.168.0.0/16 \
  198.18.0.0/15 \
  224.0.0.0/4 \
  240.0.0.0/4
do
  iptables -I DOCKER-USER 3 -i br-fetch -d "$CIDR" -j DROP
done

# IPv6 egress blocks (ip6tables)
for CIDR6 in ::1/128 fc00::/7 fe80::/10 64:ff9b::/96 2002::/16 ff00::/8; do
  ip6tables -I DOCKER-USER 1 -i br-fetch -d "$CIDR6" -j DROP
done
```

*(Also persist rules via `iptables-persistent` / `netfilter-persistent` or systemd unit on the host so reboots do not drop `DOCKER-USER`.)*

---

## 3. Reverse Proxy & `/metrics` Exposure Rule

- Bind the service to `127.0.0.1:3000` (or internal private VPC/tailnet interface only).
- **Never expose `GET /metrics` through any public reverse proxy / ingress.** Even though `GET /metrics` requires `Authorization: Bearer <METRICS_TOKEN>`, `/metrics` is an internal Prometheus scrape endpoint and must be blocked (`403`/`404`) at the public edge proxy, reachable only from internal monitoring over loopback or private network.

---

## 4. Deploy & Migration Order

- Always run the owner-privileged `migrate` step **before** starting or rolling `app` (`docker compose --profile migrate build migrate`, then `docker compose --profile migrate run --rm migrate`; the build is needed because `run` reuses a stale `migrate` image and would skip a new migration file), never passing `MIGRATION_DATABASE_URL` to `app`.
- **Production uses `docker-compose.yml` only — NEVER pass `-f docker-compose.dev.yml` in production.** (`docker-compose.dev.yml` binds Postgres to host loopback `127.0.0.1:15432` strictly for local host testing/demos; production `docker-compose.yml` publishes zero database ports.)
- `app` connects strictly as unprivileged runtime roles (`fetch_app` / `signals_ro`) and refuses to boot if the expected latest schema migration in `"fetch".schema_migrations` (`013_funding_rounds_root_identity.sql`) has not been applied.
- Optional P32 internal ops alerts permit HTTPS egress strictly to `https://hooks.slack.com` from `p32-scheduler` only when `SLACK_ALERT_WEBHOOK_URL` is configured (`5s` timeout, operator-only alert). Plain `docker compose up` does not start `p32-scheduler` (`profiles: ["scheduler"]`, `P32_SCHEDULER_ENABLED=false` default).
