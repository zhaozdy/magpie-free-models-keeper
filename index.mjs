// magpie-free-models-keeper —— 每天定时，替你在 magpie 里按一遍四个按钮：
//
//   1. 获取模型      magpie provider refresh <id>
//   2. 仅免费        读 magpie 自己存的供应商列表文件（只读），按 magpie 的
//                    「仅免费」规则筛出候选
//   3. 测试模型      magpie provider test <id> <模型…>
//   4. 只选可用+保存  magpie provider models <id> <通过的模型…>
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

const STATE_VERSION = 1
const STATE_FILE = "free-models-keeper.json"
const SERVICE = "free-models-keeper"

// 默认选项。用户在插件选项（plugins.json 的 options，或 magpie plugin options）里覆盖。
const DEFAULTS = {
  enabled: true,
  // 要处理的供应商 id（Providers 页每一行的灰色小字，或 `magpie providers` 的第二列）。
  // 空 = 不处理任何供应商：必须明确指定，免得装上就改了别人的供应商。
  providers: [],
  // 本机时间每天几点跑，0–23。到点之后第一次醒来时跑。
  hour: 4,
  // 到点后最多再晚多少分钟（错峰，0 = 不错峰）。
  jitterMinutes: 0,
  // 宿主启动时如果今天已经成功跑过，要不要再跑一次。
  runOnStartIfDoneToday: false,
  // 一批同时测多少个模型。magpie 的 provider test 自己按 4 并发跑，整批
  // 上限 90 秒；模型多时由这里分批，免得整批撞上超时。
  testBatchSize: 10,
  // 每条 magpie 命令最多等多久（毫秒）。refresh 上限 30 秒、test 上限 90 秒，
  // 这里留足余量；超时就当这一步失败。
  commandTimeoutMs: 150_000,
  // 某一步失败时最多重试几次、间隔多久。
  maxRetries: 1,
  retryDelayMs: 20_000,
  // 多久检查一次「到点了没有」（毫秒）。
  tickMs: 60_000,
  // 宿主起来后等多少秒再第一次检查（给 magpie 时间起来）。
  startDelayMs: 60_000,
  // 「每天几点」按哪个时区算。容器里的 magpie 多半跑在 UTC，而人想的是
  // 自己的钟点：这里写 IANA 的名字（Asia/Shanghai、Europe/Berlin…），
  // hour 就是那个地方的钟点。"local" 按容器自己的时区（容器设了 TZ 时用）。
  timezone: "Asia/Shanghai",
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

// mergeOptions 把用户选项并到默认值上；类型不对的字段回落到默认值。
const mergeOptions = (o) => {
  o = o && typeof o === "object" && !Array.isArray(o) ? o : {}
  return {
    enabled: asBool(o.enabled, DEFAULTS.enabled),
    providers: asArray(o.providers),
    hour: asInt(o.hour, 0, 23, DEFAULTS.hour),
    jitterMinutes: asInt(o.jitterMinutes, 0, 180, DEFAULTS.jitterMinutes),
    runOnStartIfDoneToday: asBool(o.runOnStartIfDoneToday, DEFAULTS.runOnStartIfDoneToday),
    testBatchSize: asInt(o.testBatchSize, 1, 64, DEFAULTS.testBatchSize),
    commandTimeoutMs: asInt(o.commandTimeoutMs, 1_000, 600_000, DEFAULTS.commandTimeoutMs),
    maxRetries: asInt(o.maxRetries, 0, 5, DEFAULTS.maxRetries),
    retryDelayMs: asInt(o.retryDelayMs, 0, 600_000, DEFAULTS.retryDelayMs),
    tickMs: asInt(o.tickMs, 10_000, 3_600_000, DEFAULTS.tickMs),
    startDelayMs: asInt(o.startDelayMs, 0, 3_600_000, DEFAULTS.startDelayMs),
    timezone: timezoneOf(o.timezone),
    // 高级：覆盖 magpie 可执行文件和缓存目录（一般不用设）
    magpieExe: trim(o.magpieExe),
    cacheDir: trim(o.cacheDir),
  }
}

// ---------------------------------------------------------------------------
// 找 magpie 和它存的列表文件
// ---------------------------------------------------------------------------

// magpieExe 是 magpie 的可执行文件。插件宿主把自己的可执行文件交给了插件：
// process.env.MAGPIE_EXE（host.go 的 hostEnv："$MAGPIE_EXE tui-helper"）。
// 选项里给了就用选项的；没有 MAGPIE_EXE 时退回到 PATH 上的 magpie。
const magpieExe = (opts, env = process.env) => opts.magpieExe || trim(env?.MAGPIE_EXE) || "magpie"

// cacheDir 是 magpie 的缓存目录：选项里给了就用，否则 XDG_CACHE_HOME/magpie，
// 再否则 ~/.cache/magpie（appdir.Cache，去掉便携模式那种本插件看不到的）。
const cacheDir = (opts, env = process.env) => {
  if (opts.cacheDir) return opts.cacheDir
  const xdg = trim(env?.XDG_CACHE_HOME)
  if (xdg) return xdg.replace(/[\\/]+$/, "") + "/magpie"
  const home = trim(env?.HOME) || trim(env?.USERPROFILE)
  return (home ? home.replace(/[\\/]+$/, "") : "") + "/.cache/magpie"
}

// liveFile 是 magpie 存某个供应商拉取到的模型列表的文件
// （catalog.LivePath：<缓存>/models/<id>/.json）。只读。
const liveFile = (opts, id, env) => cacheDir(opts, env) + "/models/" + id + "/.json"

// isChatModel：这个列表项是不是一个能对话的模型。magpie 自己把画图的
// （Draws）、拍视频的（Films）、做 embedding/rerank/语音的（Serves）模型
// 留给各自的 API，不当作对话模型 —— 「测试模型」也只测对话模型。
const isChatModel = (m) => !!m && typeof m.ID === "string" && m.ID !== "" && !m.Draws && !m.Films && !m.Serves && !m.Decides

// zeroPrice：这个供应商对它的报价是 0（Price 各项都是 0）。
const zeroPrice = (p) => {
  if (!p || typeof p !== "object") return false
  const nums = [p.input, p.output, p.cache_read, p.cache_write]
  return nums.every((n) => typeof n === "number" && n === 0) && !(p.tiers && p.tiers.length > 0)
}

// isFreeModel：与 magpie 窗口里 FREE 徽章的判定（app.js 的 listsFree）一致：
//   Free —— 套餐免费提供、不占额度（厂商的说法）
//   标价 $0 —— 这个供应商自己的报价（Price 各项为 0）
//   或 id 以 ":free" 结尾（OpenRouter 等厂商自己的叫法）
// 只有这三种算；不从倍率自己推算 —— 和 magpie 一样保守。
const isFreeModel = (m) => isChatModel(m) && (m.Free === true || zeroPrice(m.Price) || /:free$/i.test(m.ID))

// freeIds 从列表文件的内容里取出免费模型的 id（保持列表的顺序）。
const freeIds = (live) => {
  const models = Array.isArray(live?.models) ? live.models : Array.isArray(live?.Models) ? live.Models : []
  const out = []
  for (const m of models) {
    if (isFreeModel(m) && !out.includes(m.ID)) out.push(m.ID)
  }
  return out
}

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

// runOnce 对一个供应商跑完四步，返回一份报告。任何一步失败都抛 StepError，
// 这时「什么都没保存」—— 供应商的挑选还是原来的样子。
const runOnce = async ({ opts, id, fs, env = process.env, spawnImpl, onStep = () => {} }) => {
  const exe = magpieExe(opts, env)
  // 子进程继承宿主的全部环境变量（HOME / XDG_* / 代理设置……）：magpie 自己
  // 靠它们找到配置目录和缓存目录，和你在终端里运行它是同一个环境。
  const run = (args) => runMagpie({ exe, args, timeoutMs: opts.commandTimeoutMs, spawnImpl, env })
  const report = { id, at: new Date().toISOString(), listed: 0, free: 0, tested: 0, ok: 0, failed: 0, kept: 0, saved: [], failedModels: [], note: "" }

  // ---- 1. 获取模型 -------------------------------------------------------
  onStep("获取模型")
  const r1 = await run(["provider", "refresh", id])
  if (r1.notFound) throw new StepError("refresh", `找不到 magpie（${exe}）`, "no-magpie")
  if (r1.timedOut) throw new StepError("refresh", "获取模型超时", "timeout")
  const got = parseRefreshOutput(r1.stdout)
  if (r1.code !== 0 || !got) {
    const why = (stripAnsi(r1.stderr) || stripAnsi(r1.stdout)).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" ｜ ")
    throw new StepError("refresh", `获取模型失败：${why || `magpie 退出码 ${r1.code}`}`, "failed")
  }
  report.listed = got.count

  // ---- 2. 仅免费 ---------------------------------------------------------
  onStep(`从 ${got.count} 个模型里筛出免费的`)
  let live
  try {
    live = JSON.parse(fs.readFileSync(liveFile(opts, id, env), "utf8"))
  } catch (e) {
    throw new StepError("free", `读不到 magpie 存的模型列表（${liveFile(opts, id, env)}）：${e?.message ?? e}`, "no-list")
  }
  const candidates = freeIds(live)
  report.free = candidates.length
  if (candidates.length === 0) report.note = "列表里没有免费的模型"

  // ---- 3. 测试模型 -------------------------------------------------------
  const failed = []
  for (const batch of chunk(candidates, opts.testBatchSize)) {
    onStep(`测试 ${batch.length} 个模型`)
    const r3 = await run(["provider", "test", id, ...batch])
    if (r3.timedOut) throw new StepError("test", "测试模型超时", "timeout")
    // 退出码 1 只表示「有模型没应答」，是正常结果；别的才是出错
    const parsed = parseTestOutput(r3.stdout)
    const answered = parsed.ok.length + parsed.failed.length
    if (r3.code !== 0 && r3.code !== 1) {
      const why = (stripAnsi(r3.stderr) || stripAnsi(r3.stdout)).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" ｜ ")
      throw new StepError("test", `测试模型失败：${why || `magpie 退出码 ${r3.code}`}`, "failed")
    }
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

  // ---- 4. 只选可用，保存 -------------------------------------------------
  const picks = workingPicks(candidates, failed)
  report.kept = picks.length
  if (picks.length === 0 && candidates.length > 0) report.note = "所有免费模型都没通过测试，照实保存空列表"
  onStep(`保存 ${picks.length} 个可用的模型`)
  // 一个都没通过时用 none（Select none）：空的挑选列表在 magpie 里意思是
  // 「用供应商的列表」，会把所有模型都放出来。
  const r4 = await run(["provider", "models", id, ...(picks.length > 0 ? picks : ["none"])])
  if (r4.code !== 0) {
    const why = (stripAnsi(r4.stderr) || stripAnsi(r4.stdout)).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" ｜ ")
    throw new StepError("save", `保存失败：${why || `magpie 退出码 ${r4.code}`}`, "failed")
  }
  report.saved = picks
  return report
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
      const fatal = e?.code === "no-magpie" || e?.code === "no-list"
      if (fatal || attempt >= opts.maxRetries) throw e
      await sleep(opts.retryDelayMs)
    }
  }
}

