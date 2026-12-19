// Run with: npm test   (node --test index.test.mjs host.test.mjs)
//
// The four steps go through a real child process: a fake `magpie`
// (test/fake-magpie.mjs) whose output has the format of the real command
// line's (internal/cli/providers_cli.go). The model list it "fetched" is a
// file with the shape magpie keeps (internal/catalog/live.go).
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import plugin, { _internal as K } from "./index.mjs"

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "test", "fake-magpie.mjs")

// ---- the module exports only what the host may load -----------------------

test("the module exports only default {server} and _internal (no stray plugin functions)", async () => {
  assert.equal(typeof plugin, "object")
  assert.equal(typeof plugin.server, "function")
  assert.equal(plugin.id, "free-models-keeper")
  const mod = await import("./index.mjs")
  assert.deepEqual(Object.keys(mod).filter((k) => k !== "default").sort(), ["_internal"])
  assert.equal(typeof mod._internal, "object")
})

// ---- a fake magpie -----------------------------------------------------------

// a model as magpie keeps it in the fetched list (catalog.Model's JSON)
const m = (ID, more = {}) => ({ ID, Name: ID, ...more })
const paid = (n = 1) => ({ input: n, output: n, cache_read: 0, cache_write: 0 })

// fakeMagpie stands up a folder the fake `magpie` reads its behaviour from,
// and gives a test what it needs to drive the plugin:
//   env        what a host hands the plugin (MAGPIE_EXE, XDG_CACHE_HOME…)
//   spawnImpl  runs the fake with the options the plugin gave
//   calls()    every command the plugin ran
//   picks()    the provider's picks as "saved"
//   setState() how the fake misbehaves ({ down, hang, testError, saveError, silent, unknown })
function fakeMagpie({ live = { fetched: new Date().toISOString(), base: "https://relay.example/v1", models: [] }, failing = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmk-"))
  // magpie keeps a provider's fetched list at <XDG_CACHE_HOME>/magpie/models/<id>/.json
  // (appdir.Cache + catalog.LivePath); the test's XDG_CACHE_HOME is <dir>/cache
  const cache = path.join(dir, "cache")
  const liveAt = path.join(cache, "magpie", "models", "relay", ".json")
  const at = (name) => path.join(dir, name)
  const json = (name, v) => fs.writeFileSync(at(name), JSON.stringify(v))
  fs.mkdirSync(path.dirname(liveAt), { recursive: true })
  fs.writeFileSync(liveAt, JSON.stringify(live))
  json("behaviour.json", {})
  json("failing.json", failing)
  json("picks.json", { picks: ["old-pick"] })
  const env = { ...process.env, XDG_CACHE_HOME: cache, MAGPIE_EXE: "magpie-from-host", FMK_INHERITED: "yes" }
  // runs the fake with the options the plugin gave (stdio, env), as Bun.spawn /
  // child_process.spawn would run the real magpie
  const spawnImpl = (_exe, args, o) => spawn(process.execPath, [FAKE, dir, ...args], o)
  let behaviour = {}
  return {
    env,
    spawnImpl,
    dir,
    calls: () =>
      fs.existsSync(at("calls.jsonl"))
        ? fs.readFileSync(at("calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [],
    picks: () => JSON.parse(fs.readFileSync(at("picks.json"), "utf8")).picks,
    setState: (patch) => {
      behaviour = { ...behaviour, ...patch }
      json("behaviour.json", behaviour)
    },
    setLive: (v) => fs.writeFileSync(liveAt, JSON.stringify(v)),
    removeLive: () => fs.rmSync(liveAt, { force: true }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}

const opts = (more = {}) => K.mergeOptions({ providers: ["relay"], maxRetries: 0, retryDelayMs: 0, commandTimeoutMs: 8_000, ...more })

// ---- the Free only rule ----------------------------------------------------

test("isFreeModel: the vendor's word, a $0 price on this provider, or an id ending in :free", () => {
  assert.equal(K.isFreeModel(m("a", { Free: true })), true, "Free")
  assert.equal(K.isFreeModel(m("b", { Price: paid(0) })), true, "priced at 0")
  assert.equal(K.isFreeModel(m("c:free")), true, "id ends in :free")
  assert.equal(K.isFreeModel(m("vendor/D:FREE")), true, "case does not matter")
  assert.equal(K.isFreeModel(m("paid", { Price: paid(3) })), false)
  assert.equal(K.isFreeModel(m("unpriced")), false, "a model nothing prices is not free")
  assert.equal(K.isFreeModel(m("freedom-7b")), false, "free inside a name is not :free")
  assert.equal(K.isFreeModel(m("x", { Rate: 0 })), false, "a rate of 0 is not free")
  assert.equal(K.isFreeModel(m("img", { Free: true, Draws: true })), false, "an image model is not a chat model")
  assert.equal(K.isFreeModel(m("emb", { Free: true, Serves: "embedding" })), false)
  assert.equal(K.isFreeModel(null), false)
})

test("freeIds keeps the list's order and each id once", () => {
  const live = { models: [m("a:free"), m("paid"), m("b", { Free: true }), m("a:free"), m("c", { Price: paid(0) })] }
  assert.deepEqual(K.freeIds(live), ["a:free", "b", "c"])
  assert.deepEqual(K.freeIds({}), [])
  assert.deepEqual(K.freeIds(null), [])
})

// ---- parsing the command line's output ---------------------------------------

test("parseTestOutput reads ✓ and ✗ lines as the command line prints them", () => {
  const text = [
    "  ✓ openai     410 ms · qwen/qwen3.8-27b:free",
    "  ✗ openai     deepseek/deepseek-v4:free · 503 · no available channel",
    "  ✗ anthropic  kimi-k3 · model not found",
    "  ✓ responses  1,204 ms · gpt-6",
    "",
    "  ✗ openai     x · 401 · Invalid API key · and more",
  ].join("\n")
  const r = K.parseTestOutput(text)
  assert.deepEqual(r.ok, ["qwen/qwen3.8-27b:free", "gpt-6"])
  assert.deepEqual(r.failed, [
    { model: "deepseek/deepseek-v4:free", status: 503, error: "no available channel" },
    { model: "kimi-k3", status: 0, error: "model not found" },
    { model: "x", status: 401, error: "Invalid API key · and more" },
  ])
})

test("parseTestOutput is not fooled by colour codes", () => {
  const c = (s) => `\x1b[32m${s}\x1b[0m`
  const text = `  ${c("✓")} ${c("openai")}     ${c("410 ms · qwen/qwen3.8-27b:free")}\n  ${c("✗")} ${c("openai")}     ${c("deepseek-v4:free · 503 · down")}\n`
  const r = K.parseTestOutput(text)
  assert.deepEqual(r.ok, ["qwen/qwen3.8-27b:free"])
  assert.deepEqual(r.failed, [{ model: "deepseek-v4:free", status: 503, error: "down" }])
})

test("parseRefreshOutput reads the count and the host off the first line", () => {
  assert.deepEqual(K.parseRefreshOutput("  ✓ 312 models from openrouter.ai\n  …"), { count: 312, from: "openrouter.ai" })
  assert.deepEqual(K.parseRefreshOutput("  ✓ 1 model from relay.example\n"), { count: 1, from: "relay.example" })
  assert.equal(K.parseRefreshOutput("  ! couldn't list its models\n"), null)
  assert.equal(K.parseRefreshOutput(""), null)
})

// ---- the four steps, through a real child process ----------------------------

test("the four steps: refresh, keep the free ones, test them, save those that answered", async () => {
  const live = {
    fetched: new Date().toISOString(),
    base: "https://relay.example/v1",
    models: [
      m("qwen/qwen3.8-27b:free"),
      m("openai/gpt-6", { Price: paid(3) }), // paid: never tested, never saved
      m("deepseek/deepseek-v4:free"),
      m("plan/given", { Free: true }),
      m("zero/priced-nothing", { Price: paid(0) }),
      m("paid-model-1", { Price: paid(1) }),
    ],
  }
  const f = fakeMagpie({ live, failing: ["deepseek/deepseek-v4:free"] })
  try {
    const steps = []
    const report = await K.runOnce({ opts: opts(), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl, onStep: (s) => steps.push(s) })
    // 1. refresh: the command behind the editor's Fetch models button
    assert.deepEqual(f.calls()[0].args, ["provider", "refresh", "relay"])
    assert.equal(report.listed, 6)
    // 2. Free only: the four free models, and only those, are the candidates
    assert.equal(report.free, 4)
    // 3. Test models: each candidate gets one tiny request, sent by magpie itself
    assert.deepEqual(f.calls()[1].args, ["provider", "test", "relay", "qwen/qwen3.8-27b:free", "deepseek/deepseek-v4:free", "plan/given", "zero/priced-nothing"])
    assert.equal(report.tested, 4)
    assert.equal(report.ok, 3)
    assert.equal(report.failed, 1)
    assert.equal(report.failedModels[0].status, 503)
    // 4. Working only + Save: the picks are the candidates that answered
    assert.deepEqual(f.calls()[2].args, ["provider", "models", "relay", "qwen/qwen3.8-27b:free", "plan/given", "zero/priced-nothing"])
    assert.deepEqual(f.picks(), ["qwen/qwen3.8-27b:free", "plan/given", "zero/priced-nothing"])
    assert.equal(report.kept, 3)
    assert.deepEqual(steps, ["获取模型", "从 6 个模型里筛出免费的", "测试 4 个模型", "保存 3 个可用的模型"])
  } finally {
    f.cleanup()
  }
})

test("every command is asked with NO_COLOR, and inherits the host's environment", async () => {
  const f = fakeMagpie({ live: { models: [m("a:free")] } })
  try {
    await K.runOnce({ opts: opts(), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl })
    for (const c of f.calls()) {
      assert.equal(c.color, "1", "NO_COLOR=1: plain text to parse")
      assert.equal(c.inherited, "yes", "the environment magpie runs with is passed on")
    }
    // the list is read from where magpie keeps it: <XDG_CACHE_HOME>/magpie/models/<id>/.json
    assert.equal(K.liveFile(opts(), "relay", { XDG_CACHE_HOME: "/x" }), "/x/magpie/models/relay/.json")
  } finally {
    f.cleanup()
  }
})

test("no free model in the list: nothing is tested, and Select none is saved", async () => {
  const f = fakeMagpie({ live: { models: [m("gpt-5", { Price: paid(1) }), m("gpt-5-mini", { Price: paid(1) })] } })
  try {
    const report = await K.runOnce({ opts: opts(), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl })
    assert.equal(report.free, 0)
    assert.equal(report.tested, 0)
    assert.equal(f.calls().filter((c) => c.args[1] === "test").length, 0, "nothing to test")
    // an empty models list alone would mean "serve the vendor's list": none says none
    assert.deepEqual(f.calls().at(-1).args, ["provider", "models", "relay", "none"])
    assert.deepEqual(f.picks(), [])
    assert.match(report.note, /没有免费/)
  } finally {
    f.cleanup()
  }
})

test("every free model fails: as told, Select none is saved", async () => {
  const f = fakeMagpie({ live: { models: [m("a:free"), m("b:free"), m("paid", { Price: paid(1) })] }, failing: ["a:free", "b:free"] })
  try {
    const report = await K.runOnce({ opts: opts(), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl })
    assert.equal(report.tested, 2)
    assert.equal(report.failed, 2)
    assert.deepEqual(f.calls().at(-1).args, ["provider", "models", "relay", "none"])
    assert.deepEqual(f.picks(), [])
    assert.match(report.note, /照实保存空列表/)
  } finally {
    f.cleanup()
  }
})

test("many free models are tested in batches, and the picks are still one list", async () => {
  const ids = Array.from({ length: 30 }, (_, i) => `vendor/free-model-${i + 1}:free`)
  const failing = ids.filter((_, i) => i % 5 === 0) // every 5th fails
  const f = fakeMagpie({ live: { models: ids.map((id) => m(id)) }, failing })
  try {
    const report = await K.runOnce({ opts: opts({ testBatchSize: 10 }), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl })
    const tests = f.calls().filter((c) => c.args[1] === "test")
    assert.deepEqual(
      tests.map((c) => c.args.length - 3),
      [10, 10, 10],
    )
    assert.equal(report.tested, 30)
    assert.equal(report.ok, 24)
    // every free model that answered is kept, past the 24 magpie serves by default
    assert.equal(f.picks().length, 24)
    assert.ok(!f.picks().includes(ids[0]))
    assert.equal(f.calls().at(-1).args.length - 3, 24)
  } finally {
    f.cleanup()
  }
})

test("a model whose test line never came is not picked: untested is not verified", async () => {
  // magpie printed a line for a and b but none for c (it was cut off before c's
  // turn): c is not known to answer, so it is not picked
  const f = fakeMagpie({ live: { models: [m("a:free"), m("b:free"), m("c:free")] }, failing: ["b:free"] })
  try {
    f.setState({ silent: ["c:free"] })
    const report = await K.runOnce({ opts: opts(), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl })
    assert.equal(report.ok, 1)
    assert.deepEqual(report.saved, ["a:free"])
    assert.deepEqual(f.picks(), ["a:free"])
    assert.deepEqual(report.failedModels.map((x) => x.model).sort(), ["b:free", "c:free"])
    assert.equal(report.failed, 2, "counted once each")
  } finally {
    f.cleanup()
  }
})

// ---- when a step fails, nothing is saved ------------------------------------

test("refresh fails: nothing is tested or saved, and the picks stay as they were", async () => {
  const f = fakeMagpie({ live: { models: [m("a:free")] } })
  try {
    f.setState({ down: true })
    await assert.rejects(K.runOnce({ opts: opts(), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl }), (e) => {
      assert.ok(e instanceof K.StepError)
      assert.equal(e.step, "refresh")
      assert.match(e.message, /获取模型失败.*relay is down/)
      return true
    })
    assert.equal(f.calls().length, 1, "it stopped at the first step")
    assert.deepEqual(f.picks(), ["old-pick"], "the provider keeps its picks")
  } finally {
    f.cleanup()
  }
})

test("tests can't run: nothing is saved", async () => {
  const f = fakeMagpie({ live: { models: [m("a:free")] } })
  try {
    f.setState({ testError: true })
    await assert.rejects(K.runOnce({ opts: opts(), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl }), /测试模型失败.*own-api/)
    assert.equal(f.calls().filter((c) => c.args[1] === "models").length, 0, "nothing saved")
    assert.deepEqual(f.picks(), ["old-pick"])
  } finally {
    f.cleanup()
  }
})

test("the save itself fails: said so, and the picks stay as they were", async () => {
  const f = fakeMagpie({ live: { models: [m("a:free")] } })
  try {
    f.setState({ saveError: true })
    await assert.rejects(K.runOnce({ opts: opts(), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl }), (e) => {
      assert.equal(e.step, "save")
      return true
    })
    assert.deepEqual(f.picks(), ["old-pick"])
  } finally {
    f.cleanup()
  }
})

test("a provider magpie doesn't know: refresh says so, nothing is saved", async () => {
  const f = fakeMagpie({ live: { models: [m("a:free")] } })
  try {
    f.setState({ unknown: ["nope"] })
    await assert.rejects(
      K.runOnce({ opts: opts(), id: "nope", fs, env: f.env, spawnImpl: f.spawnImpl }),
      (e) => {
        assert.equal(e.step, "refresh")
        assert.match(e.message, /获取模型失败.*magpie has no provider nope/)
        return true
      },
    )
    assert.equal(f.calls().length, 1, "stopped at the first step")
    assert.deepEqual(f.picks(), ["old-pick"])
  } finally {
    f.cleanup()
  }
})

test("no magpie to run: said once, never retried", async () => {
  let n = 0
  const spawnImpl = () => {
    n++
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    process.nextTick(() => child.emit("error", Object.assign(new Error("spawn magpie ENOENT"), { code: "ENOENT" })))
    return child
  }
  await assert.rejects(
    K.withRetries(() => K.runOnce({ opts: opts({ maxRetries: 3 }), id: "relay", fs, spawnImpl }), opts({ maxRetries: 3, retryDelayMs: 0 })),
    (e) => {
      assert.match(e.message, /找不到 magpie/)
      assert.equal(e.code, "no-magpie")
      return true
    },
  )
  assert.equal(n, 1, "asked once: a magpie that isn't there won't appear by asking")
})

test("a command that hangs is given up on, and nothing is saved", async () => {
  const f = fakeMagpie({ live: { models: [m("a:free")] } })
  try {
    f.setState({ hang: true })
    const t0 = Date.now()
    const got = await K.runOnce({ opts: opts({ commandTimeoutMs: 1500 }), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl }).then(
      () => null,
      (e) => e,
    )
    assert.ok(got instanceof K.StepError, "it gave up")
    assert.equal(got.step, "refresh")
    assert.equal(got.code, "timeout")
    assert.ok(Date.now() - t0 < 6000, "it did not wait for the whole hang")
    assert.equal(f.calls().length, 1)
    assert.deepEqual(f.picks(), ["old-pick"])
  } finally {
    f.cleanup()
  }
})

test("the list file is missing: said so, nothing is tested or saved, never retried", async () => {
  const f = fakeMagpie({ live: { models: [m("a:free")] } })
  try {
    f.removeLive()
    await assert.rejects(K.runOnce({ opts: opts(), id: "relay", fs, env: f.env, spawnImpl: f.spawnImpl }), (e) => {
      assert.equal(e.step, "free")
      assert.equal(e.code, "no-list")
      assert.match(e.message, /读不到 magpie 存的模型列表/)
      return true
    })
    assert.equal(f.calls().length, 1)
  } finally {
    f.cleanup()
  }
})

test("a failing step is retried; a step that cannot work is not", async () => {
  let n = 0
  const flaky = async () => {
    if (++n < 3) throw new K.StepError("refresh", "down", "failed")
    return "ok"
  }
  assert.equal(await K.withRetries(flaky, opts({ maxRetries: 2, retryDelayMs: 0 })), "ok")
  assert.equal(n, 3)

  let m2 = 0
  const noList = async () => {
    m2++
    throw new K.StepError("free", "no list", "no-list")
  }
  await assert.rejects(K.withRetries(noList, opts({ maxRetries: 5, retryDelayMs: 0 })), /no list/)
  assert.equal(m2, 1)
})

// ---- when it runs -----------------------------------------------------------

const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0)

test("it runs once the hour has come, and once per host", () => {
  const o = opts({ hour: 4 })
  // not due yet
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 3, 59), opts: o, lastRunOn: "", triedThisHost: false }), false)
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 4, 0), opts: o, lastRunOn: "", triedThisHost: false }), true)
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 23, 30), opts: o, lastRunOn: "", triedThisHost: false }), true)
  // this host already ran once: not again, whatever came of it
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 9, 0), opts: o, lastRunOn: "", triedThisHost: true }), false)
  // ran today and it worked: a fresh host doesn't run again (unless asked)
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 9, 0), opts: o, lastRunOn: "2026-12-19", triedThisHost: false }), false)
  // ran yesterday: a fresh host runs today
  assert.equal(K.shouldRun({ now: at(2026, 12, 20, 4, 0), opts: o, lastRunOn: "2026-12-19", triedThisHost: false }), true)
  // a day every provider failed is tried once by this host, but a new host
  // (the user fixed something, restarted) runs again once it is due
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 9, 0), opts: o, lastRunOn: "", triedThisHost: false }), true, "a failed day does not lock a fresh host out")
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 9, 1), opts: o, lastRunOn: "", triedThisHost: true }), false, "but the same host does not retry")
  // unless asked to run again when the host starts
  const again = opts({ hour: 4, runOnStartIfDoneToday: true })
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 9, 0), opts: again, lastRunOn: "2026-12-19", triedThisHost: false }), true)
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 9, 0), opts: again, lastRunOn: "2026-12-19", triedThisHost: true }), false)
  // the host restarting after the hour, never having run today: it runs
  assert.equal(K.shouldRun({ now: at(2026, 12, 19, 11, 5), opts: o, lastRunOn: "2026-12-18", triedThisHost: false }), true)
})

