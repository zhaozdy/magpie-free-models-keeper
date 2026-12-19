// magpie-free-models-keeper —— 每天定时，替你在 magpie 里按一遍四个按钮：
//
//   1. 获取模型      magpie provider refresh <id>
//   2. 仅免费        magpie provider models <id> free，然后 magpie models 读出
//                    magpie 判定的免费模型（它自己的规则，插件不复刻）
//   3. 测试模型      magpie provider test <id> <模型…>
//   4. 只选可用+保存  magpie provider models <id> <通过的模型…>
//
// 每个供应商有自己的时间表（一天可以跑多次，各供应商次数不同）：
//
//   options.schedules = {
//     "nvidia":      { enabled: true, times: ["04:00", "14:30"] },
//     "workbuddy-2": { enabled: true, times: ["03:00"] },
//   }
//
// 这四件事都是 magpie 自带的功能，本插件只是让它们自动化。所有请求都由
// magpie 自己发出（用它已经保存的密钥、代理和设置），插件完全不接触供应商
// 的 API，也不需要任何额外的密钥或权限。
//
// 形式是 OpenCode v1 插件：一个 async 函数，拿到 input，返回钩子。本插件
// 不提供供应商、不登录任何服务，所以返回空的钩子对象 —— 它只是住在
// magpie 的插件宿主（Bun）里，用自己的定时器干活。
//
// 注意：入口文件导出的「每个函数」都会被宿主当成插件调用（host.js 的
// servers），所以这里只导出两个东西：default { server } 和 _internal 对象。

const STATE_VERSION = 2
const STATE_FILE = "free-models-keeper.json"
const SERVICE = "free-models-keeper"

// 默认选项。用户在插件选项（plugins.json 的 options，或 magpie plugin options）里覆盖。
const DEFAULTS = {
  enabled: true,
  // 每个供应商的自动更新时间表：供应商 id → { enabled, times: ["HH:MM", …] }。
  // 空 = 不处理任何供应商：必须明确指定，免得装上就改了别人的供应商。
  schedules: {},
  // 「每天几点」按哪个时区算。容器里的 magpie 多半跑在 UTC，而人想的是
  // 自己的钟点：这里写 IANA 的名字（Asia/Shanghai、Europe/Berlin…），
  // times 就是那个地方的钟点。"local" 按容器自己的时区（容器设了 TZ 时用）。
  timezone: "Asia/Shanghai",
  // 一批同时测多少个模型。magpie 的 provider test 自己按 4 并发跑，整批
  // 上限 90 秒；模型多时由这里分批，免得整批撞上超时。
  testBatchSize: 10,
  // 每条 magpie 命令最多等多久（毫秒）。refresh 上限 30 秒、test 上限 90 秒，
  // 这里留足余量；超时就当这一步失败。
  commandTimeoutMs: 150_000,
  // 某一步失败时最多重试几次、间隔多久。
  maxRetries: 1,
  retryDelayMs: 20_000,
  // 多久检查一次「到点了没有」（毫秒）。一天多次的调度需要更勤。
  tickMs: 30_000,
  // 宿主起来后等多少秒再第一次检查（给 magpie 时间起来）。
  startDelayMs: 60_000,
}

// StepError 是四步里某一步的失败；step 说的是哪一步。
class StepError extends Error {
  constructor(step, message, code) {
    super(message)
    this.name = "StepError"
    this.step = step
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// 选项
// ---------------------------------------------------------------------------

const trim = (v) => (typeof v === "string" ? v.trim() : "")

const asArray = (v) =>
  Array.isArray(v) ? [...new Set(v.filter((x) => trim(x) !== "").map((x) => trim(x)))] : []

const asInt = (v, lo, hi, fallback) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v
  return Number.isInteger(n) && n >= lo && n <= hi ? n : fallback
}

const asBool = (v, fallback) => (typeof v === "boolean" ? v : fallback)

// timezoneOf 是一个能用的时区名：用户给的（Intl 认得才行），"local"（容器
// 自己的），否则默认。Intl 不认的名字会在后面每次格式化时抛错，所以在这里
// 就验掉。
const timezoneOf = (v) => {
  const t = trim(v)
  if (!t) return DEFAULTS.timezone
  if (t.toLowerCase() === "local") return "local"
  try {
    // 认得：交回 Intl 自己的写法（大小写规范），后面按它格式化
    const canonical = new Intl.DateTimeFormat("en-US", { timeZone: t }).resolvedOptions().timeZone
    return canonical || t
  } catch {
    return DEFAULTS.timezone
  }
}

// wall 是 d 在 zone 的「墙上时间」：{ y, mo, d, h, mi }，mo 是 0–11（和 Date
// 一样）。zone "local" 用运行环境自己的时区。
// 用 Intl 而不是偏移量算：夏令时、半时区（印度 +5:30）、 Nepal 的 +5:45 都对。
const wall = (d, zone) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(zone === "local" ? {} : { timeZone: zone }),
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23",
  }).formatToParts(d)
  const get = (type) => Number(parts.find((p) => p.type === type)?.value)
  return { y: get("year"), mo: get("month") - 1, d: get("day"), h: get("hour"), mi: get("minute") }
}

