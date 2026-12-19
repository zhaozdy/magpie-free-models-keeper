// The plugin's own page: lists every provider magpie has, plus any provider the
// options still schedule, and edits this plugin's options (schedules and
// timezone). It reads providers:list (declared in package.json permissions); it
// cannot fetch anything else.
//
// This page and the panel in a provider's editor write the same options. Both
// sides therefore read them again — when the reader comes back
// (magpie.onVisibility, focus) and now and then while they are open — so a
// schedule set on either side shows on the other, and a provider added on the
// Providers page shows here without reloading the whole window. What the reader
// is changing here is kept (`edited`) until it is saved.
//
// A classic script (magpie's page bridge does not load modules), so no
// top-level await: everything runs inside an async function.
(async () => {
  const $ = (id) => document.getElementById(id)

  try {
    await magpie.ready

    const list = $("list")
    const setStatus = (text) => {
      const s = $("status")
      if (s) s.textContent = text
    }
    const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
    const textsOf = (sched) =>
      Array.isArray(sched?.times) ? sched.times.map((x) => (typeof x === "string" ? x : "")) : []

    let opts = {}
    let shown = [] // [{ id, name }] as drawn
    let signature = null
    let tzEdited = false
    // provider id -> { enabled, times, treatAsFree } that the reader changed here and has
    // not saved yet: a re-read of the options leaves these alone
    const edited = new Map()
    // provider id -> { id, name, card, state, paint }
    const cards = new Map()

    const stateOf = (pid) => {
      if (edited.has(pid)) return edited.get(pid)
      const sched = opts?.schedules?.[pid]
      return { enabled: !!sched?.enabled, times: textsOf(sched), treatAsFree: !!sched?.treatAsFree }
    }

    const renderTimes = (rec, box) => {
      box.textContent = ""
      const st = rec.state
      for (let i = 0; i < st.times.length; i++) {
        const wrap = document.createElement("span")
        wrap.className = "fmk-time"
        const input = document.createElement("input")
        input.type = "time"
        input.value = st.times[i]
        input.onchange = () => {
          st.times[i] = input.value
          edited.set(rec.id, st)
        }
        input.oninput = () => {
          st.times[i] = input.value
          edited.set(rec.id, st)
        }
        const del = document.createElement("button")
        del.type = "button"
        del.className = "fmk-del"
        del.textContent = "×"
        del.title = "删掉这个时间"
        del.onclick = () => {
          st.times.splice(i, 1)
          edited.set(rec.id, st)
          renderTimes(rec, box)
        }
        wrap.append(input, del)
        box.append(wrap)
      }
      const add = document.createElement("button")
      add.type = "button"
      add.className = "fmk-add"
      add.textContent = "＋ 添加时间"
      add.onclick = () => {
        st.times.push("04:00")
        edited.set(rec.id, st)
        renderTimes(rec, box)
      }
      box.append(add)
    }

    const buildCard = (pid, name) => {
      const rec = { id: pid, name, state: stateOf(pid), card: null, paint: null }
      const card = document.createElement("section")
      card.className = "fmk-card"
      rec.card = card

      const head = document.createElement("div")
      head.className = "fmk-card-head"
      const nameEl = document.createElement("span")
      nameEl.className = "fmk-card-name"
      nameEl.textContent = name || pid
      const idEl = document.createElement("span")
      idEl.className = "fmk-card-id"
      idEl.textContent = pid
      const sw = document.createElement("label")
      sw.className = "fmk-switch"
      const cb = document.createElement("input")
      cb.type = "checkbox"
      cb.onchange = () => {
        rec.state.enabled = cb.checked
        edited.set(rec.id, rec.state)
        card.classList.toggle("off", !rec.state.enabled)
      }
      const swt = document.createElement("span")
      swt.textContent = "启用"
      sw.append(cb, swt)

      // 视为免费：这个供应商的模型 magpie 不认为是免费的，也照样自动更新
      // （跳过「仅免费」，把它列出的所有模型都当作免费的来测）
      const tf = document.createElement("label")
      tf.className = "fmk-switch fmk-tf"
      tf.title = "跳过「仅免费」：这个供应商列出的所有模型都当作免费的来测，可用的写回去"
      const tfCb = document.createElement("input")
      tfCb.type = "checkbox"
      tfCb.onchange = () => {
        rec.state.treatAsFree = tfCb.checked
        edited.set(rec.id, rec.state)
      }
      const tfTxt = document.createElement("span")
      tfTxt.textContent = "视为免费"
      tf.append(tfCb, tfTxt)

      head.append(nameEl, idEl, sw, tf)

      const times = document.createElement("div")
      times.className = "fmk-times"

      rec.paint = () => {
        cb.checked = !!rec.state.enabled
        tfCb.checked = !!rec.state.treatAsFree
        card.classList.toggle("off", !rec.state.enabled)
        renderTimes(rec, times)
      }
      rec.paint()

      card.append(head, times)
      cards.set(pid, rec)
      return card
    }

    const draw = () => {
      cards.clear()
      list.textContent = ""
      for (const p of shown) list.append(buildCard(p.id, p.name))
      if (shown.length === 0) {
        const empty = document.createElement("p")
        empty.className = "fmk-hint"
        empty.textContent = "这个 magpie 还没有供应商。先在供应商页添加一个。"
        list.append(empty)
      }
    }

    // Re-read what magpie has and what the options say, then draw it. The
    // providers magpie lists now may differ from the last look (one was added
    // or removed on the Providers page); the schedules in the options may
    // differ too (the panel in a provider's editor saved them).
    const refresh = async () => {
      try {
        let fresh = null
        try {
          fresh = await magpie.options.get()
        } catch {}
        if (fresh && typeof fresh === "object" && !Array.isArray(fresh)) opts = fresh

        let read = null
        try {
          read = await magpie.read("providers:list")
        } catch {}
        // an answer that is not a list is not known: keep what was drawn
        const base = Array.isArray(read) ? read : shown

        const seen = new Map()
        for (const p of base) {
          if (p && p.id) seen.set(String(p.id), String(p.name || p.id))
        }
        // a schedule the options hold for a provider magpie does not list
        // (one taken away, one not made public) still shows, so it can be
        // switched off here instead of running unseen
        for (const pid of Object.keys(opts?.schedules || {})) {
          if (!seen.has(pid)) seen.set(pid, pid)
        }
        shown = [...seen]
          .map(([id, name]) => ({ id, name }))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

        const sig = shown.map((p) => p.id + "\u0000" + p.name).join("\u0001")
        if (sig !== signature) {
          signature = sig
          draw()
        } else {
          // same providers: only the cards the reader is not changing take
          // what the options now say
          for (const p of shown) {
            const rec = cards.get(p.id)
            if (!rec || edited.has(p.id)) continue
            const st = stateOf(p.id)
            if (st.enabled === rec.state.enabled && st.treatAsFree === rec.state.treatAsFree && sameList(st.times, rec.state.times)) continue
            rec.state = st
            rec.paint()
          }
        }
        if (!tzEdited) $("tz").value = opts?.timezone || "Asia/Shanghai"
      } catch (e) {
        setStatus("同步失败：" + (e?.message ?? e))
      }
    }

    const collect = () => {
      const out = {}
      for (const [pid, rec] of cards) {
        const st = rec.state
        const t = textsOf(st)
          .map((x) => x.trim())
          .filter((x) => /^\d{2}:\d{2}$/.test(x))
        const seen = []
        for (const x of t) if (!seen.includes(x)) seen.push(x)
        seen.sort()
        // 启用了却一个时间都没有：按 04:00 保存，不然后端（和调度器）
        // 会当作没配，勾了启用也永远不跑。
        const times = seen.length > 0 ? seen : st.enabled ? ["04:00"] : []
        if (times.length > 0 || st.enabled) out[pid] = { enabled: !!st.enabled, times, treatAsFree: !!st.treatAsFree }
      }
      return out
    }

    $("tz").onchange = () => {
      tzEdited = true
    }
    $("tz").oninput = () => {
      tzEdited = true
    }

    $("save").onclick = async () => {
      setStatus("正在保存…")
      try {
        // 先把服务器上的当前值读回来再合：这样别的面板（供应商编辑器里
        // 那一块）刚改过的设置不会被这个标签页开页时拿的旧副本盖掉。
        let base = (await magpie.options.get()) || {}
        if (!base || typeof base !== "object" || Array.isArray(base)) base = {}
        const mine = collect()
        const next = { ...(base.schedules || {}) }
        // this page shows every provider it knows; providers it does not list
        // keep whatever they had
        for (const pid of cards.keys()) {
          if (mine[pid]) next[pid] = mine[pid]
          else delete next[pid]
        }
        opts = { ...base, schedules: next, timezone: $("tz").value.trim() || "Asia/Shanghai" }
        opts = (await magpie.options.set(opts)) || opts
        edited.clear()
        tzEdited = false
        await refresh()
        setStatus("已保存")
        setTimeout(() => setStatus(""), 2000)
      } catch (e) {
        setStatus("保存失败：" + (e?.message ?? e))
      }
    }

    await refresh()

    // the reader comes back to this page (the bridge says so) or to the
    // window: read what the other side saved
    try {
      magpie.onVisibility?.((visible) => {
        if (visible) void refresh()
      })
    } catch {}
    try {
      if (typeof window !== "undefined") {
        window.addEventListener?.("focus", () => void refresh())
      }
    } catch {}
    try {
      document.addEventListener?.("visibilitychange", () => {
        if (!document.hidden) void refresh()
      })
    } catch {}
    try {
      // a light look now and then while the page is seen: a panel in a
      // provider's editor may have saved in the meantime. Reads only, no
      // write, and nothing while the reader is looking elsewhere.
      setInterval(() => {
        if (magpie.visible === false) return
        if (typeof document !== "undefined" && document.hidden) return
        void refresh()
      }, 3000)
    } catch {}
  } catch (e) {
    const status = $("status")
    if (status) status.textContent = "加载失败：" + (e?.message ?? e)
  }
})()
