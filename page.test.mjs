// Runs the plugin's page and panel scripts (the real files, as served) against
// the small DOM in test/dom.mjs, with a magpie stand-in. It catches a script
// that throws on load (which is what made magpie say "stopped working") and
// checks what a save would actually write.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { fileURLToPath } from "node:url"
import { makeDom, findAll, tick } from "./test/dom.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = here
const pageJS = fs.readFileSync(path.join(root, "page", "index.js"), "utf8")
const panelJS = fs.readFileSync(path.join(root, "ui", "provider.js"), "utf8")
const pageHTML = fs.readFileSync(path.join(root, "page", "index.html"), "utf8")
const panelHTML = fs.readFileSync(path.join(root, "ui", "provider.html"), "utf8")

// the pages load the bridge by this relative path, which is the one magpie
// inlines (a leading slash is left as an external request and 404s)
test("both pages load the bridge by the relative path magpie inlines", () => {
  for (const html of [pageHTML, panelHTML]) {
    assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/)
    assert.doesNotMatch(html, /src="\/_magpie\/bridge\.js"/)
  }
})

// nothing top-level awaits: magpie inlines the script as a classic script
test("both page scripts parse as classic scripts", () => {
  for (const [name, src] of [
    ["page/index.js", pageJS],
    ["ui/provider.js", panelJS],
  ]) {
    assert.doesNotThrow(() => new vm.Script(src, { filename: name }), name)
  }
})

const run = async ({ src, ids, classes, roots, context, options, providers }) => {
  const dom = makeDom(ids, classes, roots)
  let saved = null
  // the provider list magpie answers with: tests may replace it while the page
  // is open (a provider added on the Providers page)
  const listed = { value: providers || [] }
  // the visibility callbacks the page registered with the bridge
  const watchers = []
  const magpie = {
    ready: Promise.resolve(),
    context: context || {},
    visible: true,
    onVisibility: (fn) => {
      watchers.push(fn)
      return () => {
        const i = watchers.indexOf(fn)
        if (i >= 0) watchers.splice(i, 1)
      }
    },
    options: {
      get: async () => options,
      set: async (o) => {
        saved = o
        return o
      },
    },
    read: async (name) => {
      assert.equal(name, "providers:list")
      return listed.value
    },
  }
  // a timer the scripts can set (the page looks again now and then) that does
  // not hold the test process open
  const softInterval = (fn, ms) => {
    const t = setInterval(fn, ms)
    if (t.unref) t.unref()
    return t
  }
  const sandbox = {
    document: dom.document,
    window: dom.window,
    magpie,
    setTimeout,
    clearTimeout,
    setInterval: softInterval,
    clearInterval,
    console,
  }
  sandbox.globalThis = sandbox
  await vm.runInNewContext(src, sandbox, { filename: "script.js" })
  await tick()
  // getSaved: the saved value as a plain host object (the script's own object
  // is from the sandbox's realm, so its prototype is not this one's)
  const getSaved = () => (saved === null ? null : JSON.parse(JSON.stringify(saved)))
  // what the bridge does when the reader comes back to this page
  const setVisible = async (visible) => {
    for (const fn of watchers.slice()) fn(!!visible)
    await tick()
  }
  const setListed = (next) => {
    listed.value = next
  }
  return { ...dom, getSaved, sandbox, setVisible, setListed, watchers }
}

const pageIds = ["tz", "list", "status", "save"]
const panelIds = ["on", "treatFree", "times", "add", "saved", "save"]