// timesOf 把一个时间表达规范成 "HH:MM" 的数组：接受 "04:00"、"4:30"、4（整点）、
// 数组，去重、排序、丢掉看不懂的。
const timesOf = (v) => {
  const raw = Array.isArray(v) ? v : [v]
  const out = []
  for (const x of raw) {
    let h, mi
    if (typeof x === "number" && Number.isInteger(x) && x >= 0 && x < 24) {
      h = x
      mi = 0
    } else if (typeof x === "string") {
      const m = /^(\d{1,2}):(\d{2})$/.exec(x.trim())
      if (m) {
        h = Number(m[1])
        mi = Number(m[2])
        if (h > 23 || mi > 59) continue
      } else if (/^\d{1,2}$/.test(x.trim())) {
        h = Number(x)
        if (h > 23) continue
        mi = 0
      } else {
        continue
      }
    } else {
      continue
    }
    const t = `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`
    if (!out.includes(t)) out.push(t)
  }
  return out.sort()
}

// scheduleOf 把一个供应商的时间表规范成 { enabled, times, treatAsFree }：
//   接受 { enabled, times, treatAsFree }、数组（当作 times）、字符串（当作一个时间）。
// treatAsFree = true 时不做「仅免费」筛选，供应商列出的所有模型都当作免费参与。
const scheduleOf = (v) => {
  if (Array.isArray(v)) return { enabled: true, times: timesOf(v), treatAsFree: false }
  if (typeof v === "string" || typeof v === "number") return { enabled: true, times: timesOf(v), treatAsFree: false }
  if (v && typeof v === "object") {
    const times = timesOf(v.times)
    const enabled = v.enabled === undefined ? true : asBool(v.enabled, true)
    return { enabled, times, treatAsFree: asBool(v.treatAsFree, false) }
  }
  return { enabled: true, times: [], treatAsFree: false }
}

// schedulesOf 把用户给的配置解析成 { [providerId]: { enabled, times, treatAsFree } }。
//   新格式：schedules = { "nvidia": { enabled, times: ["04:00"] }, … }
//   旧格式（兼容）：providers = ["nvidia"], hour = 4 → 每个供应商每天一次。
const schedulesOf = (o) => {
  if (o?.schedules && typeof o.schedules === "object" && !Array.isArray(o.schedules)) {
    const out = {}
    for (const [k, v] of Object.entries(o.schedules)) {
      const id = trim(k).toLowerCase()
      if (!id) continue
      const s = scheduleOf(v)
      if (s.times.length === 0) continue // 没有时间点等于没配
      out[id] = s
    }
    return out
  }
  if (Array.isArray(o?.providers) && o.providers.length > 0) {
    const hour = asInt(o?.hour, 0, 23, 4)
    const out = {}
    for (const id of asArray(o.providers)) out[id.toLowerCase()] = { enabled: true, times: [`${String(hour).padStart(2, "0")}:00`], treatAsFree: false }
    return out
  }
  return {}
}

// mergeOptions 把用户选项并到默认值上；类型不对的字段回落到默认值。
const mergeOptions = (o) => {
  o = o && typeof o === "object" && !Array.isArray(o) ? o : {}
  return {
    enabled: asBool(o.enabled, DEFAULTS.enabled),
    schedules: schedulesOf(o),
    timezone: timezoneOf(o.timezone),
    testBatchSize: asInt(o.testBatchSize, 1, 64, DEFAULTS.testBatchSize),
    commandTimeoutMs: asInt(o.commandTimeoutMs, 1_000, 600_000, DEFAULTS.commandTimeoutMs),
    maxRetries: asInt(o.maxRetries, 0, 5, DEFAULTS.maxRetries),
    retryDelayMs: asInt(o.retryDelayMs, 0, 600_000, DEFAULTS.retryDelayMs),
    tickMs: asInt(o.tickMs, 10_000, 3_600_000, DEFAULTS.tickMs),
    startDelayMs: asInt(o.startDelayMs, 0, 3_600_000, DEFAULTS.startDelayMs),
    // 高级：覆盖 magpie 可执行文件（一般不用设）
    magpieExe: trim(o.magpieExe),
  }
}

// ---------------------------------------------------------------------------
// 找 magpie 和它存的列表文件
// ---------------------------------------------------------------------------

// magpieExe 是 magpie 的可执行文件。插件宿主把自己的可执行文件交给了插件：
// process.env.MAGPIE_EXE（host.go 的 hostEnv："$MAGPIE_EXE tui-helper"）。
// 选项里给了就用选项的；没有 MAGPIE_EXE 时退回到 PATH 上的 magpie。
const magpieExe = (opts, env = process.env) => opts.magpieExe || trim(env?.MAGPIE_EXE) || "magpie"

// ---------------------------------------------------------------------------
// 跑 magpie 命令
// ---------------------------------------------------------------------------

// stripAnsi 去掉颜色转义序列。我们会设 NO_COLOR=1，但万一 magpie 的终端
// 库不理它，这里再兜一层底。
const stripAnsi = (s) => String(s ?? "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")