test("jitter moves today's time by a fixed amount that never goes back", () => {
  const o = opts({ hour: 4, jitterMinutes: 30 })
  const due = K.dueAt(at(2026, 12, 19, 0, 0), o)
  assert.equal(due.getHours(), 4)
  assert.ok(due.getMinutes() >= 0 && due.getMinutes() <= 30)
  for (const mi of [0, 10, 20, 35, 50]) assert.equal(+K.dueAt(at(2026, 12, 19, 4, mi), o), +due, "the same moment all day")
})

test("nextDelay waits for the hour, then ticks", () => {
  const o = opts({ hour: 4, tickMs: 60_000 })
  assert.equal(K.nextDelay({ now: at(2026, 12, 19, 3, 59), opts: o }), 60_000)
  assert.equal(K.nextDelay({ now: at(2026, 12, 19, 3, 0), opts: o }), 60_000)
  assert.equal(K.nextDelay({ now: at(2026, 12, 19, 5, 0), opts: o }), 60_000)
})

// ---- the timezone: hour is a clock time in a place, not in the container ----
//
// The case this is for: magpie in a container runs on UTC, the person thinks in
// their own clock. hour 4 with timezone Asia/Shanghai means 04:00 in Beijing,
// which is 20:00 the day before in UTC.

// utc makes a Date from a UTC clock time
const utc = (y, mo, d, h, mi) => new Date(Date.UTC(y, mo - 1, d, h, mi, 0, 0))