// ---------------------------------------------------------------------------
// 调度与状态
// ---------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, "0")

// localDay 是 d 在 opts 时区的日期 "YYYY-MM-DD"（一天按那个地方的日历算，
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

// dueAt 是「今天到点」的时刻：opts 时区的 opts.hour 点，加上按日期固定的
// 错峰偏移。now 是当前时刻（Date）。
const dueAt = (now, opts) => {
  const w = wall(now, opts.timezone)
  const seed = (w.y * 372 + (w.mo + 1) * 31 + w.d) % 997
  const shift = opts.jitterMinutes > 0 ? seed % (opts.jitterMinutes + 1) : 0
  return wallToUtc(w.y, w.mo, w.d, opts.hour, shift, opts.timezone)
}

// shouldRun 说现在该不该跑：过了今天的到点时刻，并且今天还没有试过（或者：
// 今天成功跑过了，但用户说宿主起来后再跑一次）。
//
// 「试过」和「成功过」是两回事：一个所有供应商都失败的日子也记作试过 ——
// 否则每个 tick 都会再去把上游撞一遍。只有 runOnStartIfDoneToday 能让同一天
// 再跑一次，而它只对「今天成功过」有效：失败的日子不会被它变成无限重试。
const shouldRun = ({ now, opts, lastRunOn, lastTryOn }) => {
  if (now < dueAt(now, opts)) return false
  const zone = opts.timezone
  if (lastTryOn !== localDay(now, zone)) return true // 今天还没试过
  return opts.runOnStartIfDoneToday && lastRunOn === localDay(now, zone)
}

