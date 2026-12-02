/**
 * Proxy rotation for the CLI.
 *
 * Ported from the PROXY mode of `crates/infinite-core/src/engine/tor_proxy.rs`.
 * Everything that applies at the HTTP layer is kept 1:1 with the Rust engine:
 *   - constants (POOL_TARGET 30, POOL_TTL_MS 10m, REFILL_MAX 60, REFILL_DEADLINE_MS 25s,
 *     BURNED_MAX 200, BURNED_FORGET_MS 24h, REFILL_PARALLEL 40)
 *   - `pool` of live exits with TTL, filled by `refillPool()` in batches
 *   - `proxy_works()` probe on https://opencode.ai, 2 s for public lists / 8 s for a custom list
 *   - `exit_ip()` probe on the Cloudflare trace endpoint (`ip=` field)
 *   - burn by IP via `proxy_key()`, never by full URL
 *   - bulk 24 h forget window via `burnedAt`
 *   - "all custom proxies burned → unburn the whole custom list" recovery
 *   - three public proxy sources identical to `LISTS` in `engine/mod.rs`
 *   - limit classification: burn only on IP-tied limits (free/go/chatgpt usage),
 *     never on rate-limit or workspace budget (changing IP won't move them)
 *
 * WARP, Tor, SOCKS bridges and the Mullvad/Windscribe CLI clients stay out
 * of scope — those spawn processes and bind local listeners; the Lite CLI
 * only patches `globalThis.fetch`.
 *
 * Imported as the first module of `src/index.ts` so the wrapper is installed
 * before any Effect layer captures `FetchHttpClient.Fetch`.
 *
 * Config
 *   OPENCODE_PROXIES          inline list (comma, space or newline separated)
 *   OPENCODE_PROXIES_FILE     one proxy per line, `#` comments — wins over pool dir
 *   OPENCODE_PROXY_POOL       pool directory (default /var/www/proxy), rescanned on refill
 *   OPENCODE_PROXY_LISTS      comma-separated public list URLs; defaults to the same
 *                             three URLs infinite-core uses
 *   OPENCODE_PROXY_PUBLIC     set to 1 to also fetch public lists when a custom list is set
 *   OPENCODE_PROXY_MODE       sticky (default) | request — request takes a fresh exit per call
 *   OPENCODE_PROXY_TRIES      distinct exits per request (default 3)
 *   OPENCODE_PROXY_TTL_MS     burn-window; bulk forget on reaching it (default 24 h)
 *   OPENCODE_PROXY_STATE      state file path (default $XDG_STATE_HOME/opencode/proxy-state.json)
 *   OPENCODE_PROXY_SKIP       extra hosts to send direct, comma separated
 *   OPENCODE_PROXY_QUIET      set to 1 to silence rotation lines on stderr
 *   OPENCODE_PROXY_PROBE_TARGET  opencode-side probe URL (default https://opencode.ai)
 *   OPENCODE_PROXY_PROBE_TRACE   exit-IP trace URL (default Cloudflare cdn-cgi/trace)
 *   OPENCODE_PROXY_PROBE         "0" disables the account-level spawn probe below
 *   OPENCODE_PROXY_PROBE_MODEL   model used by the account-level probe
 *                                (default opencode/deepseek-v4.1-flash-free)
 *   OPENCODE_PROXY_PROBE_TIMEOUT_MS  per-probe spawn timeout (default 60 000)
 *   OPENCODE_PROXY_PROBE_ROUNDS  how many fresh exits to probe before giving up
 *                                (default 5)
 *   OPENCODE_PROXY_PROBE_DISABLE internal recursion guard; set by a spawned
 *                                probe child so it does not probe its own probe.
 *   OPENCODE_INFINITE_AUTO_RESET "1" to auto-archive auth.json when every
 *                                probe round comes back `limit` (the account
 *                                is exhausted on every reachable exit).
 *                                Mirrors the desktop "Reset Limit" button.
 *   OPENCODE_INFINITE_AUTH_FILE  override for the auth.json path
 *                                (default $XDG_DATA_HOME/opencode/auth.json)
 *   OPENCODE_INFINITE_BACKUP_DIR override for the archive directory
 *                                (default $XDG_STATE_HOME/opencode/backup/auth)
 *   OPENCODE_INFINITE_KEEP_BACKUPS  how many archived auth.json copies to keep
 *                                    (default 5, matches desktop `KEEP_BACKUPS`)
 *
 * Bun sends a proxy per request: `fetch(url, { proxy })`. That is the whole
 * mechanism; nothing here depends on VPN clients, tunnels or a Rust sidecar.
 *
 * Account-level probe (ported from engine/probe.rs `probe_cli` + `hunt_chain`)
 * -------------------------------------------------------------------------
 * The rotator alone covers IP-tied free-tier limits. Account-tied limits
 * (same OpenCode Zen auth on a new IP still refusing) look identical to
 * IP-tied ones from inside a single `fetch` wrapper, so after a burn we
 * spawn the host CLI on a fresh exit, archived and standalone (`opencode run
 * --standalone --archived -m <model> "pong"`), and read its stdout: "pong"
 * means the new exit+account pair still has free messages, "free usage
 * limit" means this exit is also account-exhausted, anything else means a
 * transport/config failure. Mirrors `probe_cli` in `crates/infinite-core/
 * src/engine/probe.rs`. The probe child inherits `OPENCODE_PROXY_PROBE_DISABLE=1`
 * so it never recurses into its own probe loop.
 */