test("the page lists every provider and saves a schedule for each", async () => {
  const providers = [
    { id: "nvidia", name: "NVIDIA NIM" },
    { id: "workbuddy-2", name: "workbuddy" },
    { id: "agentrouter", name: "AgentRouter" },
    { id: "cline", name: "Cline" },
  ]
  const options = { enabled: true, schedules: {}, timezone: "Asia/Shanghai" }
  const r = await run({ src: pageJS, ids: pageIds, options, providers })
  const cards = findAll(r.byId.get("list"), "fmk-card")
  assert.equal(cards.length, 4)
  const names = cards.map((c) => findAll(c, "fmk-card-id")[0].textContent)
  assert.deepEqual(names, ["agentrouter", "cline", "nvidia", "workbuddy-2"])

  // tick two providers on, give one a time, save
  const box = (i) => cards[i]
  const cb = (card) => {
    const sw = findAll(card, "fmk-switch")[0]
    return sw.children[0]
  }
  cb(box(2)).checked = true
  cb(box(2)).onchange()
  cb(box(3)).checked = true
  cb(box(3)).onchange()
  const addBtns = findAll(box(3), "fmk-add")
  addBtns[0].onclick()
  const times = findAll(box(3), "fmk-time")
  const input = times[0].children[0]
  input.value = "21:30"
  input.onchange()

  r.byId.get("save").onclick()
  await tick()
  const out = r.getSaved()
  assert.equal(out.schedules["nvidia"].enabled, true)
  assert.equal(out.schedules["workbuddy-2"].enabled, true)
  // enabled with a time typed in
  assert.deepEqual(out.schedules["workbuddy-2"].times, ["21:30"])
  assert.equal(out.schedules["workbuddy-2"].treatAsFree, false)
  // enabled but no time typed in: 04:00 so the backend does not drop it
  assert.deepEqual(out.schedules["nvidia"].times, ["04:00"])
  // untouched providers are not written
  assert.equal(out.schedules["cline"], undefined)
  assert.equal(out.schedules["agentrouter"], undefined)
  assert.equal(r.byId.get("status").textContent, "已保存")
})

test("the page keeps schedules of providers it does not list, and merges with the server copy", async () => {
  // the server copy gained a provider while the page was open
  const options = {
    enabled: true,
    schedules: { ghost: { enabled: true, times: ["01:00"] } },
    timezone: "Asia/Shanghai",
    testBatchSize: 10,
  }
  const providers = [{ id: "nvidia", name: "NVIDIA NIM" }]
  const r = await run({ src: pageJS, ids: pageIds, options, providers })
  // the server's value changes underneath (another panel saved)
  const live = {
    enabled: true,
    schedules: { ghost: { enabled: true, times: ["01:00"] }, cline: { enabled: true, times: ["02:00"] } },
    timezone: "Asia/Shanghai",
    testBatchSize: 10,
  }
  r.sandbox.magpie.options.get = async () => live

  const cards = findAll(r.byId.get("list"), "fmk-card")
  const card = cards.find((c) => findAll(c, "fmk-card-id")[0].textContent === "nvidia")
  assert.ok(card, "nvidia has a card")
  const cb = findAll(card, "fmk-switch")[0].children[0]
  cb.checked = true
  cb.onchange()
  r.byId.get("save").onclick()
  await tick()
  const out = r.getSaved()
  assert.deepEqual(out.schedules["ghost"], { enabled: true, times: ["01:00"], treatAsFree: false })
  assert.deepEqual(out.schedules["cline"], { enabled: true, times: ["02:00"] })
  assert.deepEqual(out.schedules["nvidia"], { enabled: true, times: ["04:00"], treatAsFree: false })
  assert.equal(out.testBatchSize, 10, "unrelated options survive")
})

test("the page does not throw when there are no providers", async () => {
  const r = await run({ src: pageJS, ids: pageIds, options: {}, providers: [] })
  const hint = findAll(r.byId.get("list"), "fmk-hint")
  assert.equal(hint.length, 1)
  assert.equal(r.byId.get("tz").value, "Asia/Shanghai")
})

test("the page survives options.get returning null", async () => {
  const r = await run({ src: pageJS, ids: pageIds, options: null, providers: [{ id: "x", name: "X" }] })
  assert.equal(findAll(r.byId.get("list"), "fmk-card").length, 1)
  r.byId.get("save").onclick()
  await tick()
  // x is off with no time: nothing to write for it, but the save still worked
  assert.equal(r.getSaved().schedules.x, undefined)
  assert.equal(r.byId.get("status").textContent, "已保存")
})

