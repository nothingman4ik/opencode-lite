# opencode-lite

OpenCode CLI (engine 2.2.5) for Linux x64, with a rotating HTTP proxy pool baked in.
Everything else in this repository is the upstream OpenCode / OpenCode Infinite tree.

- Binary: [`releases/latest`](https://github.com/nothingman4ik/opencode-lite/releases)
- Platform: `linux-x64` (glibc — Debian/Ubuntu, **not** Alpine/musl)
- Web UI is not embedded (`--skip-web-ui`)

## Install

```bash
curl -L -o /usr/local/bin/opencode \
  https://github.com/nothingman4ik/opencode-lite/releases/download/v2.2.5-lite/opencode
chmod +x /usr/local/bin/opencode
opencode --version
```

Runtime packages the agent shell tools expect:

```bash
apt update && apt install -y curl git ripgrep ca-certificates
```

## What is patched

Two files differ from upstream: `opencode-app/packages/cli/src/proxy-rotate.ts` and its
first-position import in `opencode-app/packages/cli/src/index.ts`.

`proxy-rotate.ts` replaces `globalThis.fetch` before any Effect layer captures
`FetchHttpClient.Fetch`, so **every** outbound engine request goes through the pool.
When a response body carries `FreeUsageLimitError`, that exit is burned and the request is
replayed on the next one. Burned exits stay burned for 24 h in a state file, so a restart
does not walk back onto a dead IP.

## Proxy pool

By default the wrapper reads **every file** in `/var/www/proxy` and rescans the directory
every 30 seconds. One proxy per line, `#` starts a comment:

```bash
mkdir -p /var/www/proxy
cat > /var/www/proxy/main.txt <<'EOF'
# http://user:pass@host:port
http://user:pass@10.0.0.1:8080
http://user:pass@10.0.0.2:8080
EOF
```

Drop another file in later (`buy.txt`, `rotating.txt` — anything) and it is picked up on the
next scan without a restart. `OPENCODE_PROXIES_FILE` overrides the directory and reads a
single file instead.

Only HTTP/HTTPS proxies work: Bun's `fetch` rejects `socks5://` with
`UnsupportedProxyProtocol` before a packet leaves the box. SOCKS entries are skipped with a
one-line note on stderr rather than silently vanishing.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_PROXY_POOL` | `/var/www/proxy` | directory of proxy files |
| `OPENCODE_PROXIES_FILE` | — | single file, wins over the pool dir |
| `OPENCODE_PROXIES` | — | inline list, comma/space/newline separated |
| `OPENCODE_PROXY_MODE` | `sticky` | `sticky` = one exit per process; `request` = fresh exit per call |
| `OPENCODE_PROXY_TRIES` | `3` | distinct exits tried per request |
| `OPENCODE_PROXY_TTL_MS` | `86400000` | how long a burned exit stays burned |
| `OPENCODE_PROXY_STATE` | `$XDG_STATE_HOME/opencode/proxy-state.json` | burn list + cursor |
| `OPENCODE_PROXY_SKIP` | — | extra hosts to send direct |
| `OPENCODE_PROXY_QUIET` | — | `1` silences the `[proxy]` lines |
| `OPENCODE_INFINITE_FREE_RETRY` | — | `1` retries the step in the same session instead of stopping |

**`sticky` vs `request`:** sticky is right for a single interactive chat — one exit, no
network hopping mid-conversation. When one `opencode serve` is driving several agents,
use `request`: each LLM call takes the next exit from the pool, so no single address burns
first.

## Run

```bash
OPENCODE_PROXY_MODE=request \
OPENCODE_INFINITE_FREE_RETRY=1 \
opencode serve --hostname 127.0.0.1 --port 4096
```

On a 1 GB box use **one `serve` process**, not one `opencode run` per agent — each process
carries its own Bun runtime. Add swap before running several agents:

```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
sysctl -w vm.swappiness=20
```

`systemd` ceiling so a runaway session cannot OOM the box:

```ini
MemoryMax=800M
MemorySwapMax=1G
Restart=always
```

## Build

`.github/workflows/build.yml` builds on `ubuntu-latest` and publishes the release asset.
Local builds on Windows pull native binaries for every platform and can consume ~10 GB;
the CI runner does not.

```bash
gh workflow run build-linux --repo nothingman4ik/opencode-lite --ref main
```

## License

MIT, inherited from OpenCode.