import { spawn } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { connect as tcpConnect, createServer as createNetServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

// --- constants, 1:1 with infinite-core -----------------------------------
const POOL_TARGET = 30
const POOL_TTL_MS = 10 * 60_000
const REFILL_MAX = 60
const REFILL_DEADLINE_MS = 25_000
const REFILL_PARALLEL = 40
const BURNED_MAX = 200
const BURNED_FORGET_MS = number("OPENCODE_PROXY_TTL_MS", 24 * 60 * 60 * 1000)
const TRACE = process.env.OPENCODE_PROXY_PROBE_TRACE ?? "https://www.cloudflare.com/cdn-cgi/trace"
const PROBE_TARGET = process.env.OPENCODE_PROXY_PROBE_TARGET ?? "https://opencode.ai"
const LISTS = [
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
]

const TRIES = Math.max(1, number("OPENCODE_PROXY_TRIES", 3))
const QUIET = process.env.OPENCODE_PROXY_QUIET === "1"
const REQUEST_MODE = (process.env.OPENCODE_PROXY_MODE ?? "sticky").toLowerCase() === "request"
const PUBLIC_WITH_CUSTOM = process.env.OPENCODE_PROXY_PUBLIC === "1"
/** Where the pool lives on a server; read only when the env does not name one. */
const DEFAULT_POOL_DIR = process.env.OPENCODE_PROXY_POOL ?? "/var/www/proxy"

// --- account-level probe (engine/probe.rs `probe_cli`) -------------------
const PROBE_ENABLED = process.env.OPENCODE_PROXY_PROBE !== "0" && process.env.OPENCODE_PROXY_PROBE_DISABLE !== "1"
const PROBE_MODEL = process.env.OPENCODE_PROXY_PROBE_MODEL ?? "opencode/deepseek-v4.1-flash-free"
const PROBE_TIMEOUT_MS = number("OPENCODE_PROXY_PROBE_TIMEOUT_MS", 60_000)
const PROBE_ROUNDS = Math.max(1, number("OPENCODE_PROXY_PROBE_ROUNDS", 5))
const PROBE_PROMPT = "Reply with exactly the word: pong"

// --- mid-stream limit sniffer (watch.rs SSE detection, one-shot equivalent) --
// The desktop catches a free limit on the sidecar's `/api/event` stream
// (`session.step.failed` / `session.error` with `error.type == provider.free-limit`,
// see watch.rs). A one-shot `opencode run` has no sidecar, but the provider's own
// streamed HTTP response passes through this wrapper carrying the same markers
// (FreeUsageLimitError etc.) at status 200 — which `classifyResponse` never reads.
// Sniffing that stream and burning the exit is the one-shot equivalent of the
// desktop watcher's background swap, so the next run rotates off the dead exit.
const SNIFF_ENABLED = process.env.OPENCODE_PROXY_SNIFF !== "0"

// --- local proxy gate (port of proxyGate/proxy_env in infinite.ts) -----------
// The real routing mechanism from infinite-core. opencode's model inference does
// NOT go through globalThis.fetch (the AI executor captures its own fetch via
// Effect's FetchHttpClient), so a fetch monkeypatch never sees it. infinite-core
// instead points HTTP_PROXY/HTTPS_PROXY at a local CONNECT-forwarding gate and
// lets the runtime's own proxy support route every request — inference included.
// This gate forwards each CONNECT to a rotating upstream picked from the pool,
// injecting Proxy-Authorization, exactly like proxyGate() + withProxyAuth().
const GATE_ENABLED = process.env.OPENCODE_PROXY_GATE !== "0"
const GATE_PORT = number("OPENCODE_PROXY_GATE_PORT", 18120)

// --- "Reset Limit" port (engine/mod.rs `archive_auth` + `restore_session`) ---
// When no credential is attached, `packages/core/src/plugin/provider/opencode.ts`
// flips the OpenCode provider to `apiKey: "public"` — the anonymous free tier,
// which is rate-limited by IP instead of by account. Archiving auth.json is
// how the desktop's "Reset Limit" button forces this flip (then it hunts a
// fresh IP). Here we expose the same archive + restore, and auto-trigger
// `archiveAuth` once per invocation when every probe round still comes back
// `limit` — proof that the account is capped on every reachable IP.
const AUTO_RESET_ENABLED = process.env.OPENCODE_INFINITE_AUTO_RESET === "1"
const AUTH_FILE =
  process.env.OPENCODE_INFINITE_AUTH_FILE ??
  path.join(process.env.XDG_DATA_HOME ?? path.join(homedir(), ".local", "share"), "opencode", "auth.json")
const BACKUP_DIR =
  process.env.OPENCODE_INFINITE_BACKUP_DIR ??
  path.join(process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"), "opencode", "backup", "auth")
const KEEP_BACKUPS = Math.max(1, number("OPENCODE_INFINITE_KEEP_BACKUPS", 5))

// --- limit classification ------------------------------------------------
//
// Mirrors packages/core/src/session/to-session-error.ts. The classifier
// decides whether the exit IP is the thing to burn or whether the limit
// is temporal/workspace-wide (don't burn — same exit would still be fine
// once the window moves).
//
// IP-tied: changing the exit clears the limit immediately.
const BURN_MARKERS = [
  "FreeUsageLimitError",
  "free_usage_limit_exceeded",
  "GoUsageLimitError",
  "subscription_sharing_usage_limit_exceeded",
  "provider.free-limit",
  "provider.go-limit",
  "provider.chatgpt-limit",
]
// Not IP-tied: a new exit would still refuse.
const NOBURN_MARKERS = [
  "BudgetLimitError",
  "provider.budget-limit",
  "provider.rate-limit",
]

const loopback = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"])
const extraSkip = new Set(
  (process.env.OPENCODE_PROXY_SKIP ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean),
)

type State = {
  cursor: number
  /** Bare exit IPs (as returned by proxy_key) that have carried a free limit. */
  burned: string[]
  /** Unix ms when the first entry was added to `burned`; triggers the 24 h bulk clear. */
  burnedAt: number
  /** Full proxy URL → ts it was added to the live pool. */
  pool: Record<string, number>
}
type Shot = { url: string; init: Record<string, unknown> }

const statePath = () =>
  process.env.OPENCODE_PROXY_STATE ??
  path.join(process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"), "opencode", "proxy-state.json")

const original = globalThis.fetch

let state: State | undefined
let sticky: string | undefined
let customCache: { list: string[]; at: number } | undefined
let refillGate: Promise<void> | undefined

// --- small helpers -------------------------------------------------------

function number(key: string, fallback: number) {
  const value = Number(process.env[key])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function note(line: string) {
  if (QUIET) return
  process.stderr.write(`\x1b[2m[proxy] ${line}\x1b[0m\n`)
}

function mask(proxy: string) {
  try {
    const url = new URL(proxy)
    const auth = url.username ? `${url.username}:***@` : ""
    return `${url.protocol}//${auth}${url.host}`
  } catch {
    return "proxy"
  }
}

function shuffle<T>(list: T[]): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[list[i], list[j]] = [list[j]!, list[i]!]
  }
  return list
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function aborted(error: unknown) {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
}

function reason(error: unknown) {
  if (error instanceof Error) return error.message.slice(0, 120)
  return String(error).slice(0, 120)
}

// --- parsing: from_colons + normalize_proxy (1:1 with engine/mod.rs) -----

/**
 * Accepts the `ip:port:user:pass` shape public lists use and rewrites it
 * as `user:pass@ip:port`. Mirrors `from_colons` in `engine/mod.rs`.
 */
function fromColons(text: string): string {
  const first = text.indexOf(":")
  if (first < 0) return text
  const second = text.indexOf(":", first + 1)
  if (second < 0) return text
  const third = text.indexOf(":", second + 1)
  if (third < 0) return text
  const host = text.slice(0, first)
  const port = text.slice(first + 1, second)
  const user = text.slice(second + 1, third)
  const pass = text.slice(third + 1)
  if (!host || host.includes("/") || host.includes("@") || /\s/.test(host)) return text
  if (port.length < 1 || port.length > 5 || !/^\d+$/.test(port)) return text
  if (!user || /\s/.test(user)) return text
  if (!pass || /\s/.test(pass)) return text
  return `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`
}

function normalizeProxy(value: string): string | undefined {
  const text = fromColons(value.trim())
  if (!text) return undefined
  const schemeMatch = text.match(/^([a-z][a-z0-9+.-]*):\/\//i)
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase()
    if (scheme !== "http" && scheme !== "https") {
      // Bun's fetch speaks HTTP CONNECT only: a socks:// entry rejects with
      // UnsupportedProxyProtocol before a packet leaves the box.
      if (scheme.startsWith("socks")) note(`skipping ${mask(text)}: Bun fetch needs an http(s) proxy`)
      return undefined
    }
  }
  const check = text.endsWith("/") ? text.slice(0, -1) : text
  const lastColon = check.lastIndexOf(":")
  if (lastColon < 0) return undefined
  const portPart = check.slice(lastColon + 1)
  if (!portPart || portPart.length > 5 || !/^\d+$/.test(portPart)) return undefined
  const full = schemeMatch ? text : `http://${text}`
  try {
    const url = new URL(full)
    if (!url.hostname) return undefined
    return full
  } catch {
    return undefined
  }
}

/**
 * Extract the burn-key for a proxy URL: the bare IPv4 when present, so one
 * exit with several auth triples is one burn, same as the Rust engine.
 */
function proxyKey(proxy: string): string {
  const schemeIdx = proxy.indexOf("://")
  const afterScheme = schemeIdx >= 0 ? proxy.slice(schemeIdx + 3) : proxy
  const atIdx = afterScheme.lastIndexOf("@")
  const afterAuth = atIdx >= 0 ? afterScheme.slice(atIdx + 1) : afterScheme
  const host = afterAuth.split(":")[0] ?? ""
  if (host && /^[\d.]+$/.test(host)) return host
  return proxy
}

// --- state persistence ---------------------------------------------------

function load(): State {
  if (state) {
    bulkForget(state)
    return state
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath(), "utf8")) as Partial<State>
    const migratedBurned: string[] = Array.isArray(parsed.burned)
      ? (parsed.burned as string[])
      : // Previous schema was `burned: Record<url, ts>`; migrate URL keys to IP keys.
        Object.keys((parsed as unknown as { burned?: Record<string, number> }).burned ?? {}).map(proxyKey)
    state = {
      cursor: typeof parsed.cursor === "number" ? parsed.cursor : 0,
      burned: migratedBurned,
      burnedAt: typeof parsed.burnedAt === "number" ? parsed.burnedAt : migratedBurned.length ? Date.now() : 0,
      pool: parsed.pool && typeof parsed.pool === "object" ? (parsed.pool as Record<string, number>) : {},
    }
  } catch {
    state = { cursor: 0, burned: [], burnedAt: 0, pool: {} }
  }
  bulkForget(state)
  return state
}

/** 1:1 with `load_saved` bulk forget: 24 h after `burnedAt` → clear the whole list. */
function bulkForget(current: State) {
  if (current.burnedAt > 0 && Date.now() - current.burnedAt > BURNED_FORGET_MS) {
    current.burned = []
    current.burnedAt = 0
    save(current)
  }
}

/** Write-then-rename so a killed process never leaves half a JSON file behind. */
function save(next: State) {
  state = next
  const file = statePath()
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const body = JSON.stringify({ cursor: next.cursor, burned: next.burned, burnedAt: next.burnedAt, pool: next.pool })
    writeFileSync(`${file}.${process.pid}.tmp`, body)
    renameSync(`${file}.${process.pid}.tmp`, file)
  } catch {
    // A read-only home is not a reason to stop rotating in memory.
  }
}

