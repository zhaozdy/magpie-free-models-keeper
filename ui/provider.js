// The provider editor panel: edits this plugin's options for the provider it
// is showing. Options shape (the plugin's own):
//   { schedules: { [providerId]: { enabled: true, times: ["04:00", …] } }, … }
// The panel cannot fetch anything; it only reads/writes its own options.

const $ = (id) => document.getElementById(id)

await magpie.ready

const provider = magpie.context?.provider
if (!provider?.id) {
  document.body.textContent = "no provider context"
  throw new Error("the provider panel needs magpie.context.provider")
}
const pid = provider.id

let opts = (await magpie.options.get()) || {}
let sched = opts.schedules?.[pid] || { enabled: false, times: [] }
let dirty = false

const root = document.querySelector(".fmk")
const timesBox = $("times")

const setDirty = (v) => {
  dirty = v
  $("saved").textContent = v ? "未保存" : ""
}

const renderTimes = () => {
  timesBox.textContent = ""
  for (let i = 0; i < sched.times.length; i++) {
    const wrap = document.createElement("span")
    wrap.className = "fmk-time"
    const input = document.createElement("input")
    input.type = "time"
    input.value = sched.times[i]
    input.onchange = () => {
      sched.times[i] = input.value
      setDirty(true)
    }
    const del = document.createElement("button")
    del.type = "button"
    del.className = "fmk-del"
    del.textContent = "×"
    del.title = "删掉这个时间"
    del.onclick = () => {
      sched.times.splice(i, 1)
      renderTimes()
      setDirty(true)
    }
    wrap.append(input, del)
    timesBox.append(wrap)
  }
}

const render = () => {
  $("on").checked = !!sched.enabled
  root.classList.toggle("disabled", !sched.enabled)
  renderTimes()
  setDirty(false)
}

$("on").onchange = () => {
  sched.enabled = $("on").checked
  render()
  setDirty(true)
}

$("add").onclick = () => {
  sched.times.push("04:00")
  renderTimes()
  setDirty(true)
}

$("save").onclick = async () => {
  const t = sched.times
    .map((x) => x?.trim())
    .filter((x) => /^\d{2}:\d{2}$/.test(x))
  const seen = []
  for (const x of t) if (!seen.includes(x)) seen.push(x)
  seen.sort()
  const entry = { enabled: !!sched.enabled, times: seen }
  // If it has no times and is off, drop it from the schedules entirely.
  if (seen.length === 0 && !entry.enabled) {
    if (opts.schedules) delete opts.schedules[pid]
  } else {
    opts.schedules = opts.schedules || {}
    opts.schedules[pid] = entry
  }
  try {
    opts = (await magpie.options.set(opts)) || opts
    sched = opts.schedules?.[pid] || { enabled: false, times: [] }
    render()
    $("saved").textContent = "已保存"
  } catch (e) {
    $("saved").textContent = "保存失败：" + (e?.message ?? e)
  }
}

render()
