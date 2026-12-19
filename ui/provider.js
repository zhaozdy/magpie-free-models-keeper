// The provider editor panel: edits this plugin's options for the provider it
// is showing. Options shape (the plugin's own):
//   { schedules: { [providerId]: { enabled: true, times: ["04:00", …] } }, … }
// The panel cannot fetch anything; it only reads/writes its own options.
//
// A classic script (magpie's page bridge does not load modules), so no
// top-level await: everything runs inside an async function.
(async () => {
  const $ = (id) => document.getElementById(id)

  try {
    await magpie.ready

    const provider = magpie.context?.provider
    if (!provider?.id) {
      const root = document.querySelector(".fmk")
      if (root) root.textContent = "这个面板需要一个供应商（magpie 没有告诉它当前是哪一个）。"
      return
    }
    const pid = provider.id

    let opts = (await magpie.options.get()) || {}
    let sched = opts.schedules?.[pid] || { enabled: false, times: [] }
    if (!Array.isArray(sched.times)) sched.times = []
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
      if (root) root.classList.toggle("disabled", !sched.enabled)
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
      $("saved").textContent = "正在保存…"
      const t = sched.times
        .map((x) => x?.trim())
        .filter((x) => /^\d{2}:\d{2}$/.test(x))
      const seen = []
      for (const x of t) if (!seen.includes(x)) seen.push(x)
      seen.sort()
      // 启用了却一个时间都没有：按 04:00 保存，不然后端会当作没配。
      const times = seen.length > 0 ? seen : sched.enabled ? ["04:00"] : []
      const entry = { enabled: !!sched.enabled, times }
      try {
        // 先把服务器上的当前值读回来，只改自己这个供应商那一项：
        // 别的面板、别的供应商的设置不会被这个面板开页时的旧副本盖掉。
        let base = (await magpie.options.get()) || {}
        if (!base || typeof base !== "object" || Array.isArray(base)) base = {}
        const schedules = { ...(base.schedules || {}) }
        if (times.length === 0) delete schedules[pid]
        else schedules[pid] = entry
        opts = { ...base, schedules }
        opts = (await magpie.options.set(opts)) || opts
        sched = opts.schedules?.[pid] || { enabled: false, times: [] }
        if (!Array.isArray(sched.times)) sched.times = []
        render()
        $("saved").textContent = "已保存"
      } catch (e) {
        $("saved").textContent = "保存失败：" + (e?.message ?? e)
      }
    }

    render()
  } catch (e) {
    const saved = $("saved")
    if (saved) saved.textContent = "加载失败：" + (e?.message ?? e)
  }
})()
