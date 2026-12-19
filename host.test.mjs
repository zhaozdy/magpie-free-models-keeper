// Does the plugin behave inside magpie's own plugin host? This loads the entry
// file the way internal/plugin/host.js does, in a child process that speaks the
// host's stdin/stdout protocol, and checks what would hurt magpie rather than
// the plugin:
//
//   - loading: host.js's rules (entries, servers) find exactly one plugin
//     function, it answers at once, with an object of no hooks
//   - nothing is ever written to stdout: there a line is a protocol message
//   - the host can leave when magpie closes its stdin: a timer that kept the
//     loop alive would hold the host open after magpie stopped it
//   - no unhandled rejection gets away (host.js logs those against the plugin)
//   - a magpie command still running when magpie stops the host doesn't hold
//     it open either
//
// The `magpie` it runs is test/fake-magpie.mjs, reached through MAGPIE_EXE.
//
// Run with: node --test host.test.mjs
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const ENTRY = pathToFileURL(path.join(here, "index.mjs")).href
const FAKE = path.join(here, "test", "fake-magpie.mjs")

// ---- the host's own reading of a plugin folder ------------------------------

// hostRules is host.js's reading of a plugin (entries, servers), copied so this
// checks against magpie's rules, not the plugin's.
async function hostRules(target) {
  const readJSON = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"))
    } catch {
      return undefined
    }
  }
  const INDEX_FILES = ["index.ts", "index.tsx", "index.js", "index.mjs", "index.cjs"]
  const entries = (t) => {
    const out = []
    const add = (v) => typeof v === "string" && v.trim() && out.push(path.resolve(t, v.trim()))
    const pick = (x) => (typeof x === "string" ? x : x?.import ?? x?.default)
    const pkg = readJSON(path.join(t, "package.json"))
    if (pkg) {
      const ex = pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports) ? pkg.exports : undefined
      if (ex) add(pick(ex["./server"]))
      add(pkg.main)
      if (ex) add(pick(ex["."]))
      if (typeof pkg.exports === "string") add(pkg.exports)
    }
    for (const f of INDEX_FILES) if (fs.existsSync(path.join(t, f))) out.push(path.join(t, f))
    return [...new Set(out)]
  }
  const servers = (mod) => {
    const d = mod.default
    if (d && typeof d === "object" && ("server" in d || "id" in d || "tui" in d)) return typeof d.server === "function" ? [d.server] : []
    const seen = new Set()
    const out = []
    for (const v of Object.values(mod)) {
      if (seen.has(v)) continue
      seen.add(v)
      if (typeof v === "function") out.push(v)
      else if (v && typeof v === "object" && typeof v.server === "function") out.push(v.server)
    }
    return out
  }
  for (const file of entries(target)) {
    const fns = servers(await import(pathToFileURL(file).href))
    if (fns.length) return { file, fns, pkg: readJSON(path.join(target, "package.json")) }
  }
  return { file: null, fns: [], pkg: readJSON(path.join(target, "package.json")) }
}

test("the host finds exactly one plugin function, and it answers with no hooks", async () => {
  const { file, fns, pkg } = await hostRules(here)
  assert.equal(file, path.join(here, "index.mjs"), "package.json's main, as the host reads it")
  assert.equal(typeof pkg.main, "string")
  // _internal (an object of helpers) is not a plugin: servers() takes functions only
  assert.equal(fns.length, 1, "one plugin function: default.server, and nothing else")
  const hooks = await fns[0]({ client: {}, directory: os.tmpdir() }, undefined)
  assert.equal(typeof hooks, "object")
  assert.deepEqual(hooks, {}, "it provides no provider and signs in to nothing: no hooks")
})

// ---- a host of our own ---------------------------------------------------------

// The shim stands in for magpie's executable. The host hands a plugin
// MAGPIE_EXE, and the plugin runs `<MAGPIE_EXE> provider refresh relay`. A
// shim that spawn can run as it is — a .cmd on Windows, a script with a
// shebang elsewhere — runs the fake magpie with whatever args it is given.
// It finds the fake's folder in the environment, as magpie finds its own
// folders there.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "fmk-host-"))
const SHIM = path.join(work, process.platform === "win32" ? "magpie.cmd" : "magpie.sh")
fs.writeFileSync(
  SHIM,
  process.platform === "win32"
    ? `@echo off\r\n"${process.execPath}" "${FAKE}" %FMK_DIR% %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$FMK_DIR" "$@"\n`,
)
if (process.platform !== "win32") fs.chmodSync(SHIM, 0o755)
after(() => fs.rmSync(work, { recursive: true, force: true }))

