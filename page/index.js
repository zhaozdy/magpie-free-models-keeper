// The plugin's own page: lists every provider and edits this plugin's
// options (schedules + timezone). It reads providers:list (declared in
// package.json permissions); it cannot fetch anything else.

const $ = (id) => document.getElementById(id)

await magpie.ready

let opts = (await magpie.options.get()) || {}
const schedules = opts.schedules || {}
const providers = ((await magpie.read("providers:list")) || []).slice()
providers.sort((a, b) => (a.id < b.id ? -1 : 1))

const list = $("list")
const cards = new Map() // provider id -> { enabled, times }

const setStatus = (text) => {
  $("status").textContent = text
}

const makeCard = (p) => {
  const sched = schedules[p.id] || { enabled: false, times: [] }
  const card = document.createElement("section")
  card.className = "fmk-card" + (sched.enabled ? "" : " off")

  const head = document.createElement("div")
  head.className = "fmk-card-head"
  const name = document.createElement("span")
  name.className = "fmk-card-name"
  name.textContent = p.name || p.id
  const id = document.createElement("span")
  id.className = "fmk-card-id"
  id.textContent = p.id
  const sw = document.createElement("label")
  sw.className = "fmk-switch"
  const cb = document.createElement("input")
  cb.type = "checkbox"
  cb.checked = !!sched.enabled
  cb.onchange = () => {
    sched.enabled = cb.checked
    card.classList.toggle("off", !sched.enabled)
  }
  const swt = document.createElement("span")
  swt.textContent = "启用"
  sw.append(cb, swt)
  head.append(name, id, sw)

  const times = document.createElement("div")
  times.className = "fmk-times"
  const renderTimes = () => {
    times.textContent = ""
    for (let i = 0; i < sched.times.length; i++) {
      const wrap = document.createElement("span")
      wrap.className = "fmk-time"
      const input = document.createElement("input")
      input.type = "time"
      input.value = sched.times[i]
      input.onchange = () => {
        sched.times[i] = input.value
      }
      const del = document.createElement("button")
      del.type = "button"
      del.className = "fmk-del"
      del.textContent = "×"
      del.title = "删掉这个时间"
      del.onclick = () => {
        sched.times.splice(i, 1)
        renderTimes()
      }
      wrap.append(input, del)
      times.append(wrap)
    }
    const add = document.createElement("button")
    add.type = "button"
    add.className = "fmk-add"
    add.textContent = "＋ 添加时间"
    add.onclick = () => {
      sched.times.push("04:00")
      renderTimes()
    }
    times.append(add)
  }
  renderTimes()

  card.append(head, times)
  cards.set(p.id, sched)
  return card
}

for (const p of providers) list.append(makeCard(p))
if (providers.length === 0) {
  const empty = document.createElement("p")
  empty.className = "fmk-hint"
  empty.textContent = "这个 magpie 还没有供应商。先在供应商页添加一个。"
  list.append(empty)
}

$("tz").value = opts.timezone || "Asia/Shanghai"

const collect = () => {
  const out = {}
  for (const [pid, sched] of cards) {
    const t = sched.times
      .map((x) => x?.trim())
      .filter((x) => /^\d{2}:\d{2}$/.test(x))
    const seen = []
    for (const x of t) if (!seen.includes(x)) seen.push(x)
    seen.sort()
    if (seen.length > 0 || sched.enabled) out[pid] = { enabled: !!sched.enabled, times: seen }
  }
  return out
}

$("save").onclick = async () => {
  opts = opts || {}
  opts.schedules = collect()
  opts.timezone = $("tz").value.trim() || "Asia/Shanghai"
  try {
    opts = (await magpie.options.set(opts)) || opts
    setStatus("已保存")
    setTimeout(() => setStatus(""), 2000)
  } catch (e) {
    setStatus("保存失败：" + (e?.message ?? e))
  }
}
