/**
 * Proxy rotation for the CLI.
 *
 * Replaces `globalThis.fetch` with a wrapper that sends every non-loopback
 * request through a proxy from `OPENCODE_PROXIES` / `OPENCODE_PROXIES_FILE`.
 * The proxy stays sticky until a response carries the free-tier limit marker
 * or the exit stops answering; then it is burned and the next one takes over.
 *
 * Imported as the first module of `src/index.ts` so the wrapper is installed
 * before any Effect layer captures `FetchHttpClient.Fetch`.
 *
 * Config
 *   OPENCODE_PROXIES          comma, space or newline separated list
 *   OPENCODE_PROXIES_FILE     one proxy per line, `#` comments — wins over the pool dir
 *   OPENCODE_PROXY_POOL       directory of proxy files (default /var/www/proxy), every
 *                             file is read and the directory is rescanned every 30s
 *   OPENCODE_PROXY_MODE       sticky (default) | request — request takes a fresh exit per call
 *   OPENCODE_PROXY_TRIES      distinct exits per request (default 3)
 *   OPENCODE_PROXY_TTL_MS     how long a burned exit stays burned (default 24h)
 *   OPENCODE_PROXY_STATE      state file path (default $XDG_STATE_HOME/opencode/proxy-state.json)
 *   OPENCODE_PROXY_SKIP       extra hosts to send direct, comma separated
 *   OPENCODE_PROXY_QUIET      set to 1 to silence rotation lines on stderr
 *
 * Bun sends a proxy per request: `fetch(url, { proxy })`. That is the whole
 * mechanism; nothing here depends on VPN clients, tunnels or a Rust sidecar.
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

const LIMIT_MARKERS = ["FreeUsageLimitError", "free_usage_limit_exceeded"]

const TTL = number("OPENCODE_PROXY_TTL_MS", 24 * 60 * 60 * 1000)
const TRIES = Math.max(1, number("OPENCODE_PROXY_TRIES", 3))
const QUIET = process.env.OPENCODE_PROXY_QUIET === "1"
const REQUEST_MODE = (process.env.OPENCODE_PROXY_MODE ?? "sticky").toLowerCase() === "request"
/** Where the pool lives on a server; read only when the env does not name one. */
const DEFAULT_POOL_DIR = process.env.OPENCODE_PROXY_POOL ?? "/var/www/proxy"

const loopback = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"])
const extraSkip = new Set(
  (process.env.OPENCODE_PROXY_SKIP ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean),
)

type State = { cursor: number; burned: Record<string, number> }
type Shot = { url: string; init: Record<string, unknown> }