// parseTestOutput 解析 `magpie provider test <id> <模型…>` 的输出。每行一个结果：
//     ✓ openai     410 ms · qwen/qwen3.8-27b:free
//     ✗ openai     deepseek/deepseek-v4:free · 503 · no available channel
// 返回 { ok: [id…], failed: [{ model, status, error }…] }。
const parseTestOutput = (text) => {
  const ok = []
  const failed = []
  for (const raw of stripAnsi(text).split(/\r?\n/)) {
    const line = raw.trim()
    let m
    if ((m = /^✓\s+\S+\s+[\d,]+\s+ms\s+·\s+(.+)$/.exec(line))) {
      ok.push(m[1].trim())
    } else if ((m = /^✗\s+\S+\s+(.+)$/.exec(line))) {
      const rest = m[1].trim()
      // 格式是「<模型> · <状态码> · <原因>」或「<模型> · <原因>」
      const parts = rest.split(/\s+·\s+/)
      const model = parts[0]?.trim() ?? rest
      const status = /^\d{3}$/.test(parts[1] ?? "") ? Number(parts[1]) : 0
      const error = (status ? parts.slice(2) : parts.slice(1)).join(" · ").slice(0, 200)
      failed.push({ model, status, error })
    }
  }
  return { ok, failed }
}

// parseRefreshOutput 看 `magpie provider refresh <id>` 的第一行有没有成功：
//     ✓ 312 models from openrouter.ai
const parseRefreshOutput = (text) => {
  const first = stripAnsi(text).split(/\r?\n/).find((l) => l.trim() !== "")?.trim() ?? ""
  const m = /^✓\s+(\d+)\s+models?\s+from\s+(.+)$/.exec(first)
  return m ? { count: Number(m[1]), from: m[2].trim() } : null
}

// runMagpie 跑一条 magpie 命令，返回 { code, stdout, stderr }。
//
// 用管道接子进程的输出（stdout: "pipe"）：宿主只拦「直接接到宿主 stdout」
// 的写法（host.js 的 guard：inherit / process.stdout 会被改到 stderr，因为
// 宿主的 stdout 是它和 magpie 之间的协议线），管道不受影响。
// NO_COLOR=1：magpie 的命令行遵守它，输出就是纯文本，可以稳定解析。
const runMagpie = async ({ exe, args, timeoutMs, spawnImpl, env = process.env }) => {
  const spawn = spawnImpl ?? (await import("node:child_process")).spawn
  const run = (more) =>
    new Promise((resolve) => {
      let child
      try {
        child = spawn(exe, args, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: { ...env, NO_COLOR: "1", TERM: "dumb" },
          ...more,
        })
      } catch (e) {
        resolve({ code: -1, stdout: "", stderr: String(e?.message ?? e), timedOut: false, notFound: e?.code === "ENOENT", refused: e?.code === "EINVAL" })
        return
      }
      let stdout = "", stderr = "", timedOut = false, settled = false
      const finish = (extra) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(failsafe)
        // 超时了就以超时为准：kill 之后 close 事件带来的退出码没有意义
        const code = timedOut ? -1 : (child.exitCode ?? extra?.code ?? -1)
        resolve({ code, stdout, stderr, timedOut, ...(timedOut ? {} : extra) })
      }
      const timer = setTimeout(() => {
        if (settled) return
        timedOut = true
        // 结束子进程。之后 close 会让它结算；万一它杀不掉，兜底的定时器到点
        // 照样结算 —— 一个杀不掉的进程不该把插件拖住。
        try {
          child.kill()
        } catch {}
        failsafe = setTimeout(() => finish({ code: -1 }), 2000)
      }, timeoutMs)
      let failsafe = null
      child.stdout?.on("data", (d) => (stdout += d))
      child.stderr?.on("data", (d) => (stderr += d))
      child.on("error", (e) => finish({ code: -1, notFound: e?.code === "ENOENT", refused: e?.code === "EINVAL", stderr: stderr + String(e?.message ?? e) }))
      child.on("close", (code) => finish({ code }))
    })
  const first = await run()
  if (!first.refused) return first
  // Windows 上 node 不带 shell 时拒绝直接运行 .cmd / .bat（EINVAL，CVE-2024-27980
  // 之后）：用 npm 全局装的 magpie 就是一个 .cmd。参数都是插件自己拼的
  // （provider / refresh / 供应商 id / 模型 id），没有来自别处的 shell 元字符，
  // 经 shell 运行是安全的 —— 所以带 shell 再试一次。
  return run({ shell: true })
}

// ---------------------------------------------------------------------------
// 四步流程
// ---------------------------------------------------------------------------

// workingPicks：「只选可用」之后的挑选 —— 候选里去掉「测过且没应答」的；
// 应答了的留下，没测过的也留下（app.js 的 workOn.onclick 就是这个语义）。
const workingPicks = (candidates, tested) => {
  const failed = new Set(tested.map((x) => x.model))
  return candidates.filter((id) => !failed.has(id))
}