// --- sources: custom list + public lists ---------------------------------

function poolSources(): string[] {
  const explicit = process.env.OPENCODE_PROXIES_FILE
  if (explicit) return [explicit]
  try {
    return readdirSync(DEFAULT_POOL_DIR)
      .filter((name) => !name.startsWith("."))
      .map((name) => path.join(DEFAULT_POOL_DIR, name))
      .filter((file) => statSync(file).isFile())
      .toSorted()
  } catch {
    return []
  }
}

function customList(): string[] {
  if (customCache && Date.now() - customCache.at < 30_000) return customCache.list
  const inline = (process.env.OPENCODE_PROXIES ?? "").split(/[,\s]+/)
  const fromFiles = poolSources().flatMap((file) => {
    try {
      return readFileSync(file, "utf8").split(/\r?\n/)
    } catch {
      return []
    }
  })
  const list = [...inline, ...fromFiles]
    .map((entry) => entry.trim())
    .filter((entry) => entry && !entry.startsWith("#"))
    .map(normalizeProxy)
    .filter((entry): entry is string => Boolean(entry))
    .filter((entry, index, all) => all.indexOf(entry) === index)
  customCache = { list, at: Date.now() }
  if (list.length) note(`${list.length} custom exits in the pool`)
  return list
}

function hasCustomList(): boolean {
  return customList().length > 0
}