const statePath = () =>
  process.env.OPENCODE_PROXY_STATE ??
  path.join(process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"), "opencode", "proxy-state.json")

const original = globalThis.fetch

let pool: string[] | undefined
let poolAt = 0
let sticky: string | undefined
let state: State | undefined

function number(key: string, fallback: number) {
  const value = Number(process.env[key])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** Proxies are read once: a request storm must not stat the file per call. */
function proxies(): string[] {
  // A pool directory can be topped up while the server runs, so it is re-read periodically.
  if (pool && Date.now() - poolAt < 30_000) return pool
  const inline = (process.env.OPENCODE_PROXIES ?? "").split(/[,\s]+/)
  const lines = poolSources().flatMap((file) => {
    try {
      return readFileSync(file, "utf8").split(/\r?\n/)
    } catch {
      return []
    }
  })
  pool = [...inline, ...lines]
    .map((entry) => entry.trim())
    .filter((entry) => entry && !entry.startsWith("#"))
    .map(normalize)
    .filter(Boolean)
    .filter((entry, index, all) => all.indexOf(entry) === index)
  poolAt = Date.now()
  if (pool.length) note(`${pool.length} exits in the pool`)
  return pool
}

/**
 * `OPENCODE_PROXIES_FILE` wins. Otherwise every file in the pool directory is a
 * source, so a scheduler can drop more proxies in without a restart.
 */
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

/**
 * Bun's fetch speaks HTTP CONNECT only: `proxy: "socks5://…"` rejects with
 * `UnsupportedProxyProtocol` before a packet leaves the box. SOCKS entries are
 * dropped here with one line, so the pool never silently loses a rotation.
 */
function normalize(entry: string) {
  const value = /^[a-z0-9+.-]+:\/\//i.test(entry) ? entry : `http://${entry}`
  if (/^socks/i.test(value)) {
    note(`skipping ${mask(value)}: Bun fetch needs an http(s) proxy`)
    return ""
  }
  return value
}

function load(): State {
  if (state) return state
  try {
    const parsed = JSON.parse(readFileSync(statePath(), "utf8")) as Partial<State>
    state = {
      cursor: typeof parsed.cursor === "number" ? parsed.cursor : 0,
      burned: parsed.burned && typeof parsed.burned === "object" ? (parsed.burned as Record<string, number>) : {},
    }
  } catch {
    state = { cursor: 0, burned: {} }
  }
  return state
}

/** Write-then-rename so a killed process never leaves half a JSON file behind. */
function save(next: State) {
  state = next
  const file = statePath()
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const body = JSON.stringify({ cursor: next.cursor, burned: next.burned })
    writeFileSync(`${file}.${process.pid}.tmp`, body)
    renameSync(`${file}.${process.pid}.tmp`, file)
  } catch {
    // A read-only home is not a reason to stop rotating in memory.
  }
}

function fresh(now: number) {
  const current = load()
  const live = proxies().filter((proxy) => {
    const at = current.burned[proxy]
    return at === undefined || now - at > TTL
  })
  return live
}

/**
 * `sticky` keeps one exit per process, so a chat does not hop networks between
 * plain calls. `request` takes a fresh exit for every call, which is what a
 * server running several agents wants: no single address burns first.
 * The cursor survives restarts either way.
 */
function acquire(): string | undefined {
  const live = fresh(Date.now())
  if (!live.length) return undefined
  if (!REQUEST_MODE && sticky && live.includes(sticky)) return sticky
  const current = load()
  const picked = live[current.cursor % live.length]
  save({ ...current, cursor: (current.cursor + 1) % live.length })
  sticky = picked
  return picked
}

function burn(proxy: string, why: string) {
  const current = load()
  save({ ...current, burned: { ...current.burned, [proxy]: Date.now() } })
  if (sticky === proxy) sticky = undefined
  note(`proxy ${mask(proxy)} burned (${why}), switching exit`)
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

function note(line: string) {
  if (QUIET) return
  process.stderr.write(`\x1b[2m[proxy] ${line}\x1b[0m\n`)
}

function direct(url: string) {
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

async function limited(response: Response) {
  if (response.status < 400) return false
  const text = await response
    .clone()
    .text()
    .catch(() => "")
  return LIMIT_MARKERS.some((marker) => text.includes(marker))
}

function aborted(error: unknown) {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
}

function reason(error: unknown) {
  if (error instanceof Error) return error.message.slice(0, 120)
  return String(error).slice(0, 120)
}

async function rotated(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!proxies().length) return original(input, init)
  // An explicit proxy on the call wins: plugin-provided fetches stay untouched.
  if (init && "proxy" in init && (init as Record<string, unknown>).proxy) return original(input, init)

  const shot = await snapshot(input, init)
  if (!shot || direct(shot.url) || !fresh(Date.now()).length) return original(input, init)

  let last: Response | undefined
  let lastError: unknown
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const proxy = acquire()
    if (!proxy) break
    try {
      // respectNoProxy: false keeps a stale NO_PROXY=* from silently disabling the pool.
      const response = await original(shot.url, {
        ...shot.init,
        proxy: { url: proxy, respectNoProxy: false },
      } as RequestInit)
      if (!(await limited(response))) return response
      burn(proxy, "free limit")
      last = response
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

declare global {
  // eslint-disable-next-line no-var
  var __opencodeProxyRotate: boolean | undefined
}

if (!globalThis.__opencodeProxyRotate) {
  globalThis.__opencodeProxyRotate = true
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => rotated(input, init)) as typeof globalThis.fetch
}