test("localDay is the day in the configured timezone, not the container's", () => {
  // 2026-12-19 01:30 in Beijing is still 2026-12-18 in UTC
  const d = utc(2026, 12, 18, 17, 30)
  assert.equal(K.localDay(d, "Asia/Shanghai"), "2026-12-19")
  assert.equal(K.localDay(d, "UTC"), "2026-12-18")
  assert.equal(K.localDay(d, "America/New_York"), "2026-12-18", "12:30 in New York")
  // 2026-12-19 02:00 in Beijing: the 19th there and in UTC
  const e = utc(2026, 12, 18, 18, 0)
  assert.equal(K.localDay(e, "Asia/Shanghai"), "2026-12-19")
  assert.equal(K.localDay(e, "UTC"), "2026-12-18")
  assert.equal(K.localDay(e, "Pacific/Kiritimati"), "2026-12-19", "UTC+14")
  assert.equal(K.localDay(e, "Pacific/Pago_Pago"), "2026-12-18", "UTC-11")
})

test("dueAt is hour o'clock in the configured timezone", () => {
  // hour 4 in Beijing on 2026-12-19 is 2026-12-18 20:00 UTC
  const now = utc(2026, 12, 18, 0, 0) // any moment on Beijing's 19th after 08:00… take one
  const at = K.dueAt(utc(2026, 12, 19, 2, 0), { hour: 4, jitterMinutes: 0, timezone: "Asia/Shanghai" })
  assert.equal(+at, +utc(2026, 12, 18, 20, 0), "04:00 in Beijing")
  void now
  // the same hour in the container's own zone
  const localAt = K.dueAt(utc(2026, 12, 19, 2, 0), { hour: 4, jitterMinutes: 0, timezone: "UTC" })
  assert.equal(+localAt, +utc(2026, 12, 19, 4, 0), "04:00 UTC")
  // a half-hour zone: 04:30 in Delhi is 23:00 UTC the day before
  const delhi = K.dueAt(utc(2026, 12, 19, 2, 0), { hour: 4, jitterMinutes: 0, timezone: "Asia/Kolkata" })
  assert.equal(+delhi, +utc(2026, 12, 18, 22, 30), "04:00 in Delhi (UTC+5:30)")
  // "today" is the day in that zone too: at 01:00 Beijing on the 19th it is the 18th in UTC,
  // and the next due time is still the 19th's 04:00 in Beijing
  const early = K.dueAt(utc(2026, 12, 18, 17, 0), { hour: 4, jitterMinutes: 0, timezone: "Asia/Shanghai" })
  assert.equal(+early, +utc(2026, 12, 18, 20, 0))
  // a zone with daylight saving: 04:00 Berlin on a summer day is 02:00 UTC
  const summer = K.dueAt(utc(2026, 6, 15, 10, 0), { hour: 4, jitterMinutes: 0, timezone: "Europe/Berlin" })
  assert.equal(+summer, +utc(2026, 6, 15, 2, 0), "04:00 in Berlin in June (CEST, UTC+2)")
  const winter = K.dueAt(utc(2026, 12, 15, 10, 0), { hour: 4, jitterMinutes: 0, timezone: "Europe/Berlin" })
  assert.equal(+winter, +utc(2026, 12, 15, 3, 0), "04:00 in Berlin in December (CET, UTC+1)")
})