async function fetchList(url: string): Promise<string> {
  try {
    const response = await original(url, { signal: AbortSignal.timeout(10_000) } as RequestInit)
    if (!response.ok) return ""
    const text = await response.text()
    if (!text || text.length > 2_000_000) return ""
    return text
  } catch {
    return ""
  }
}

function hasIpPort(text: string): boolean {
  return text.split(/\s+/).some((tok) => {
    const bare = tok.startsWith("http://") ? tok.slice(7) : tok
    const [a, b] = bare.split(":")
    if (!a || !b) return false
    const octets = a.split(".")
    if (octets.length !== 4) return false
    if (octets.some((o) => !o || o.length > 3 || !/^\d+$/.test(o))) return false
    if (b.length < 2 || b.length > 5 || !/^\d+$/.test(b)) return false
    return true
  })
}

async function anyList(): Promise<string> {
  const envUrls = (process.env.OPENCODE_PROXY_LISTS ?? "")
    .split(/[,\s]+/)
    .filter(Boolean)
  const sources = envUrls.length ? envUrls : LISTS
  for (const u of sources) {
    const text = await fetchList(u)
    if (text && hasIpPort(text)) return text
  }
  return ""
}

async function freeProxies(): Promise<string[]> {
  const text = await anyList()
  if (!text) return []
  return text
    .split(/\s+/)
    .map((l) => (l.startsWith("http://") ? l.slice(7) : l))
    .filter((l) => {
      const [a, b] = l.split(":")
      return Boolean(a && b && /^[\d.]+$/.test(a) && /^\d+$/.test(b))
    })
    .map((l) => `http://${l}`)
}

async function sources(): Promise<string[]> {
  const own = customList()
  if (own.length && !PUBLIC_WITH_CUSTOM) return own
  const free = await freeProxies()
  if (!own.length) return free
  // custom first, public after as backup, deduped
  return [...own, ...free].filter((p, i, a) => a.indexOf(p) === i)
}

// --- probes: proxy_works (opencode.ai) + exit_ip (cloudflare trace) ------

/**
 * HEAD-style probe: a plain reachability check. 2 s for public lists so a
 * dead proxy is dropped fast; 8 s for a paid custom list to tolerate slow
 * residential exits. Mirrors `proxy_works` in `engine/tor_proxy.rs`.
 */
async function proxyWorks(proxy: string): Promise<boolean> {
  const timeoutMs = hasCustomList() ? 8_000 : 2_000
  try {
    const response = await original(PROBE_TARGET, {
      method: "HEAD",
      proxy: { url: proxy, respectNoProxy: false },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    } as RequestInit)
    return response.status >= 200 && response.status < 400
  } catch {
    return false
  }
}

/** Reads the `ip=` field from the Cloudflare trace. If it does not come back,
 *  the exit is useless even if `proxy_works` said yes, so we drop it. */
async function exitIp(proxy: string): Promise<string | undefined> {
  try {
    const response = await original(TRACE, {
      proxy: { url: proxy, respectNoProxy: false },
      signal: AbortSignal.timeout(12_000),
    } as RequestInit)
    if (!response.ok) return undefined
    const text = await response.text()
    const match = /^ip=(.+)$/m.exec(text)
    const ip = match?.[1]?.trim()
    return ip || undefined
  } catch {
    return undefined
  }
}

// --- pool + burn ---------------------------------------------------------

function poolLive(): string[] {
  const now = Date.now()
  const current = load()
  const alive: string[] = []
  const trimmed: Record<string, number> = {}
  let changed = false
  for (const [url, at] of Object.entries(current.pool)) {
    if (now - at < POOL_TTL_MS) {
      alive.push(url)
      trimmed[url] = at
    } else {
      changed = true
    }
  }
  if (changed) save({ ...current, pool: trimmed })
  return alive
}

function isBurned(key: string): boolean {
  if (!key) return false
  return load().burned.includes(key)
}

function burn(proxy: string, why: string) {
  const key = proxyKey(proxy)
  if (!key) return
  const current = load()
  const burnedAt = current.burnedAt === 0 ? Date.now() : current.burnedAt
  const next = current.burned.filter((e) => e !== key)
  next.push(key)
  if (next.length > BURNED_MAX) next.splice(0, next.length - BURNED_MAX)
  // Drop every pool entry that shares this IP, so the next pick does not hand it back.
  const pool: Record<string, number> = {}
  for (const [url, at] of Object.entries(current.pool)) {
    if (proxyKey(url) !== key) pool[url] = at
  }
  save({ ...current, burned: next, burnedAt, pool })
  if (sticky && proxyKey(sticky) === key) sticky = undefined
  note(`${mask(proxy)} burned (${why})`)
}