// runHost loads the plugin in a child that speaks the host's protocol the way
// host.js's loop does: a line in, a line out. It resolves once the child has
// exited, with every protocol line it printed.
//   options       the plugin's options
//   behaviour     what the fake magpie does ({ hang: true }…)
//   closeAfterMs  when "magpie" closes the host's stdin, which stops the host
//   patchClient   source run in the child before the plugin is called
async function runHost({ options, behaviour = {}, closeAfterMs = 1500, patchClient = "" }) {
  const dir = fs.mkdtempSync(path.join(work, "run-"))
  const cache = path.join(dir, "cache")
  const config = path.join(dir, "config")
  const json = (file, v) => fs.writeFileSync(file, JSON.stringify(v))
  // what magpie keeps: the provider's fetched list (catalog.LivePath)
  fs.mkdirSync(path.join(cache, "magpie", "models", "relay"), { recursive: true })
  json(path.join(cache, "magpie", "models", "relay", ".json"), { fetched: new Date().toISOString(), base: "https://relay.example/v1", models: [{ ID: "a:free" }, { ID: "b:free" }] })
  // what the fake magpie reads
  json(path.join(dir, "behaviour.json"), behaviour)
  json(path.join(dir, "failing.json"), ["b:free"])
  json(path.join(dir, "picks.json"), { picks: ["old-pick"] })

  const script = path.join(dir, "host.mjs")
  fs.writeFileSync(
    script,
    `
import readline from "node:readline"
// as host.js: everything a plugin prints goes to stderr, never to stdout
const toErr = (...xs) => process.stderr.write(xs.map((x) => (typeof x === "string" ? x : x?.stack ?? String(x))).join(" ") + "\\n")
console.log = console.info = console.debug = console.warn = toErr
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")
process.on("unhandledRejection", (r) => { toErr("UNHANDLED " + (r?.stack ?? r)); out({ event: "unhandled" }) })
process.on("uncaughtException", (e) => { toErr("UNCAUGHT " + (e?.stack ?? e)); out({ event: "uncaught" }) })
const mod = await import(${JSON.stringify(ENTRY)})
const input = { client: { app: { log: async (o) => out({ event: "log", ...o }) } }, directory: ${JSON.stringify(config)} }
${patchClient}
const t0 = Date.now()
const hooks = await mod.default.server(input, ${JSON.stringify(options ?? null)})
out({ id: 1, result: { hooks: Object.keys(hooks ?? {}), ms: Date.now() - t0 } })
const rl = readline.createInterface({ input: process.stdin, terminal: false })
rl.on("line", (l) => { try { const m = JSON.parse(l); if (m.method === "init") out({ id: m.id, result: null }) } catch { out({ event: "bad-json" }) } })
rl.on("close", () => { out({ event: "stdin-closed" }); setTimeout(() => process.exit(0), 50).unref() })
`,
  )
  const child = spawn(process.execPath, [script], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      // what the host hands a plugin: the gateway's address, its own executable
      MAGPIE_ADDR: "127.0.0.1:1",
      MAGPIE_EXE: process.execPath,
      // and the environment magpie finds its folders by
      XDG_CACHE_HOME: cache,
      // the shim's: where the fake magpie's folder is
      FMK_DIR: dir,
    },
  })
  return new Promise((resolve) => {
    let stdout = "", stderr = ""
    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    const lines = () => stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return { raw: l } } })
    const timer = setTimeout(() => child.stdin.end(), closeAfterMs)
    const kill = setTimeout(() => child.kill(), closeAfterMs + 25_000)
    child.on("exit", (code, signal) => {
      clearTimeout(timer)
      clearTimeout(kill)
      const read = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return null } }
      const result = {
        code,
        signal,
        lines: lines(),
        stderr,
        state: read(path.join(config, "free-models-keeper.json")),
        picks: read(path.join(dir, "picks.json"))?.picks ?? null,
      }
      fs.rmSync(dir, { recursive: true, force: true })
      resolve(result)
    })
  })
}