test("the day a run counts on is the day in the timezone", () => {
  // It ran at 04:05 Beijing on the 19th (= 20:05 UTC on the 18th): that is the 19th
  // in Beijing, so a look at 21:00 UTC (05:00 Beijing) sees it as done today.
  const o = opts({ hour: 4, timezone: "Asia/Shanghai" })
  const state = { lastRunOn: "2026-12-19", lastTryOn: "2026-12-19" }
  assert.equal(K.shouldRun({ now: utc(2026, 12, 18, 21, 0), opts: o, ...state }), false, "ran today (Beijing)")
  // and at 20:30 UTC on the 19th (= 04:30 Beijing on the 20th) it is a new day
  assert.equal(K.shouldRun({ now: utc(2026, 12, 19, 20, 30), opts: o, ...state }), true, "a new day in Beijing")
  // not yet 04:00 Beijing on the 19th: not due
  assert.equal(K.shouldRun({ now: utc(2026, 12, 18, 19, 59), opts: o, lastRunOn: "", lastTryOn: "" }), false)
  assert.equal(K.shouldRun({ now: utc(2026, 12, 18, 20, 0), opts: o, lastRunOn: "", lastTryOn: "" }), true, "04:00 sharp in Beijing")
})

test("the case from the container: hour 14 was set meaning Beijing, the clock was UTC", () => {
  // 2026-12-19 06:10 UTC is 14:10 in Beijing. With hour 14 and no timezone
  // (the container's UTC) that is 8 hours off; with the default timezone it is due now.
  const now = utc(2026, 12, 19, 6, 10)
  assert.equal(K.shouldRun({ now, opts: opts({ hour: 14, timezone: "UTC" }), lastRunOn: "", lastTryOn: "" }), false, "14:00 UTC is still to come")
  assert.equal(K.shouldRun({ now, opts: opts({ hour: 14, timezone: "Asia/Shanghai" }), lastRunOn: "", lastTryOn: "" }), true, "14:00 in Beijing has passed")
})