/** When every proxy in the user's own list is burned, the user is out of
 *  exits. Mirrors `pick_proxy`'s opening: drop the burn so the list is usable
 *  again, and let the next probe decide. */
function unburnList(list: string[]) {
  const keys = new Set(list.map(proxyKey))
  const current = load()
  const burned = current.burned.filter((ip) => !keys.has(ip))
  const burnedAt = burned.length === 0 ? 0 : current.burnedAt
  save({ ...current, burned, burnedAt })
}

// --- refill + pick (1:1 with refill_pool / pick_proxy) -------------------

async function refillPool(): Promise<void> {
  if (refillGate) return refillGate
  refillGate = (async () => {
    const deadline = Date.now() + REFILL_DEADLINE_MS
    const current = load()
    const have = new Set(Object.keys(current.pool))
    const list = (await sources()).filter((p) => !have.has(p) && !isBurned(proxyKey(p)))
    shuffle(list)
    const trimmed = list.slice(0, REFILL_MAX)
    for (let i = 0; i < trimmed.length; i += REFILL_PARALLEL) {
      if (poolLive().length >= POOL_TARGET || Date.now() >= deadline) break
      const chunk = trimmed.slice(i, i + REFILL_PARALLEL)
      const results = await Promise.all(chunk.map(async (p) => ({ p, ok: await proxyWorks(p) })))
      const cur = load()
      const pool = { ...cur.pool }
      let changed = false
      for (const { p, ok } of results) {
        if (!ok) continue
        const ip = proxyKey(p)
        if (Object.keys(pool).some((e) => proxyKey(e) === ip)) continue
        pool[p] = Date.now()
        changed = true
      }
      if (changed) save({ ...cur, pool })
    }
  })().finally(() => {
    refillGate = undefined
  })
  return refillGate
}

async function firstWorking(list: string[]): Promise<string | undefined> {
  if (!list.length) return undefined
  // Fire them all, resolve with the first `ok`; abort the rest once we have one.
  return new Promise<string | undefined>((resolve) => {
    let pending = list.length
    let settled = false
    for (const p of list) {
      void proxyWorks(p).then((ok) => {
        if (settled) return
        if (ok) {
          settled = true
          resolve(p)
          return
        }
        pending--
        if (pending === 0 && !settled) {
          settled = true
          resolve(undefined)
        }
      })
    }
  })
}

async function pickProxy(): Promise<string | undefined> {
  const own = customList()
  if (own.length && own.every((p) => isBurned(proxyKey(p)))) {
    note(`all ${own.length} custom exits burned; unburning the list`)
    unburnList(own)
  }
  const tried = new Set<string>()
  for (let round = 0; round < 3; round++) {
    const hot = () => {
      const live = shuffle(poolLive())
      return live.find((p) => !tried.has(p) && !isBurned(proxyKey(p)))
    }
    let hit = hot()
    if (!hit) {
      const fill = refillPool()
      // Poll the pool every 250 ms while the refill runs, same cadence as Rust.
      while (!hit) {
        const done = await Promise.race([
          fill.then(() => "done" as const),
          delay(250).then(() => "tick" as const),
        ])
        hit = hot()
        if (hit || done === "done") break
      }
      await fill
      if (!hit) hit = hot()
    }
    // Last-ditch: two rounds of sources + first_working (trim 60).
    for (let i = 0; i < 2 && !hit; i++) {
      const candidates = (await sources()).filter((p) => !tried.has(p) && !isBurned(proxyKey(p)))
      shuffle(candidates)
      hit = await firstWorking(candidates.slice(0, 60))
    }
    if (!hit) break
    const ip = await exitIp(hit)
    if (!ip) {
      // Answered on opencode.ai but not on trace: useless.
      tried.add(hit)
      const cur = load()
      if (cur.pool[hit] !== undefined) {
        const pool = { ...cur.pool }
        delete pool[hit]
        save({ ...cur, pool })
      }
      continue
    }
    note(`using ${mask(hit)} (exit ${ip})`)
    return hit
  }
  return undefined
}

// --- fetch wrapper -------------------------------------------------------

function havePool(): boolean {
  if (customList().length) return true
  if (poolLive().length) return true
  // Public lists are only reached when requested.
  return !process.env.OPENCODE_PROXY_DISABLE_PUBLIC
}

function direct(url: string): boolean {
  let host: string
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true
    host = parsed.hostname.toLowerCase()
  } catch {
    return true
  }
  if (loopback.has(host)) return true
  if (host.endsWith(".local") || host.endsWith(".internal")) return true
  return extraSkip.has(host)
}

/**
 * A request body can only be read once, so it is buffered here. The AI routes
 * send JSON, which makes the replay safe; a streamed upload is handed to the
 * original fetch untouched rather than duplicated.
 */
async function snapshot(input: RequestInfo | URL, init: RequestInit | undefined): Promise<Shot | undefined> {
  if (typeof input === "string" || input instanceof URL) {
    return { url: String(input), init: { ...init } }
  }
  if (!(input instanceof Request)) return undefined

  const headers = new Headers(input.headers)
  if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value))

  let body: unknown = init?.body ?? undefined
  if (body === undefined && input.body) {
    try {
      body = await input.clone().arrayBuffer()
    } catch {
      return undefined
    }
  }

  return {
    url: input.url,
    init: {
      method: init?.method ?? input.method,
      headers,
      body,
      signal: init?.signal ?? input.signal,
      redirect: input.redirect,
    },
  }
}

/** Reads the limit class off a response body. "burn" means IP-tied → rotate.
 *  "noburn" means not IP-tied (rate / workspace budget); same exit still fine.
 *  Status < 400 short-circuits (streaming SSE bodies often carry limit frames
 *  mid-stream — that lives in packages/core, not here).
 */