// chunk 把数组切成每批 n 个。
const chunk = (arr, n) => {
  const size = Math.max(1, n | 0)
  const out = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// parseModelsOutput reads `magpie models`: one model a line as provider/model
// (the "why others aren't" notes after a model are not part of its id).
//   nvidia/minimaxai/minimax-m3.1-flash
//   office/relay-a/claude-sonnet-5
// 其余的说明行（not exposed、magpie model apis、the ids given…、family X: …、
// 结尾的 http://…/v1、`  +`/`  -` 的挑选变化……）的第一个词里没有 "/"，
// 或者根本不是模型 id，一律丢掉。
const parseModelsOutput = (text) => {
  const out = []
  for (const raw of stripAnsi(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/^(https?:\/\/|·|\+|-|\/\/)/.test(line)) continue
    // a line is "<provider>/<model>" then, maybe, spaces and a note
    const first = line.split(/\s+/)[0]
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/\S+$/.test(first)) continue
    if (!out.includes(first)) out.push(first)
  }
  return out
}

// parseApiOutput reads `magpie model apis <id>`: one model a line, the
// provider's whole available list (unlike `magpie models`, which shows only the
// first 24 by default), then the API each is asked on:
//   relay/a:free  auto
//   relay/b:free  chat  (your responses is not in force: …)
// 结尾的 "  · relay has chat, responses · magpie model api …" 第一位是 "·"，
// 没有模型列表那行的第一位是 "relay"，都过不了下面的检查。
const parseApiOutput = (text) => {
  const out = []
  for (const raw of stripAnsi(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("·")) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const ref = parts[0]
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/\S+$/.test(ref)) continue
    if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(parts[1])) continue
    if (!out.includes(ref)) out.push(ref)
  }
  return out
}