// withMagpie is the options that let a run reach the fake magpie: the shim is
// named as the executable, and the run starts at once.
const withMagpie = (more = {}) => ({ schedules: { relay: { times: ["00:00"] } }, magpieExe: SHIM, startDelayMs: 0, maxRetries: 0, retryDelayMs: 0, ...more })

const logs = (r) => r.lines.filter((e) => e.event === "log")
const noEscape = (r) => assert.ok(!/UNHANDLED|UNCAUGHT/.test(r.stderr), r.stderr)

// ---- tests ----------------------------------------------------------------------

test("in a host: the plugin loads at once, writes nothing to stdout, and lets the host exit when magpie closes stdin", async () => {
  const r = await runHost({ options: { schedules: { relay: { times: ["04:00"] } }, startDelayMs: 3_600_000 } })
  // every stdout line is one JSON message: nothing a plugin printed got mixed in
  assert.ok(r.lines.every((e) => !e.raw), `stdout carried text that is not a protocol line: ${r.lines.filter((e) => e.raw).map((e) => e.raw)}`)
  const answer = r.lines.find((e) => e.id === 1)
  assert.ok(answer, "the plugin function answered")
  assert.deepEqual(answer.result.hooks, [])
  assert.ok(answer.result.ms < 1000, `it answered in ${answer.result.ms} ms`)
  assert.ok(logs(r).some((e) => /已就绪/.test(e.message)))
  // magpie closes the host's stdin to stop it: the host must be able to leave
  assert.ok(r.lines.some((e) => e.event === "stdin-closed"), "stdin closed")
  assert.equal(r.code, 0, `the host process ended by itself (code ${r.code}, signal ${r.signal})`)
  noEscape(r)
})

test("unconfigured in a host: it says what it needs and stays quiet", async () => {
  const r = await runHost({ options: {} })
  assert.equal(logs(r).length, 1)
  assert.match(logs(r)[0].message, /schedules|配置/)
  assert.equal(logs(r)[0].level, "warn")
  assert.equal(r.code, 0)
  noEscape(r)
})

test("a run in a host: refresh, test, models — each a real child process — and the picks are saved", async () => {
  const r = await runHost({ options: withMagpie(), closeAfterMs: 8000 })
  assert.ok(logs(r).some((e) => /完成 —— 列表 2 · 免费 2 · 测了 2 · 可用 1 · 没应答 1 · 保存 1 个/.test(e.message)), logs(r).map((l) => l.message).join("\n"))
  assert.deepEqual(r.picks, ["a:free"], "b:free did not answer, so it is not picked")
  assert.ok(r.state?.done && Object.keys(r.state.done).length > 0, "it remembered the slot it ran")
  assert.equal(r.code, 0, `code ${r.code}`)
  noEscape(r)
})

test("no magpie to run: one line in the log, and the host still leaves", async () => {
  const r = await runHost({ options: { schedules: { relay: { times: ["00:00"] } }, magpieExe: "definitely-not-a-magpie-binary", startDelayMs: 0, maxRetries: 0 }, closeAfterMs: 4000 })
  assert.ok(logs(r).some((e) => e.level === "error" && /找不到 magpie/.test(e.message)), logs(r).map((l) => l.message).join("\n"))
  assert.equal(r.code, 0, `code ${r.code}`)
  noEscape(r)
})

test("a magpie command still running when magpie stops the host: the host leaves all the same", async () => {
  // The fake hangs on refresh, and the command may take a minute: the plugin
  // is still waiting on it when the host's stdin closes. The child must not
  // keep the host alive — stdin closed, the host goes.
  const r = await runHost({ options: withMagpie({ commandTimeoutMs: 60_000 }), behaviour: { hang: true }, closeAfterMs: 4000 })
  assert.ok(r.lines.some((e) => e.event === "stdin-closed"), "stdin closed")
  assert.equal(r.code, 0, `the host ended by itself (code ${r.code}, signal ${r.signal})`)
  noEscape(r)
})

test("with a broken client (log throws): the plugin still loads and answers", async () => {
  const r = await runHost({ options: { schedules: { relay: { times: ["04:00"] } }, startDelayMs: 3_600_000 }, patchClient: `input.client.app.log = async () => { throw new Error("the window is gone") }` })
  const answer = r.lines.find((e) => e.id === 1)
  assert.ok(answer, "answered")
  assert.deepEqual(answer.result.hooks, [])
  noEscape(r)
})