async function classifyResponse(response: Response): Promise<"burn" | "noburn" | "none"> {
  if (response.status < 400) return "none"
  const text = await response
    .clone()
    .text()
    .catch(() => "")
  if (!text) return "none"
  if (BURN_MARKERS.some((m) => text.includes(m))) return "burn"
  if (NOBURN_MARKERS.some((m) => text.includes(m))) return "noburn"
  return "none"
}

/**
 * Wraps a streamed response so its body is scanned for a mid-stream free-limit
 * frame. The bytes flow to opencode untouched; on a marker the exit is burned
 * once (fire-and-forget), so the next request/run rotates off it — the one-shot
 * equivalent of watch.rs's `swap()` on the sidecar event stream. Status-200 SSE
 * limits are invisible to `classifyResponse`, which is why this exists.
 */
function sniffStream(response: Response, proxy: string): Response {
  if (!SNIFF_ENABLED || !response.body) return response
  const type = response.headers.get("content-type") ?? ""
  // Only text / event-stream / json bodies carry limit frames; skip binary.
  if (type && !/event-stream|json|text|plain/i.test(type)) return response
  let tail = ""
  let hit = false
  const decoder = new TextDecoder()
  const scan = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk)
      if (hit) return
      const text = tail + decoder.decode(chunk, { stream: true })
      if (BURN_MARKERS.some((m) => text.includes(m))) {
        hit = true
        burn(proxy, "free limit (stream)")
        return
      }
      // Keep a short tail so a marker split across two chunks is still seen.
      tail = text.length > 256 ? text.slice(-256) : text
    },
  })
  return new Response(response.body.pipeThrough(scan), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

async function acquire(): Promise<string | undefined> {
  if (!REQUEST_MODE && sticky && !isBurned(proxyKey(sticky))) return sticky
  if (REQUEST_MODE) sticky = undefined
  // Try hot pool first — same first step as pick_proxy, but cheap.
  const live = shuffle(poolLive())
  for (const p of live) {
    if (!isBurned(proxyKey(p))) {
      sticky = p
      return p
    }
  }
  const picked = await pickProxy()
  if (picked) sticky = picked
  return picked
}

/**
 * Spawns `opencode run --standalone --archived -m <model> "pong"` through a
 * single given exit and reads the child's stdout. Mirrors `probe_cli` in
 * `engine/probe.rs`. Returns:
 *   "ok"     — child printed "pong" on this exit; account has free messages.
 *   "limit"  — stdout/stderr carries a free-usage / rate-limit phrase.
 *   "failed" — transport, timeout, missing binary, or anything else.
 *
 * The child inherits `OPENCODE_PROXY_PROBE_DISABLE=1` so it cannot start its
 * own probe loop. `OPENCODE_PROXIES=<proxy>` forces its rotator to use only
 * the exit we want tested; `OPENCODE_PROXY_TRIES=1` keeps it honest.
 */
async function probeExit(proxy: string): Promise<"ok" | "limit" | "failed"> {
  const binary = process.argv[0]
  if (!binary) return "failed"
  const stateFile = path.join(tmpdir(), `opencode-probe-${process.pid}-${Date.now()}.json`)
  const env = {
    ...process.env,
    OPENCODE_PROXIES: proxy,
    OPENCODE_PROXY_TRIES: "1",
    OPENCODE_PROXY_QUIET: "1",
    OPENCODE_PROXY_PROBE_DISABLE: "1",
    OPENCODE_INFINITE_FREE_RETRY: "0",
    OPENCODE_PROXY_STATE: stateFile,
    OPENCODE_PROXIES_FILE: "",
    OPENCODE_PROXY_POOL: "",
    OPENCODE_PROXY_LISTS: "",
  }
  return new Promise<"ok" | "limit" | "failed">((resolve) => {
    const child = spawn(
      binary,
      ["run", "--standalone", "--archived", "-m", PROBE_MODEL, PROBE_PROMPT],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    )
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolve("failed")
    }, PROBE_TIMEOUT_MS)
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", () => {
      clearTimeout(timer)
      resolve("failed")
    })
    child.on("close", () => {
      clearTimeout(timer)
      // Clean up the probe's isolated state file, best-effort.
      try {
        unlinkSync(stateFile)
      } catch {}
      const combined = `${stdout}\n${stderr}`.toLowerCase()
      if (combined.includes("pong")) return resolve("ok")
      if (
        combined.includes("free usage limit") ||
        combined.includes("free_usage_limit") ||
        combined.includes("rate limit") ||
        combined.includes("too many requests")
      ) {
        return resolve("limit")
      }
      resolve("failed")
    })
  })
}

/**
 * After a burn, try up to PROBE_ROUNDS fresh exits with the account-level
 * probe. First exit that comes back "ok" becomes sticky and is returned
 * for the caller to retry the real request through. Mirrors the inner loop
 * of `hunt_chain` in `engine/probe.rs` but for the PROXY mode only.
 */
async function huntExit(): Promise<string | undefined> {
  const tried = new Set<string>()
  for (let round = 0; round < PROBE_ROUNDS; round++) {
    const candidate = await pickProxy()
    if (!candidate) return undefined
    if (tried.has(candidate)) {
      sticky = undefined
      continue
    }
    tried.add(candidate)
    note(`probing ${mask(candidate)} on a disposable session…`)
    const outcome = await probeExit(candidate)
    if (outcome === "ok") {
      note(`${mask(candidate)} answers; retrying original request`)
      sticky = candidate
      return candidate
    }
    if (outcome === "limit") {
      burn(candidate, "probe limit")
      continue
    }
    // "failed": transport/config, not IP/account. Don't burn, just skip.
    note(`${mask(candidate)} probe failed (not a limit); skipping`)
  }
  return undefined
}

// --- archive / restore auth (desktop Reset Limit) ------------------------