// runOnce 对一个供应商跑完四步，返回一份报告。任何一步失败都抛 StepError，
// 这时「什么都没保存」—— 供应商的挑选还是原来的样子。
//
// treatAsFree = true 是给「magpie 不认为免费」的供应商用的：跳过第 2 步的
// 「仅免费」筛选，把供应商列出的全部模型都当作免费来测。
const runOnce = async ({ opts, id, fs, env = process.env, spawnImpl, onStep = () => {}, treatAsFree = false }) => {
  const exe = magpieExe(opts, env)
  // 子进程继承宿主的全部环境变量（HOME / XDG_* / 代理设置……）：magpie 自己
  // 靠它们找到配置目录和缓存目录，和你在终端里运行它是同一个环境。
  const run = (args) => runMagpie({ exe, args, timeoutMs: opts.commandTimeoutMs, spawnImpl, env })
  const report = { id, at: new Date().toISOString(), mode: treatAsFree ? "treatAsFree" : "free", listed: 0, free: 0, tested: 0, ok: 0, failed: 0, kept: 0, saved: [], failedModels: [], note: "" }
  const fail = (step, r, doing) => {
    const why = (stripAnsi(r.stderr) || stripAnsi(r.stdout)).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" ｜ ")
    return new StepError(step, `${doing}失败：${why || `magpie 退出码 ${r.code}`}`, r.timedOut ? "timeout" : "failed")
  }

  // ---- 1. 获取模型 -------------------------------------------------------
  onStep("获取模型")
  const r1 = await run(["provider", "refresh", id])
  if (r1.notFound) throw new StepError("refresh", `找不到 magpie（${exe}）`, "no-magpie")
  if (r1.timedOut) throw new StepError("refresh", "获取模型超时", "timeout")
  const got = parseRefreshOutput(r1.stdout)
  if (r1.code !== 0 || !got) throw fail("refresh", r1, "获取模型")
  report.listed = got.count

  // magpie 这次刷新回来一个模型都没有：下面没什么可筛、可测、可存的。
  // 「免费的没有，不免费的也没有」这种特例到此为止，一条写命令都不发。
  if (report.listed === 0) {
    report.mode = "empty"
    report.note = "这个供应商现在没有任何模型（免费的没有，不免费的也没有）"
    return report
  }

  // ---- 2. 仅免费（magpie 自己的判定）------------------------------------
  // 哪些模型免费是 magpie 说了算的：它拿厂商的列表去对照 models.dev 的价格，
  // 还有厂商自己的说法、":free" 后缀。插件不去复刻这套规则（复刻了也会和
  // magpie 判得不一样），而是直接用 magpie 的「仅免费」：
  //   a. 先记住供应商现在暴露了哪些模型（万一后面出错，恢复成这样）
  //   b. provider models <id> free —— 切到「仅免费」，和编辑器里点那个选项一样
  //   c. magpie models —— 读出 magpie 此时暴露的模型，就是它判定的免费集合
  // 供应商原来的模式（仅所选 / 每系最新 / 供应商的列表）在第 4 步保存挑选时
  // 就被替换了；中途出错则按 a 恢复。
  //
  // treatAsFree（用户在界面上勾了「视为免费」）跳过 b、c：这个供应商的每个
  // 模型都当作免费的来测。哪些是它的模型来自两个只读来源：
  //   · magpie model apis <id> —— 它 Available() 的全部模型，不受「只暴露
  //     前 24 个」的限制；老版本 magpie 没有这个子命令，读不到就当没有。
  //   · magpie models —— 它此刻暴露的那些。
  onStep(treatAsFree ? `把 ${got.count} 个模型都当作免费的（这个供应商勾了「视为免费」）` : `从 ${got.count} 个模型里筛出免费的（magpie 的「仅免费」）`)
  const before = await run(["models"])
  if (before.code !== 0) throw fail(treatAsFree ? "treat" : "free", before, "读取模型列表")
  const prefix = id + "/"
  const exposedBefore = parseModelsOutput(before.stdout).filter((x) => x.startsWith(prefix)).map((x) => x.slice(prefix.length))
  // magpie model apis <id>：只读，问「这个供应商的模型都有哪些」。它比
  // magpie models 全 —— 后者只印暴露出来的，默认最多 24 个。老版本 magpie
  // 没有这个子命令，读不到就当它什么都没说。
  const askApis = async () => {
    const r = await run(["model", "apis", id])
    if (r.code !== 0 || r.timedOut) return []
    return parseApiOutput(r.stdout).filter((x) => x.startsWith(prefix)).map((x) => x.slice(prefix.length))
  }
  let candidates
  if (treatAsFree) {
    candidates = [...new Set([...exposedBefore, ...(await askApis())])]
    report.free = candidates.length
  } else {
    const r2 = await run(["provider", "models", id, "free"])
    if (r2.code !== 0) throw fail("free", r2, "切换到仅免费")
    const free = await run(["models"])
    if (free.code !== 0) throw fail("free", free, "读取免费模型")
    candidates = parseModelsOutput(free.stdout).filter((x) => x.startsWith(prefix)).map((x) => x.slice(prefix.length))
    report.free = candidates.length
  }
  if (candidates.length === 0) {
    // 免费的没有 —— 但不免费的有没有？两种情形要分开对待：
    //   · 还有不免费的模型：照旧写 none（这个供应商一个都不服务）
    //   · 不免费的也没有：这个供应商现在空得很，如实报告
    const anyModel = exposedBefore.length > 0 || (await askApis()).length > 0
    if (!anyModel) {
      // 免费模式已经把供应商切到「仅免费」了：把它放回运行前暴露的样子
      // （运行前什么都没暴露就写 none，暴露状况一样）。
      // 视为免费模式没动过供应商的暴露，一条写命令都不补发。
      let backNote = ""
      if (!treatAsFree) {
        const restore = exposedBefore.length > 0 ? exposedBefore : ["none"]
        const back = await run(["provider", "models", id, ...restore])
        backNote = back.code !== 0 ? `；恢复原来的挑选也失败了（magpie 退出码 ${back.code}）：请在编辑器里打开 ${id} 检查它的模型` : ""
      }
      report.mode = "empty"
      report.note = "这个供应商现在没有任何模型（免费的没有，不免费的也没有）" + backNote
      return report
    }
    report.note = "magpie 判定这个供应商没有免费的模型"
  }

  // ---- 3. 测试模型 -------------------------------------------------------
  // ---- 3. 测试模型，4. 只选可用并保存 --------------------------------------
  // 从这里起供应商处于「仅免费」模式，所以任何一步出错都要先把它恢复成原来
  // 暴露的那些模型，再把错误抛出去：插件不能让一个供应商停在半路上。
  try {
    const failed = []
    for (const batch of chunk(candidates, opts.testBatchSize)) {
      onStep(`测试 ${batch.length} 个模型`)
      const r3 = await run(["provider", "test", id, ...batch])
      // 退出码 1 只表示「有模型没应答」，是正常结果；别的才是出错
      const parsed = parseTestOutput(r3.stdout)
      const answered = parsed.ok.length + parsed.failed.length
      if (r3.timedOut || (r3.code !== 0 && r3.code !== 1)) throw fail("test", r3, "测试模型")
      if (answered === 0 && batch.length > 0) throw new StepError("test", "测试模型失败：magpie 没有输出任何结果", "no-output")
      // 解析不出来的一律当作没应答：宁可不选，也不把没验证过的放进去
      for (const id2 of batch) {
        if (parsed.ok.includes(id2) || parsed.failed.some((x) => x.model === id2)) continue
        parsed.failed.push({ model: id2, status: 0, error: "没有结果" })
      }
      report.tested += batch.length
      report.ok += parsed.ok.length
      failed.push(...parsed.failed.filter((x) => batch.includes(x.model)))
    }
    report.failed = failed.length
    report.failedModels = failed

    const picks = workingPicks(candidates, failed)
    report.kept = picks.length
    if (picks.length === 0 && candidates.length > 0) report.note = treatAsFree ? "所有模型都没通过测试，照实保存空列表" : "所有免费模型都没通过测试，照实保存空列表"
    onStep(`保存 ${picks.length} 个可用的模型`)
    // 一个都没通过时用 none（Select none）：空的挑选列表在 magpie 里意思是
    // 「用供应商的列表」，会把所有模型都放出来。
    const r4 = await run(["provider", "models", id, ...(picks.length > 0 ? picks : ["none"])])
    if (r4.code !== 0) throw fail("save", r4, "保存")
    report.saved = picks
    return report
  } catch (e) {
    // 回到原来的样子。恢复失败也只能记下来：日志里两行都说清楚。
    // treatAsFree 模式没动过供应商的模式（「仅免费」那步跳过了），所以只有
    // 运行前确实暴露着模型才恢复，否则一条写命令都不补发。
    const restore = exposedBefore.length > 0 ? exposedBefore : treatAsFree ? null : ["all"]
    if (restore) {
      const back = await run(["provider", "models", id, ...restore])
      if (back.code !== 0) {
        e.message += `；恢复原来的挑选也失败了（magpie 退出码 ${back.code}）：请在编辑器里打开 ${id} 检查它的模型`
      } else {
        e.message += `；${id} 的挑选已恢复成运行前的 ${exposedBefore.length} 个`
      }
    } else {
      e.message += `；${id} 的挑选没有被改动`
    }
    throw e
  }
}