test("the panel edits only its own provider", async () => {
  const options = {
    enabled: true,
    schedules: {
      nvidia: { enabled: true, times: ["04:00"] },
      "workbuddy-2": { enabled: true, times: ["05:00"] },
    },
    timezone: "Asia/Shanghai",
  }
  const r = await run({
    src: panelJS,
    ids: panelIds,
    roots: ["fmk"],
    context: { provider: { id: "workbuddy-2", name: "workbuddy" } },
    options,
  })
  assert.equal(r.byId.get("on").checked, true)
  assert.equal(findAll(r.byId.get("times"), "fmk-time").length, 1)

  r.byId.get("on").checked = false
  r.byId.get("on").onchange()
  r.byId.get("save").onclick()
  await tick()
  const out = r.getSaved()
  // nvidia untouched
  assert.deepEqual(out.schedules.nvidia, { enabled: true, times: ["04:00"] })
  // workbuddy-2 off but still has its time
  assert.deepEqual(out.schedules["workbuddy-2"], { enabled: false, times: ["05:00"], treatAsFree: false })
  assert.equal(r.byId.get("saved").textContent, "已保存")
})

test("the panel drops a provider that is off and has no times", async () => {
  const options = { enabled: true, schedules: { nvidia: { enabled: true, times: ["04:00"] } } }
  const r = await run({
    src: panelJS,
    ids: panelIds,
    roots: ["fmk"],
    context: { provider: { id: "cline", name: "Cline" } },
    options,
  })
  assert.equal(r.byId.get("on").checked, false)
  r.byId.get("save").onclick()
  await tick()
  assert.equal(r.getSaved().schedules.cline, undefined)
  assert.deepEqual(r.getSaved().schedules.nvidia, { enabled: true, times: ["04:00"] })
})

test("a panel shown without a provider says so instead of throwing", async () => {
  const r = await run({
    src: panelJS,
    ids: panelIds,
    roots: ["fmk"],
    context: {},
    options: {},
  })
  const rootEl = r.sandbox.document.querySelector(".fmk")
  assert.ok(rootEl, "the fmk root exists")
  assert.match(rootEl.textContent, /这个面板需要一个供应商/)
})

test("a save that the server refuses shows the message, not a crash", async () => {  const options = { enabled: true, schedules: {} }
  const dom = makeDom(panelIds, {}, ["fmk"])
  const magpie = {
    ready: Promise.resolve(),
    context: { provider: { id: "nvidia", name: "NVIDIA NIM" } },
    options: {
      get: async () => options,
      set: async () => {
        throw new Error("a page sets its options once a second at most")
      },
    },
    read: async () => [],
  }
  const sandbox = { document: dom.document, magpie, setTimeout, clearTimeout, console }
  sandbox.globalThis = sandbox
  await vm.runInNewContext(panelJS, sandbox, { filename: "provider.js" })
  await tick()
  dom.byId.get("on").checked = true
  dom.byId.get("on").onchange()
  dom.byId.get("save").onclick()
  await tick()
  assert.match(dom.byId.get("saved").textContent, /保存失败：a page sets its options/)
})

// —— the two sides stay in step ————————————————————————————————

test("a provider added on the Providers page shows on the plugin page when it comes back", async () => {
  const providers = [{ id: "nvidia", name: "NVIDIA NIM" }]
  const options = { enabled: true, schedules: {}, timezone: "Asia/Shanghai" }
  const r = await run({ src: pageJS, ids: pageIds, options, providers })
  assert.equal(findAll(r.byId.get("list"), "fmk-card").length, 1)

  // the reader adds a provider there and comes back here
  r.setListed([...providers, { id: "mine", name: "My Provider" }])
  await r.setVisible(true)

  const cards = findAll(r.byId.get("list"), "fmk-card")
  assert.equal(cards.length, 2)
  const ids = cards.map((c) => findAll(c, "fmk-card-id")[0].textContent)
  assert.deepEqual(ids, ["mine", "nvidia"])
  const name = findAll(cards[0], "fmk-card-name")[0].textContent
  assert.equal(name, "My Provider")
})