/**
 * Port of `archive_auth` in `crates/infinite-core/src/engine/mod.rs`. Moves
 * `auth.json` into a timestamped backup directory, verifies the copy byte-for-
 * byte, then deletes the original and prunes all but the newest KEEP_BACKUPS
 * backups. Returns true when something was archived, false when there was
 * nothing to archive (already anonymous) or the move failed.
 *
 * Side-effect: next `opencode run` sees no credential → `opencode.ts` flips
 * the provider to `apiKey: "public"` (anonymous free tier, IP-tied).
 */
export function archiveAuth(): boolean {
  if (!existsSync(AUTH_FILE)) return false
  const ts = String(Date.now())
  const dir = path.join(BACKUP_DIR, ts)
  try {
    mkdirSync(dir, { recursive: true })
    const copy = path.join(dir, "auth.json")
    copyFileSync(AUTH_FILE, copy)
    // Byte-for-byte verify, same as the Rust port: do not delete the original
    // unless the copy is proven complete.
    const a = readFileSync(AUTH_FILE)
    const b = readFileSync(copy)
    if (a.length !== b.length || a.compare(b) !== 0) {
      note("auth.json backup mismatch; leaving original alone")
      return false
    }
    unlinkSync(AUTH_FILE)
    // Prune old backups, keep the newest KEEP_BACKUPS.
    const entries = readdirSync(BACKUP_DIR).sort()
    for (const old of entries.slice(0, Math.max(0, entries.length - KEEP_BACKUPS))) {
      try {
        rmSync(path.join(BACKUP_DIR, old), { recursive: true, force: true })
      } catch {}
    }
    note(`auth.json archived to ${dir} — next run goes anonymous`)
    return true
  } catch (error) {
    note(`archive failed: ${reason(error)}`)
    return false
  }
}

/**
 * Port of `restore_session`. Restores the newest archived `auth.json` back
 * into place, provided there is not already one there. Returns a short
 * status message.
 */
export function restoreAuth(): { ok: boolean; message: string } {
  if (existsSync(AUTH_FILE)) {
    return { ok: false, message: "A session already exists; nothing restored." }
  }
  let entries: string[] = []
  try {
    entries = readdirSync(BACKUP_DIR).sort()
  } catch {
    return { ok: false, message: "No session backup found." }
  }
  const newest = entries.at(-1)
  if (!newest) return { ok: false, message: "No session backup found." }
  try {
    mkdirSync(path.dirname(AUTH_FILE), { recursive: true })
    copyFileSync(path.join(BACKUP_DIR, newest, "auth.json"), AUTH_FILE)
    return { ok: true, message: `Session restored from ${newest}.` }
  } catch (error) {
    return { ok: false, message: `Restore failed: ${reason(error)}` }
  }
}

async function rotated(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!havePool()) return original(input, init)
  // An explicit proxy on the call wins: plugin-provided fetches stay untouched.
  if (init && "proxy" in init && (init as Record<string, unknown>).proxy) return original(input, init)

  const shot = await snapshot(input, init)
  if (!shot || direct(shot.url)) return original(input, init)

  let last: Response | undefined
  let lastError: unknown
  let archivedThisCall = false
  const triedThisCall = new Set<string>()
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const proxy = await acquire()
    if (!proxy) break
    if (triedThisCall.has(proxy)) {
      // Force a rotation off the sticky exit for the next attempt.
      sticky = undefined
      continue
    }
    triedThisCall.add(proxy)
    try {
      const response = await original(shot.url, {
        ...shot.init,
        proxy: { url: proxy, respectNoProxy: false },
      } as RequestInit)
      const verdict = await classifyResponse(response)
      if (verdict === "burn") {
        burn(proxy, "free limit")
        last = response
        // Account-level probe: a fresh exit that passes the disposable-session
        // ping is proof the account still has messages on that pair; a burn
        // retry without that proof will just burn the next exit for nothing.
        if (PROBE_ENABLED) {
          const confirmed = await huntExit()
          if (confirmed) {
            try {
              const retried = await original(shot.url, {
                ...shot.init,
                proxy: { url: confirmed, respectNoProxy: false },
              } as RequestInit)
              const retriedVerdict = await classifyResponse(retried)
              if (retriedVerdict !== "burn") return sniffStream(retried, confirmed)
              // Probe said ok but the real request still hit the limit — rare
              // race (model mismatch, short window), burn and let the outer
              // loop pick again.
              burn(confirmed, "probe-ok but real burned")
              last = retried
              continue
            } catch (error) {
              if (aborted(error)) throw error
              lastError = error
              burn(confirmed, reason(error))
              continue
            }
          }
          // No exit confirmed — probably account-exhausted on every reachable
          // IP. This is the signal the desktop uses to offer "Reset Limit":
          // archive auth.json so the next request goes anonymous (IP-tied
          // free tier), then retry once more through a fresh exit.
          if (AUTO_RESET_ENABLED && !archivedThisCall && archiveAuth()) {
            archivedThisCall = true
            const anonExit = await pickProxy()
            if (anonExit) {
              try {
                const anon = await original(shot.url, {
                  ...shot.init,
                  proxy: { url: anonExit, respectNoProxy: false },
                } as RequestInit)
                const anonVerdict = await classifyResponse(anon)
                if (anonVerdict !== "burn") return sniffStream(anon, anonExit)
                burn(anonExit, "post-archive still burned")
                last = anon
              } catch (error) {
                if (aborted(error)) throw error
                lastError = error
                burn(anonExit, reason(error))
              }
            }
          }
        }
        continue
      }
      // noburn / none: not a 4xx limit. Still sniff the stream — a status-200
      // SSE body can carry a mid-stream free-limit frame that burns the exit
      // for the next run.
      return sniffStream(response, proxy)
    } catch (error) {
      if (aborted(error)) throw error
      lastError = error
      burn(proxy, reason(error))
    }
  }

  if (last) return last
  if (lastError) throw lastError
  return original(input, init)
}

// --- gate internals (1:1 with proxyGate + withProxyAuth in infinite.ts) ------