// withRetries 对 fn 最多重试 opts.maxRetries 次。「找不到 magpie」这种重试
// 没有意义，立刻抛出；其余（超时、上游 5xx）按间隔重试。
const withRetries = async (fn, opts) => {
  let last
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt)
    } catch (e) {
      last = e
      const fatal = e?.code === "no-magpie"
      if (fatal || attempt >= opts.maxRetries) throw e
      await sleep(opts.retryDelayMs)
    }
  }
}

// ---------------------------------------------------------------------------
// 调度与状态
// ---------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, "0")

// localDay 是 d 在 zone 的日期 "YYYY-MM-DD"（一天按那个地方的日历算，
// 不按滚动 24 小时）。
const localDay = (d, zone = "local") => {
  const w = wall(d, zone)
  return `${w.y}-${pad(w.mo + 1)}-${pad(w.d)}`
}

// wallToUtc 是 zone 的墙上时间对应的时刻：那个地方的 y-mo-d h:mi。
// 做法是先按 UTC 猜一个时刻，再看它在那里实际是几点，差多少补多少（两次
// 就够：时区偏移不会因为猜错的那几小时而变，除非正好跨了夏令时切换，那种
// 日子会差一小时，可以接受）。
const wallToUtc = (y, mo, d, h, mi, zone) => {
  if (zone === "local") return new Date(y, mo, d, h, mi, 0, 0)
  let t = Date.UTC(y, mo, d, h, mi, 0, 0)
  for (let i = 0; i < 2; i++) {
    const w = wall(new Date(t), zone)
    const want = Date.UTC(y, mo, d, h, mi, 0, 0)
    const have = Date.UTC(w.y, w.mo, w.d, w.h, w.mi, 0, 0)
    t -= have - want
  }
  return new Date(t)
}

// slotDue 是「今天 time 这个槽」的时刻（time 是 "HH:MM"，opts 时区的钟点）。
const slotDue = (now, opts, time) => {
  const [h, mi] = time.split(":").map(Number)
  const w = wall(now, opts.timezone)
  return wallToUtc(w.y, w.mo, w.d, h, mi, opts.timezone)
}

// dueJobs 是现在该跑的任务：每个 (供应商, 时间槽) 一个，条件是——
//   槽已到点、该槽今天还没成功跑过（state.done）、这个宿主还没试过（tried）。
const dueJobs = (now, opts, state, tried) => {
  const day = localDay(now, opts.timezone)
  const jobs = []
  for (const [id, s] of Object.entries(opts.schedules)) {
    if (!s.enabled || s.times.length === 0) continue
    for (const time of s.times) {
      const due = slotDue(now, opts, time)
      if (now < due) continue
      const key = id + "\u0000" + time
      if (tried.has(key)) continue
      if (state.done?.[day]?.[id]?.includes(time)) continue
      jobs.push({ id, time, due, treatAsFree: !!s.treatAsFree })
    }
  }
  // 先到的槽先跑，同一时刻按供应商 id
  jobs.sort((a, b) => a.due - b.due || (a.id < b.id ? -1 : 1))
  return jobs
}

// nextDelay 是到下一次检查的毫秒数：最近的还没到点的槽还有多久，最多一个 tick。
const nextDelay = (now, opts) => {
  let best = Infinity
  for (const [, s] of Object.entries(opts.schedules)) {
    if (!s.enabled) continue
    for (const time of s.times) {
      const delta = slotDue(now, opts, time) - now
      if (delta > 0 && delta < best) best = delta
    }
  }
  if (best === Infinity) return opts.tickMs
  return Math.min(best + 1000, opts.tickMs)
}

// 状态文件：哪天哪个槽跑过了。宿主会被 magpie 重启（添加、移除、开关插件
// 都会），重启后本插件重新加载 —— 靠它保证每个槽一天只跑一次。
// 它是 input.directory（magpie 的配置目录）下本插件自己的一个文件，不碰
// magpie 自己的任何文件；读写都包在 try 里。
const stateFile = (dir) => {
  const base = dir ? String(dir).replace(/[\\/]+$/, "") : "."
  return base + "/" + STATE_FILE
}