test("a provider the list answers without a name still gets a card", async () => {
  const r = await run({
    src: pageJS,
    ids: pageIds,
    options: {},
    providers: [{ id: "plain" }],
  })
  const cards = findAll(r.byId.get("list"), "fmk-card")
  assert.equal(cards.length, 1)
  assert.equal(findAll(cards[0], "fmk-card-name")[0].textContent, "plain")
})

test("a schedule the panel saved shows on the plugin page, and a drafted edit survives", async () => {
  const options = {
    enabled: true,
    schedules: { nvidia: { enabled: true, times: ["04:00"] } },
    timezone: "Asia/Shanghai",
  }
  const providers = [
    { id: "cline", name: "Cline" },
    { id: "nvidia", name: "NVIDIA NIM" },
  ]
  const r = await run({ src: pageJS, ids: pageIds, options, providers })
  const byId = (pid) =>
    findAll(r.byId.get("list"), "fmk-card").find(
      (c) => findAll(c, "fmk-card-id")[0].textContent === pid,
    )

  // the reader turns cline on here and has not saved yet
  const clineSwitch = findAll(byId("cline"), "fmk-switch")[0].children[0]
  clineSwitch.checked = true
  clineSwitch.onchange()

  // meanwhile the panel in nvidia's editor saves 05:30
  r.sandbox.magpie.options.get = async () => ({
    ...options,
    schedules: { nvidia: { enabled: true, times: ["05:30"] } },
  })
  await r.setVisible(true)

  // nvidia takes what the panel saved
  const nvTimes = findAll(byId("nvidia"), "fmk-time")
  assert.equal(nvTimes.length, 1)
  assert.equal(nvTimes[0].children[0].value, "05:30")
  // cline still shows what the reader set here, unsaved
  assert.equal(findAll(byId("cline"), "fmk-switch")[0].children[0].checked, true)
})

test("the panel shows a time the plugin page saved when it comes back", async () => {
  const options = {
    enabled: true,
    schedules: { nvidia: { enabled: true, times: ["04:00"] } },
  }
  let live = options
  const r = await run({
    src: panelJS,
    ids: panelIds,
    roots: ["fmk"],
    context: { provider: { id: "nvidia", name: "NVIDIA NIM" } },
    options,
  })
  // the page saved 06:15 for the same provider
  r.sandbox.magpie.options.get = async () => ({
    ...options,
    schedules: { nvidia: { enabled: true, times: ["06:15"] } },
  })
  await r.setVisible(true)
  assert.equal(findAll(r.byId.get("times"), "fmk-time")[0].children[0].value, "06:15")
})

test("the panel keeps what the reader changed here while the page saves elsewhere", async () => {
  const options = {
    enabled: true,
    schedules: { nvidia: { enabled: true, times: ["04:00"] } },
  }
  const r = await run({
    src: panelJS,
    ids: panelIds,
    roots: ["fmk"],
    context: { provider: { id: "nvidia", name: "NVIDIA NIM" } },
    options,
  })
  // the reader adds a time here, not saved
  r.byId.get("add").onclick()
  // the page saves another time
  r.sandbox.magpie.options.get = async () => ({
    ...options,
    schedules: { nvidia: { enabled: true, times: ["07:00"] } },
  })
  await r.setVisible(true)
  const values = findAll(r.byId.get("times"), "fmk-time").map((x) => x.children[0].value)
  assert.deepEqual(values, ["04:00", "04:00"], "the unsaved add is still there")
  assert.equal(r.byId.get("saved").textContent, "未保存")
})