test("timezone option: a name Intl knows, else local, else the default", () => {
  assert.equal(K.mergeOptions({}).timezone, "Asia/Shanghai", "the default: where the containers aren't")
  assert.equal(K.mergeOptions({ timezone: "Europe/Berlin" }).timezone, "Europe/Berlin")
  assert.equal(K.mergeOptions({ timezone: "  utc  " }).timezone.toUpperCase(), "UTC", "case does not matter")
  assert.equal(K.mergeOptions({ timezone: "local" }).timezone, "local")
  assert.equal(K.mergeOptions({ timezone: "Mars/Olympus_Mons" }).timezone, "Asia/Shanghai", "not a zone: the default, never a crash")
  assert.equal(K.mergeOptions({ timezone: 5 }).timezone, "Asia/Shanghai")
})

test("localDay is the calendar day", () => {
  assert.equal(K.localDay(at(2026, 1, 5, 23, 59)), "2026-01-05")
  assert.equal(K.localDay(at(2026, 12, 31, 0, 0)), "2026-12-31")
})

// ---- options, paths -----------------------------------------------------------

test("options fall back to their defaults when missing or of the wrong type", () => {
  assert.deepEqual(K.mergeOptions(undefined), K.mergeOptions({}))
  const o = K.mergeOptions({ providers: ["a", " a ", "", 5, "b"], hour: "7", jitterMinutes: 999, testBatchSize: 1.5, enabled: "yes" })
  assert.deepEqual(o.providers, ["a", "b"])
  assert.equal(o.hour, 7)
  assert.equal(o.jitterMinutes, K.DEFAULTS.jitterMinutes, "out of range: the default")
  assert.equal(o.testBatchSize, K.DEFAULTS.testBatchSize, "not an integer: the default")
  assert.equal(o.enabled, true)
  assert.equal(K.mergeOptions({ maxRetries: 0 }).maxRetries, 0)
  assert.equal(K.mergeOptions({ hour: 24 }).hour, K.DEFAULTS.hour)
})

