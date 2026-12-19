# magpie-free-models-keeper

一个 [magpie](https://github.com/yetone/magpie) 插件：**按每个供应商自己的时间表**，定时替你对它按一遍 magpie 自带的四个按钮：

1. **获取模型** —— 拉取上游的模型列表
2. **仅免费** —— 筛出免费的模型
3. **测试模型** —— 给每个免费模型发一个极小的请求，看它能不能应答
4. **只选可用 → 保存** —— 把应答了的保存为这个供应商的挑选

每个供应商一天可以跑多次，各供应商的次数和时间都不同。这四件事都是 magpie 本来就有的功能，插件只是让它们自动化。所有请求都由 **magpie 自己发出**（用它已经保存的密钥、代理和设置），插件完全不接触供应商的 API，不需要任何额外的密钥或权限。

## 安装

```sh
magpie plugin add github:zhaozdy/magpie-free-models-keeper
```

## 设置（GUI）

装好后有两个地方可以设置，改的都是这同一个插件的配置：

1. **每个供应商的编辑器里**多出一行「自动更新」面板（在这个供应商的「高级」之前）——
   勾「自动更新」、点「添加时间」、点「保存」。这样只改这一个供应商，其他供应商不动。
   这个面板知道自己在哪个供应商里，所以不用选。面板里还有一个**「视为免费」**的勾选框：
   勾上以后，这个供应商的模型不做免费筛选，全部当免费的来测（任何供应商都能勾）。
2. **插件自己的页面**（Plugins 页里点开「免费模型自动更新」）——
   顶部填时区，下面把这个 magpie 的**所有供应商**列成卡片，每张卡有自己的开关、**「视为免费」**开关和时间点，
   底部的「保存全部」一次保存。适合统一设、或给多个供应商一起设。

两边保存都会**先读服务器上当前的值再合并**：只改自己这一项，不会把另一边刚改的
其他供应商盖掉。页面只列它知道的供应商，未列出的供应商其设置原样保留。

两边显示的是**同一份配置**，所以会互相同步：

- **页面列的是 magpie 现在的全部供应商**（`providers:list`），加上配置里还留着时间表的供应商。
  在供应商页新加了供应商之后不用重开窗口：页面被切回来时、窗口重新聚焦时、以及页面可见时每 3 秒
  各读一次，新供应商就会出现在卡片里。
- **供应商编辑器里的面板和插件页面双向同步**：在任一边保存了某个供应商的时间，另一边在读一次之后
  就显示同样的开关和时间点（切回来 / 聚焦 / 可见时每 3 秒读一次，只读不写）。
- 你在任一边**改了还没保存**的内容不会被这次读取盖掉，会一直留到你点保存；保存时也只写自己那部分。
- 这个读取只用 `options.get`（以及页面的 `providers:list`），**从不写**，所以不会触发 magpie 的
  「一秒最多写一次」的限制，也不会因为插件在后台而多跑任何东西（页面被移走 / 窗口隐藏时不读）。

- 时间点按顶部的时区算（默认 `Asia/Shanghai`）；点「添加时间」默认填 `04:00`，可以改，一天可加多个。
- 勾了启用但一个时间都没填：保存时自动按 `04:00` 记下（不然后端会当没配、永远不跑）。
- 关掉开关并删光时间 → 该项从配置里移除。
- 插件页面若显示英文或中文标题，是 magpie 按界面语言选 `titles`；两种都提供了。
- 改了配置之后不用重启 magpie：调度器每 10 秒看一次，下一轮按新配置走。

## 配置长什么样

插件选项里的 `schedules` 是「供应商 id → 时间表」：

```json
{
  "schedules": {
    "nvidia":      { "enabled": true, "times": ["04:00", "14:30"] },
    "workbuddy-2": { "enabled": true, "times": ["03:00"], "treatAsFree": true }
  },
  "timezone": "Asia/Shanghai"
}
```

`treatAsFree: true` 表示这个供应商**不走 magpie 的「仅免费」筛选**：它的每个模型都当作免费的来测，
测过能应答的就保存为挑选。任何供应商都可以勾，不限于 magpie 判定免费的那些。

也可以用命令行设置：

```sh
magpie plugin options github:zhaozdy/magpie-free-models-keeper \
  '{"schedules":{"nvidia":{"enabled":true,"times":["04:00","14:30"]},"workbuddy-2":{"enabled":true,"times":["03:00"]}},"timezone":"Asia/Shanghai"}'
```

不配置任何供应商时插件什么都不做，只在日志里提醒一句。这是有意的：装上插件不该悄悄改掉任何供应商。

## 选项

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `schedules` | `{}` | 供应商 id → `{ enabled, times: ["HH:MM", …], treatAsFree: false }`。空 = 不处理任何供应商。`treatAsFree: true` = 这个供应商的全部模型都当免费的来测（跳过「仅免费」） |
| `timezone` | `Asia/Shanghai` | 时间按哪个时区算（IANA 名字）。容器里的 magpie 多半是 UTC，所以不按容器的钟点；`"local"` 按容器自己的时区 |
| `enabled` | `true` | 总开关，设为 `false` 全部暂停 |
| `testBatchSize` | `10` | 一批同时测多少个模型（magpie 自己按 4 并发、整批 90 秒上限执行，模型多时自动分批） |
| `maxRetries` | `1` | 某一步失败时的重试次数 |
| `retryDelayMs` | `20000` | 重试间隔 |
| `commandTimeoutMs` | `150000` | 每条 magpie 命令最多等多久 |
| `magpieExe` | 宿主给的 `MAGPIE_EXE`，否则 `PATH` 上的 `magpie` | magpie 可执行文件（一般不用设） |

## 它怎么工作

每一步都是 magpie 自己的命令行，和窗口里的按钮是同一份代码：

| 按钮 | 命令 |
| --- | --- |
| 获取模型 | `magpie provider refresh <id>` |
| 仅免费 | `magpie provider models <id> free`（切到「仅免费」，magpie 自己的判定）+ `magpie models` 读出它判定的免费模型 |
| 视为免费（可选） | `magpie models` + `magpie model apis <id>` 读出这个供应商的全部模型，跳过「仅免费」 |
| 测试模型 | `magpie provider test <id> <模型…>` |
| 只选可用 + 保存 | `magpie provider models <id> <通过的模型…>` |

- **"仅免费"的判定**完全用 magpie 自己的：插件不去复刻它的免费规则（对照 models.dev 的价格、厂商的说法、`:free` 后缀……），而是切到 magpie 的「仅免费」选项，再读它此时暴露的模型。
- **"视为免费"**（每个供应商一个开关，面板和页面都能勾）：这个供应商的模型一个都不筛，全当免费的来测。
  候选来自两处只读命令——`magpie models`（它现在暴露的）和 `magpie model apis <id>`（它有的全部模型，不受
  `magpie models` 只印前 24 个的限制）。老版本 magpie 没有 `model` 子命令时，只用 `magpie models` 的那部分，不报错。
  这条路径**不会**把供应商切到「仅免费」，所以中途出错时它的暴露方式保持原样。
- **"只选可用"的语义**和窗口里的按钮一致：测试失败的取消挑选；测试成功的保留。
- **挑选之外没有别的了。** 保存挑选后，供应商就处于「仅所选」模式；两次运行之间新上架的免费模型要等下一次运行才会加入。

- **模型一个都没有的特例**：如果这个供应商免费的没有、不免费的也没有（magpie 刷新回来 0 个模型，或免费列表和全部模型列表都是空），
  插件就到此为止——不测、不保存，只报告「这个供应商现在没有任何模型」。这时供应商的暴露方式保持运行前的样子。
  如果免费列表是空的、但不免费的模型还在，照旧写 `none`（这个供应商一个都不服务），和以前一样。

## 行为说明

- **每个时间槽一天跑一次。** 跑过的 (供应商, 时间) 记在配置目录下的 `free-models-keeper.json` 里。magpie 重启插件宿主（添加/移除/开关任何插件都会）后，插件重新加载，靠这个文件知道哪些槽已经跑过，不会重跑。
- **失败的槽不锁死。** 一个槽失败了，这个宿主实例不会再试（免得每个 tick 去撞上游）；但宿主重启后到点了会再试一次——重启往往正是你修了点什么之后。
- **什么时候跑。** 每个时间点到了之后的下一次检查时跑；如果 magpie 那时没开着，下次启动时会补跑「今天已经过了但还没跑」的槽。
- **全部失败时照实保存空列表。** 如果某天所有免费模型都没应答，供应商的挑选会被清空（相当于「全不选」），agent 在该供应商恢复前用不了它的模型，下个时间点自动重试。
- **任何一步出错，什么都不改。** 供应商的挑选保持原来的样子——中途切到了「仅免费」的，会按运行前的暴露列表切回去。勾了「视为免费」的供应商没被切过模式，出错时也一条写命令都不补发。

## 对 magpie 的影响：没有

- 不提供供应商、不登录任何服务、**没有返回任何钩子**
- **不往 stdout 写任何东西**（那会破坏宿主的协议线），日志只走 `client.app.log`
- **定时器全部 `unref`**：magpie 关掉宿主时它能干净退出，不会被拖住
- **magpie 命令还在跑时宿主被停掉，宿主照样能退出**（有测试）
- **插件函数永不抛出、永不漏出未处理的 rejection**
- 没配置 `schedules` 时什么都不做
- 写 magpie 的缓存列表文件？**从不**，只读。它自己的状态文件是配置目录下的 `free-models-keeper.json`，可随手删

卸载：`magpie plugin remove github:zhaozdy/magpie-free-models-keeper`。供应商的挑选保持最后一次保存的样子。

## 看日志

插件只通过 `client.app.log` 写日志，在 magpie 的日志里以 `plugin [level]: [free-models-keeper] …` 的形式出现：

```
plugin info: [free-models-keeper] 已就绪（Asia/Shanghai）：nvidia 04:00/14:30，workbuddy-2 03:00，用 /magpie。
plugin info: [free-models-keeper] 开始：nvidia@04:00
plugin info: [free-models-keeper] nvidia: 获取模型
plugin info: [free-models-keeper] nvidia: 测试 12 个模型
plugin info: [free-models-keeper] nvidia: 保存 9 个可用的模型
plugin info: [free-models-keeper] nvidia@04:00: 完成 —— 列表 312 · 免费 27 · 测了 27 · 可用 9 · 没应答 18 · 保存 9 个
plugin info: [free-models-keeper] 运行结束：1 个任务，完成 1 个 —— 列表 312 · 免费 27 · 测了 27 · 可用 9 · 保存 9 个模型
```

## 测试

```sh
npm test     # node --test index.test.mjs host.test.mjs page.test.mjs
```

不需要任何依赖。`index.test.mjs` 用一个假的 `magpie`（`test/fake-magpie.mjs`，输出格式照 magpie 命令行的源码写）通过**真实的子进程**跑完四步和各种失败路径；`host.test.mjs` 用 magpie 自己的加载规则（`host.js` 的 `entries`/`servers`）在子进程里加载插件，检查它不拖住宿主退出、不往协议流里写东西、不漏出未处理的 rejection、命令挂住时宿主也能停；`page.test.mjs` 用 `test/dom.mjs` 这个小 DOM 跑真的页面脚本和面板脚本，检查脚本不抛错、以及一次保存实际会写进去什么。

## 兼容性

- magpie 带 `provider refresh` / `provider test` / `provider models` 命令和面板（`panels`、`page`）支持的版本。
- 运行在 magpie 的插件宿主（Bun）里；在 Node 20+ 下也能加载。
- Windows、macOS、Linux。Windows 上用 npm 全局装的 magpie 是一个 `.cmd`，插件会经 shell 运行它。

## 许可证

MIT
