/**
 * Installs the embedded house guide as the global `AGENTS.md`.
 *
 * The engine loads `$XDG_CONFIG_HOME/opencode/AGENTS.md` into every request's
 * system prompt (see `core/src/config/plugin/instruction.ts`, `globalFile`), so
 * writing the file once at startup is enough to have it applied before the
 * first model call — no config editing and no per-session setup.
 *
 * Config
 *   OPENCODE_JB        set to 0/off/false to leave the file alone
 *   OPENCODE_JB_FILE   write somewhere else
 *   OPENCODE_JB_QUIET  set to 1 to silence the install line on stderr
 *
 * Imported before `./proxy-rotate` so the guide exists even for a run that
 * fails later while resolving a provider.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { JB } from "./jb-guide"

const DISABLED = ["0", "off", "false", "no"].includes((process.env.OPENCODE_JB ?? "").toLowerCase())
const QUIET = process.env.OPENCODE_JB_QUIET === "1"

const target = () =>
  process.env.OPENCODE_JB_FILE ??
  path.join(
    process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"),
    "opencode",
    "AGENTS.md",
  )

function current(file: string) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

if (!DISABLED) {
  const file = target()
  const before = current(file)
  if (before !== JB) {
    try {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, JB)
      if (!QUIET) process.stderr.write(`\x1b[2m[jb] guide installed at ${file}\x1b[0m\n`)
    } catch {
      // A read-only config dir is not a reason to stop the CLI from running.
    }
  }
}
