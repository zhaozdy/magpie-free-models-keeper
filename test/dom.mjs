// A very small DOM for the plugin's page and panel scripts: just what they
// use (getElementById, createElement, append, className/classList,
// textContent, input value/checked and event handlers). It is not a browser;
// it exists so the scripts can be run here to catch a thrown error and to
// see what they would save.

export const makeDom = (ids = [], classes = {}, roots = []) => {
  const byId = new Map()
  const all = []

  const el = (tag) => {
    const e = {
      tagName: String(tag).toUpperCase(),
      children: [],
      parent: null,
      _cls: "",
      textContent: "",
      value: "",
      checked: false,
      type: "",
      title: "",
      onclick: null,
      onchange: null,
    }
    Object.defineProperty(e, "className", {
      get() {
        return e._cls
      },
      set(v) {
        e._cls = String(v)
      },
    })
    e.classList = {
      add: (c) => {
        const s = new Set(e._cls.split(/\s+/).filter(Boolean))
        s.add(c)
        e._cls = [...s].join(" ")
      },
      remove: (c) => {
        e._cls = e._cls
          .split(/\s+/)
          .filter((x) => x && x !== c)
          .join(" ")
      },
      toggle: (c, force) => {
        const s = new Set(e._cls.split(/\s+/).filter(Boolean))
        const on = force === undefined ? !s.has(c) : !!force
        if (on) s.add(c)
        else s.delete(c)
        e._cls = [...s].join(" ")
        return on
      },
      contains: (c) => e._cls.split(/\s+/).includes(c),
    }
    e.append = (...kids) => {
      for (const k of kids) {
        if (typeof k === "string") {
          e.textContent += k
          continue
        }
        k.parent = e
        e.children.push(k)
        if (k.id) byId.set(k.id, k)
      }
    }
    all.push(e)
    return e
  }

  for (const id of ids) {
    const e = el("div")
    e.id = id
    if (classes[id]) e.className = classes[id]
    byId.set(id, e)
  }
  // roots: class names of elements with no id (the panel's .fmk wrapper)
  for (const cls of roots) {
    const e = el("div")
    e.className = cls
  }
  for (const [id, cls] of Object.entries(classes)) {
    const e = byId.get(id)
    if (!e) continue
    if (!e.className) e.className = cls
  }

  const document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => {
      const e = el(tag)
      return e
    },
    querySelector: (sel) => {
      if (!sel.startsWith(".")) return null
      const cls = sel.slice(1)
      return all.find((e) => e.classList.contains(cls)) || null
    },
    querySelectorAll: (sel) => {
      if (!sel.startsWith(".")) return []
      const cls = sel.slice(1)
      return all.filter((e) => e.classList.contains(cls))
    },
  }

  return { document, byId, all }
}

// findAll: every element under root whose class contains cls.
export const findAll = (root, cls) => {
  const out = []
  const walk = (e) => {
    for (const c of e.children || []) {
      if (c.classList?.contains(cls)) out.push(c)
      walk(c)
    }
  }
  walk(root)
  return out
}

// wait: the scripts are async IIFEs; let them finish their awaits.
export const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms))