// nextDelay 是到下一次检查的毫秒数：到点前等到点（最多一个 tick）。
const nextDelay = ({ now, opts }) => {
  const toDue = dueAt(now, opts) - now
  return toDue > 0 ? Math.min(toDue + 1000, opts.tickMs) : opts.tickMs
}

// 状态文件：上次是哪一天跑的。宿主会被 magpie 重启（添加、移除、开关插件
// 都会），重启后本插件重新加载 —— 靠它保证一天只跑一次。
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
      const day = (x) => (typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : "")
      return { version: STATE_VERSION, lastRunOn: day(v.lastRunOn), lastTryOn: day(v.lastTryOn), lastReports: Array.isArray(v.lastReports) ? v.lastReports.slice(-50) : [] }
    }
  } catch {}
  return { version: STATE_VERSION, lastRunOn: "", lastTryOn: "", lastReports: [] }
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
  if (opts.providers.length === 0) {
    say("warn", "还没指定供应商：在插件选项里设置 providers（供应商 id 的数组）后才会运行，例如 magpie plugin options magpie-free-models-keeper '{\"providers\":[\"openrouter\"]}'。现在什么都不做。")
    return {}
  }

  const runAll = async () => {
    const state = readState(fs, dir)
    say("info", `开始一次运行：${opts.providers.join(", ")}`)
    const reports = []
    let noMagpie = false
    for (const id of opts.providers) {
      try {
        const r = await withRetries(() => runOnce({ opts, id, fs, onStep: (m) => say("info", `${id}: ${m}`) }), opts)
        reports.push(r)
        say("info", `${id}: 完成 —— ${describe(r)}`)
        if (r.failedModels.length > 0) {
          const shown = r.failedModels.slice(0, 8).map((x) => `${x.model}${x.status ? " " + x.status : ""}${x.error ? " " + x.error : ""}`)
          say("info", `${id}: 没应答的模型（${r.failedModels.length} 个${r.failedModels.length > 8 ? "，只列前 8 个" : ""}）：${shown.join(" ｜ ")}`)
        }
      } catch (e) {
        say("error", `${id}: 没有完成，什么都没保存 —— ${e.message}`)
        reports.push({ id, at: new Date().toISOString(), error: e.message })
        if (e?.code === "no-magpie") noMagpie = true
      }
      // 找不到 magpie 的话剩下的也不会找到
      if (noMagpie) break
      await sleep(2_000) // 供应商之间隔开一点
    }
    const done = reports.filter((r) => !r.error)
    if (done.length > 0) {
      const total = (k) => done.reduce((a, r) => a + (r[k] || 0), 0)
      say(reports.length === done.length ? "info" : "warn", `运行结束：${reports.length} 个供应商，完成 ${done.length} 个 —— 列表 ${total("listed")} · 免费 ${total("free")} · 测了 ${total("tested")} · 可用 ${total("ok")} · 保存 ${total("kept")} 个模型`)
    } else {
      say("error", `运行结束：${reports.length} 个供应商，一个都没完成。`)
    }
    // 今天跑过了（至少一个供应商完整走完四步）。没完成的那些明天会再试。
    if (done.length > 0) state.lastRunOn = localDay(new Date(), opts.timezone)
    state.lastReports = reports.map((r) => (r.error ? { id: r.id, at: r.at, error: r.error } : { id: r.id, at: r.at, listed: r.listed, free: r.free, tested: r.tested, ok: r.ok, failed: r.failed, kept: r.kept, note: r.note, saved: r.saved }))
    if (!writeState(fs, dir, state)) say("warn", "状态文件写不进去（" + stateFile(dir) + "）：宿主重启后今天可能会再跑一次。")
    return noMagpie
  }

  // tick 看一眼到点了没有，到了就跑。整个函数体都在 try 里：宿主里一个没人接的
  // rejection 会连累整个宿主（host.js 的 reportUnhandled、#7868），所以这里绝不
  // 让任何东西漏出去 —— 最坏情况是这一轮没跑成，日志里有一行错误。
  // running 保证同一时刻只有一轮：上一轮还没跑完时来了下一次 tick，直接跳过。
  let running = false
  let pending = null
  let stopped = false
  const tick = async () => {
    if (running) {
      arm(opts.tickMs) // 上一轮还在跑：过一会儿再看
      return
    }
    running = true
    let wait = opts.tickMs
    try {
      const state = readState(fs, dir)
      const now = new Date()
      if (!shouldRun({ now, opts, lastRunOn: state.lastRunOn, lastTryOn: state.lastTryOn })) {
        wait = nextDelay({ now, opts }) // 还没到点：等到点（最多一个 tick）
        return
      }
      // 今天试过了 —— 不论成败，先记下来再跑。一个所有供应商都失败的日子，
      // 不该每个 tick 都再去把上游撞一遍（获取 + 测试 + 重试）；明天的到点再试。
      // 先记再跑：跑的过程中宿主被重启，也不会接着再跑一轮。
      state.lastTryOn = localDay(now, opts.timezone)
      if (!writeState(fs, dir, state)) say("warn", "状态文件写不进去（" + stateFile(dir) + "）：宿主重启后今天可能会再跑一次。")
      await runAll()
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
  // 宿主起来后过一会儿先看一眼：已经过了今天的到点时刻而今天还没跑，就跑。
  arm(opts.startDelayMs)

  say("info", `已就绪：每天 ${pad(opts.hour)}:00 左右（${opts.timezone === "local" ? "容器本地时间" : opts.timezone}）处理 ${opts.providers.join(", ")}，用 ${magpieExe(opts)}。`)
  return {}
}

export default { id: "free-models-keeper", server: FreeModelsKeeper }

// _internal 是给测试用的（magpie 文档：测试需要的东西放在一个对象上，
// 不然宿主会把每个导出的函数都当插件调用）。
export const _internal = {
  DEFAULTS,
  StepError,
  mergeOptions,
  magpieExe,
  cacheDir,
  liveFile,
  isFreeModel,
  freeIds,
  zeroPrice,
  parseTestOutput,
  parseRefreshOutput,
  runMagpie,
  workingPicks,
  chunk,
  runOnce,
  withRetries,
  localDay,
  dueAt,
  shouldRun,
  nextDelay,
  readState,
  writeState,
  stateFile,
  describe,
  STATE_FILE,
}