/** Injects Proxy-Authorization into the CONNECT head for an authenticated
 *  upstream. Port of `withProxyAuth`. */
function withProxyAuth(head: Buffer, url: URL): Buffer {
  if (!url.username) return head
  const text = head.toString("latin1")
  const end = text.indexOf("\r\n\r\n")
  if (end < 0) return head
  const login = Buffer.from(
    `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
  ).toString("base64")
  return Buffer.concat([
    Buffer.from(`${text.slice(0, end)}\r\nProxy-Authorization: Basic ${login}`, "latin1"),
    head.subarray(Buffer.byteLength(text.slice(0, end), "latin1")),
  ])
}

/** The upstream the gate forwards the next CONNECT to. Round-robins over live,
 *  non-burned exits so every request leaves on a different IP (request mode),
 *  which is what spreads a per-IP free-tier cap across the whole pool. Prefers
 *  the user's own list; falls back to the probed public pool. */
function gateUpstream(): string | undefined {
  const own = customList()
  const base = own.length ? own : poolLive()
  const live = base.filter((p) => !isBurned(proxyKey(p)))
  const choices = live.length ? live : base
  if (!choices.length) {
    void refillPool().catch(() => undefined)
    return undefined
  }
  const current = load()
  const picked = choices[current.cursor % choices.length]
  save({ ...current, cursor: (current.cursor + 1) % choices.length })
  return picked
}

const gates = new Set<number>()
/** Port of `proxyGate` in infinite.ts: a local CONNECT forwarder. HTTP_PROXY
 *  points here; each client CONNECT is relayed to a rotating upstream, retrying
 *  other upstreams for up to 75 s if one will not answer or replies 5xx. */
function startGate(listen: number) {
  if (gates.has(listen)) return
  gates.add(listen)
  createNetServer((client) => {
    client.on("error", () => client.destroy())
    client.once("data", (head) => {
      client.pause()
      const until = Date.now() + 75_000
      const attempt = () => {
        if (client.destroyed) return
        const upstream = gateUpstream()
        const url = upstream ? URL.parse(upstream) : null
        if (!url?.port) {
          if (Date.now() < until) setTimeout(attempt, 400)
          else client.destroy()
          return
        }
        const up = tcpConnect(Number(url.port), url.hostname)
        let passed = false
        const retry = () => {
          if (passed) return
          passed = true
          up.destroy()
          if (upstream) burn(upstream, "gate upstream dead")
          if (Date.now() < until) setTimeout(attempt, 400)
          else client.destroy()
        }
        up.once("error", retry)
        up.once("close", retry)
        up.once("connect", () => {
          up.write(withProxyAuth(head, url))
          up.once("data", (reply: Buffer) => {
            if (/^HTTP\/1\.\d 5/.test(reply.toString("latin1", 0, 12))) {
              if (upstream) burn(upstream, "gate 5xx")
              return retry()
            }
            passed = true
            up.removeListener("error", retry)
            up.removeListener("close", retry)
            up.on("error", () => client.destroy())
            client.write(reply)
            client.pipe(up)
            up.pipe(client)
          })
        })
      }
      attempt()
    })
  })
    .on("error", () => undefined)
    .listen(listen, "127.0.0.1")
  note(`gate on 127.0.0.1:${listen} → rotating ${customList().length || "public"} exits`)
}

/** Point the runtime's own proxy env at the gate. Port of `proxy_env()`. Set
 *  before opencode's HTTP client initializes (this module is index.ts's first
 *  import), so inference, config and every other request route through it. */
function installGateEnv() {
  const gate = `http://127.0.0.1:${GATE_PORT}`
  process.env.HTTP_PROXY = gate
  process.env.HTTPS_PROXY = gate
  process.env.http_proxy = gate
  process.env.https_proxy = gate
  const skip = "127.0.0.1,localhost,::1"
  // The gate itself, the standalone server and the probe children live on
  // loopback — they must not loop back through the gate.
  process.env.NO_PROXY = skip
  process.env.no_proxy = skip
}

declare global {
  // eslint-disable-next-line no-var
  var __opencodeProxyRotate: boolean | undefined
}

if (!globalThis.__opencodeProxyRotate) {
  globalThis.__opencodeProxyRotate = true

  // Route via the local gate + HTTP_PROXY (the infinite-core mechanism), not a
  // globalThis.fetch monkeypatch: opencode's inference uses a fetch the AI
  // executor captured itself, so a patched global is never consulted for the
  // request that actually matters. A probe child (OPENCODE_PROXY_PROBE_DISABLE)
  // and a gate already bound by the parent are skipped.
  const isChild = process.env.OPENCODE_PROXY_PROBE_DISABLE === "1"
  if (GATE_ENABLED && !isChild && havePool()) {
    startGate(GATE_PORT)
    installGateEnv()
    // Warm the public pool so the gate has verified exits; a custom list needs
    // no warming (it is used as-is), same as prepare_mode() in infinite-core.
    if (customList().length === 0) void refillPool().catch(() => undefined)
  }

  // Manual "Reset Limit" / "Restore Session" entry points for the one-shot CLI.
  // The desktop exposes these as IPC handlers behind the bottom-bar buttons;
  // here they are two env flags because `opencode run` has no persistent UI.
  //   OPENCODE_INFINITE_RESET_NOW=1 opencode run ...   → archive auth, go anon
  //   OPENCODE_INFINITE_RESTORE_NOW=1 opencode run ... → restore newest backup
  if (process.env.OPENCODE_INFINITE_RESET_NOW === "1") {
    const archived = archiveAuth()
    note(archived ? "reset-limit: auth archived, running anonymously" : "reset-limit: nothing to archive (already anonymous)")
  }
  if (process.env.OPENCODE_INFINITE_RESTORE_NOW === "1") {
    const result = restoreAuth()
    note(`restore: ${result.message}`)
  }
}
