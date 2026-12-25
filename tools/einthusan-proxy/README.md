# Einthusan addon proxy

Puts the Einthusan Stremio/Nuvio addon behind your own VPS so it opens from
networks where `einthusan.asaddon.com` is blocked.

## Deploy (Dokploy or any Docker host)

1. Create a Docker Compose app pointing at this folder (`tools/einthusan-proxy`).
2. Give it a domain, for example `einthusan.yourdomain.com`, with HTTPS.
3. Deploy, then open `https://einthusan.yourdomain.com/healthz`. It should say `ok`.

## Install in Nuvio / Stremio

Take the original addon URL and swap the host:

```
https://einthusan.asaddon.com/t0-free-rpdb/tamil,telugu/manifest.json
→ https://einthusan.yourdomain.com/t0-free-rpdb/tamil,telugu/manifest.json
```

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `UPSTREAM` | `https://einthusan.asaddon.com` | Addon to proxy |
| `PORT` | `8080` | Listen port |
| `PUBLIC_URL` | from request headers | Your public URL, used when rewriting links |
| `TIMEOUT_MS` | `30000` | Upstream timeout |

Only the addon's own pages (manifest, catalogs, streams) pass through the
proxy. If the video host itself is blocked on your network, the player still
needs DNS or VPN access to it.