test("magpie is the host's own executable (MAGPIE_EXE), else the one on the PATH", () => {
  assert.equal(K.magpieExe(opts(), { MAGPIE_EXE: "/opt/magpie/bin/magpie" }), "/opt/magpie/bin/magpie")
  assert.equal(K.magpieExe(opts(), {}), "magpie", "no MAGPIE_EXE: the PATH")
  assert.equal(K.magpieExe(opts({ magpieExe: "/mine/magpie" }), { MAGPIE_EXE: "/opt/magpie" }), "/mine/magpie", "the option wins")
})

test("the cache folder is XDG_CACHE_HOME/magpie, else ~/.cache/magpie, as magpie finds it", () => {
  assert.equal(K.cacheDir(opts(), { XDG_CACHE_HOME: "/x/" }), "/x/magpie")
  assert.equal(K.cacheDir(opts(), { HOME: "/home/me/" }), "/home/me/.cache/magpie")
  assert.equal(K.cacheDir(opts({ cacheDir: "/elsewhere" }), {}), "/elsewhere")
})

// ---- state ------------------------------------------------------------------

test("state remembers the day it ran, and survives the host restarting", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmk-"))
  try {
    const s0 = K.readState(fs, dir)
    assert.equal(s0.lastRunOn, "")
    K.writeState(fs, dir, { ...s0, lastRunOn: "2026-12-19" })
    assert.equal(K.readState(fs, dir).lastRunOn, "2026-12-19")
    // a day every provider failed writes no day: the next host may run again
    K.writeState(fs, dir, { ...s0, lastRunOn: "" })
    assert.equal(K.readState(fs, dir).lastRunOn, "")
    // a damaged file reads as "never ran", which runs once more, never never
    fs.writeFileSync(K.stateFile(dir), "{not json")
    assert.equal(K.readState(fs, dir).lastRunOn, "")
    // a day that isn't a date is no day
    fs.writeFileSync(K.stateFile(dir), JSON.stringify({ lastRunOn: 20261219 }))
    assert.equal(K.readState(fs, dir).lastRunOn, "")
    // a state file from the version that kept lastTryOn still reads fine
    fs.writeFileSync(K.stateFile(dir), JSON.stringify({ lastRunOn: "2026-12-18", lastTryOn: "2026-12-19" }))
    assert.equal(K.readState(fs, dir).lastRunOn, "2026-12-18")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("workingPicks keeps what answered and what wasn't tested; it unpicks what failed", () => {
  const c = ["a", "b", "c", "d"]
  const f = (model) => ({ model, status: 404, error: "x" })
  assert.deepEqual(K.workingPicks(c, [f("a"), f("b")]), ["c", "d"])
  assert.deepEqual(K.workingPicks(c, []), c)
  assert.deepEqual(K.workingPicks(c, c.map(f)), [])
})

// ---- the plugin function ----------------------------------------------------

test("the plugin function never throws, whatever it is given", async () => {
  const inputs = [
    undefined,
    null,
    {},
    { directory: 5 },
    { directory: null, client: null },
    { client: { app: { log: () => { throw new Error("log broke") } } } },
    { client: { app: { log: async () => { throw new Error("log rejected") } } } },
    { client: { app: { log: () => Promise.reject(new Error("log rejected 2")) } } },
  ]
  const optionss = [undefined, null, 5, "text", [], { providers: "openrouter" }, { providers: [null, 5], hour: "x" }, { enabled: true, providers: ["a"] }]
  const escaped = []
  const onUnhandled = (r) => escaped.push(r)
  process.on("unhandledRejection", onUnhandled)
  try {
    for (const input of inputs) {
      for (const o of optionss) {
        assert.deepEqual(await plugin.server(input, o), {}, `input ${JSON.stringify(input)} options ${JSON.stringify(o)}`)
      }
    }
    await new Promise((r) => setTimeout(r, 20))
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
  assert.deepEqual(escaped.map(String), [], "no rejection got away from the plugin")
})

test("unconfigured: it says what it needs, and runs nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmk-"))
  const logs = []
  const input = { directory: dir, client: { app: { log: async (o) => logs.push(o) } } }
  try {
    await plugin.server(input, {})
    assert.ok(logs.some((l) => /providers/.test(l.message)))
    assert.ok(logs.every((l) => l.service === "free-models-keeper"))
    logs.length = 0
    await plugin.server(input, { enabled: false })
    assert.equal(logs.length, 1)
    assert.match(logs[0].message, /已按选项关闭/)
    // no key, no permission: nothing to set up beyond naming the providers
    logs.length = 0
    await plugin.server(input, { providers: ["relay"], startDelayMs: 3_600_000 })
    assert.match(logs.at(-1).message, /已就绪.*relay/)
    assert.doesNotMatch(
      logs.map((l) => l.message).join("\n"),
      /密钥|gateway-key|admin/,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