const readState = (fs, dir) => {
  try {
    const v = JSON.parse(fs.readFileSync(stateFile(dir), "utf8"))
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const done = {}
      if (v.done && typeof v.done === "object" && !Array.isArray(v.done)) {
        for (const [day, byProvider] of Object.entries(v.done)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
          const entry = {}
          if (byProvider && typeof byProvider === "object") {
            for (const [id, times] of Object.entries(byProvider)) {
              const list = Array.isArray(times) ? times.filter((t) => typeof t === "string" && /^\d{2}:\d{2}$/.test(t)) : []
              if (list.length > 0) entry[id] = list
            }
          }
          if (Object.keys(entry).length > 0) done[day] = entry
        }
      }
      return { version: STATE_VERSION, done, reports: Array.isArray(v.reports) ? v.reports.slice(-50) : [] }
    }
  } catch {}
  return { version: STATE_VERSION, done: {}, reports: [] }
}

const writeState = (fs, dir, state) => {
  try {
    // 目录一般是有的（input.directory 就是 magpie 的配置目录）；万一没有就建：
    // 状态写不进去，「一天只跑一次」就守不住，宿主每次重启都会再跑一轮。
    const base = pathOf(stateFile(dir))
    fs.mkdirSync?.(base, { recursive: true })
    fs.writeFileSync(stateFile(dir), JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

// pathOf 是文件所在的目录（不依赖 node:path）。
const pathOf = (file) => {
  const i = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"))
  return i > 0 ? file.slice(0, i) : "."
}

// describe 把一份报告写成一行日志。
const describe = (r) =>
  `列表 ${r.listed} · 免费 ${r.free} · 测了 ${r.tested} · 可用 ${r.ok} · 没应答 ${r.failed} · 保存 ${r.kept} 个` +
  (r.note ? `（${r.note}）` : "")

// ---------------------------------------------------------------------------
// 插件函数
// ---------------------------------------------------------------------------

// FreeModelsKeeper 是宿主调用的插件函数（default.server）。
//
// 它永远不会 reject：里面任何一步出错都只写一行日志，然后返回 {}。
const FreeModelsKeeper = async (input, options) => {
  try {
    return await start(input, options)
  } catch (e) {
    try {
      const p = input?.client?.app?.log?.({ level: "error", service: SERVICE, message: `没能启动：${e?.message ?? e}` })
      if (p && typeof p.then === "function") p.then(() => {}, () => {})
    } catch {}
    return {}
  }
}

const start = async (input, options) => {
  const opts = mergeOptions(options)
  const dir = input?.directory
  const fs = await import("node:fs")
  // say 写一行日志。client.app.log 是宿主里的一个 async 函数（host.js 的
  // makeClient）：它抛出时给的是一个被拒绝的 Promise，同步的 try/catch 接不住
  // —— 漏出去就是一个没人接的 rejection，而宿主里那会连累整个宿主
  // （#7868：所有插件的供应商一起下线）。所以返回的 Promise 也接住。
  const say = (level, msg) => {
    try {
      const p = input?.client?.app?.log?.({ level, service: SERVICE, message: String(msg).slice(0, 2000) })
      if (p && typeof p.then === "function") p.then(() => {}, () => {})
    } catch {}
  }

  // 配置不完整时说清楚缺什么，然后什么都不做（不崩溃，不拖累其他插件）。
  if (!opts.enabled) {
    say("info", "已按选项关闭（enabled: false），什么都不做。")
    return {}
  }
  const ids = Object.keys(opts.schedules)
  if (ids.length === 0) {
    say("warn", "还没配置任何供应商：在插件页面（或供应商编辑器里的「自动更新」面板）里添加，或 magpie plugin options magpie-free-models-keeper '{\"schedules\":{\"nvidia\":{\"enabled\":true,\"times\":[\"04:00\"]}}}'。现在什么都不做。")
    return {}
  }

  const runJobs = async (jobs, state, day) => {
    say("info", `开始：${jobs.map((j) => `${j.id}@${j.time}`).join(", ")}`)
    const reports = []
    let noMagpie = false
    for (const job of jobs) {
      try {
        const r = await withRetries(() => runOnce({ opts, id: job.id, fs, treatAsFree: !!job.treatAsFree, onStep: (m) => say("info", `${job.id}: ${m}`) }), opts)
        reports.push({ ...r, time: job.time })
        say("info", `${job.id}@${job.time}: 完成 —— ${describe(r)}`)
        if (r.failedModels.length > 0) {
          const shown = r.failedModels.slice(0, 8).map((x) => `${x.model}${x.status ? " " + x.status : ""}${x.error ? " " + x.error : ""}`)
          say("info", `${job.id}: 没应答的模型（${r.failedModels.length} 个${r.failedModels.length > 8 ? "，只列前 8 个" : ""}）：${shown.join(" ｜ ")}`)
        }
        // 这个槽成功跑过了：记下，今天不再跑
        state.done[day] ??= {}
        state.done[day][job.id] ??= []
        if (!state.done[day][job.id].includes(job.time)) state.done[day][job.id].push(job.time)
      } catch (e) {
        say("error", `${job.id}@${job.time}: 没有完成，什么都没保存 —— ${e.message}`)
        reports.push({ id: job.id, time: job.time, at: new Date().toISOString(), error: e.message })
        if (e?.code === "no-magpie") noMagpie = true
      }
      // 找不到 magpie 的话剩下的也不会找到
      if (noMagpie) break
      await sleep(2_000) // 供应商之间隔开一点
    }
    const done = reports.filter((r) => !r.error)
    if (done.length > 0) {
      const total = (k) => done.reduce((a, r) => a + (r[k] || 0), 0)
      say(reports.length === done.length ? "info" : "warn", `运行结束：${reports.length} 个任务，完成 ${done.length} 个 —— 列表 ${total("listed")} · 免费 ${total("free")} · 测了 ${total("tested")} · 可用 ${total("ok")} · 保存 ${total("kept")} 个模型`)
    } else {
      say("error", `运行结束：${reports.length} 个任务，一个都没完成。`)
    }
    state.reports = reports.map((r) => (r.error ? { id: r.id, time: r.time, at: r.at, error: r.error } : { id: r.id, time: r.time, at: r.at, mode: r.mode, listed: r.listed, free: r.free, tested: r.tested, ok: r.ok, failed: r.failed, kept: r.kept, note: r.note, saved: r.saved }))
    if (!writeState(fs, dir, state)) say("warn", "状态文件写不进去（" + stateFile(dir) + "）：宿主重启后今天可能再跑一次。")
    return noMagpie
  }

  // tick 看一眼到点了没有，到了就跑。整个函数体都在 try 里：宿主里一个没人接的
  // rejection 会连累整个宿主（host.js 的 reportUnhandled、#7868），所以这里绝不
  // 让任何东西漏出去 —— 最坏情况是这一轮没跑成，日志里有一行错误。
  // running 保证同一时刻只有一轮：上一轮还没跑完时来了下一次 tick，直接跳过。
  // tried 是这个宿主实例试过的 (供应商, 槽)：失败也不重试（免得每个 tick 去撞
  // 上游）；重启宿主归零 —— 重启往往正是用户修了点什么之后。
  let running = false
  const tried = new Set()
  let pending = null
  let stopped = false
  const tick = async () => {
    if (running) {
      arm(opts.tickMs)
      return
    }
    running = true
    let wait = opts.tickMs
    try {
      const state = readState(fs, dir)
      const now = new Date()
      const jobs = dueJobs(now, opts, state, tried)
      if (jobs.length === 0) {
        wait = nextDelay(now, opts)
        return
      }
      for (const j of jobs) tried.add(j.id + "\u0000" + j.time)
      await runJobs(jobs, state, localDay(now, opts.timezone))
    } catch (e) {
      try {
        say("error", `调度出错：${e?.message ?? e}`)
      } catch {}
    } finally {
      running = false
      try {
        arm(wait)
      } catch {}
    }
  }

  // 一个 setTimeout 接着一个（不是 setInterval）：任何时刻只有一个待处理的
  // 定时器，到点前等得精确，到点后每个 tick 看一次。
  // unref：定时器不撑着事件循环。宿主在 magpie 关掉 stdin、且没有待处理的调用时
  // 会 process.exit(0) —— 带引用的定时器会让它退不出去。unref 之后 magpie 随时
  // 可以干净地停掉宿主，本插件不拖后腿。
  const arm = (ms) => {
    if (stopped) return
    try {
      pending = setTimeout(() => {
        pending = null
        void tick()
      }, Math.max(1000, ms))
      pending.unref?.()
    } catch {}
  }
  // 进程退出时把定时器清掉（没有 unref 的运行时里也能干净地结束）。
  const stop = () => {
    stopped = true
    if (pending) clearTimeout(pending)
    pending = null
  }
  try {
    process.once?.("exit", stop)
  } catch {}
  // 宿主起来后过一会儿先看一眼：已经过了今天的某个槽而它还没跑，就跑。
  arm(opts.startDelayMs)

  const plan = ids.map((id) => `${id} ${opts.schedules[id].times.join("/")}`).join("，")
  say("info", `已就绪（${opts.timezone === "local" ? "容器本地时间" : opts.timezone}）：${plan}，用 ${magpieExe(opts)}。`)
  return {}
}

export default { id: "free-models-keeper", server: FreeModelsKeeper }

// _internal 是给测试用的（magpie 文档：测试需要的东西放在一个对象上，
// 不然宿主会把每个导出的函数都当插件调用）。
export const _internal = {
  DEFAULTS,
  StepError,
  mergeOptions,
  timesOf,
  scheduleOf,
  schedulesOf,
  timezoneOf,
  wall,
  magpieExe,
  parseTestOutput,
  parseRefreshOutput,
  parseModelsOutput,
  parseApiOutput,
  runMagpie,
  workingPicks,
  chunk,
  runOnce,
  withRetries,
  localDay,
  slotDue,
  dueJobs,
  nextDelay,
  readState,
  writeState,
  stateFile,
  describe,
  STATE_FILE,
}
