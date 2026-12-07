# Pine 消息协议：tv_chart ⇄ sandbox iframe ⇄ Worker；editor ⇄ Flutter（冻结，2026-12-08）

实现方：门户（浏览器沙箱）；服务端沙箱（SB）输出复用同一个 `PineResult` schema。
PineTS 版本锁定 **0.13.1**（npm `pinets`，AGPL-3.0；门户与 SB 同版本、同 `package-lock` 哈希）。

> **sandbox 页的 CSP 见 §5（定案：哈希源 + `blob:` + `'unsafe-eval'`，不用 `'self'`）。浏览器端不做白名单，不需要 `pineToJS`；`contracts/pinets-build/` 只给服务端沙箱（SB）用。**

## 1. 拓扑

```
tv_chart.html（门户源，持有令牌）
  └─ <iframe sandbox="allow-scripts" src="/pine/sandbox.html">   ← 不透明源 origin "null"，无 allow-same-origin
        ├─ <script src="/pine/worker-src.js" integrity="sha256-…" crossorigin="anonymous">   定义 self.__PINE_WORKER__ = "<Worker 源码字符串>"
        ├─ <script src="/pine/sandbox.js" integrity="sha256-…" crossorigin="anonymous">      new Worker(blob:...)，转发消息、计时、terminate
        └─ Worker(blob:)                         PineTS 运行；不注册 provider；setImportResolver(null)
```
- 不透明源里不能用 `new Worker('/pine/worker.js')`（跨源），也不能 `fetch` 自己的脚本（`connect-src 'none'`），所以 Worker 源码以字符串形式由 `worker-src.js` 带入，再建 Blob（已验证可行）。
- PineTS 用浏览器构建 `pinets/dist/pinets.min.browser.es.js`，由 esbuild 打包成 IIFE 再转成字符串。

## 2. 消息（全部经 `postMessage`，结构化克隆，不传函数）

公共字段：`type`、`protocol: 1`、`nonce`（`crypto.randomUUID()`，每次运行一个）。

### 2.1 sandbox → tv_chart：`pine.ready`
```json
{ "type": "pine.ready", "protocol": 1, "engine": { "name": "pinets", "version": "0.13.1" } }
```
iframe 加载完成、Worker 创建成功后发一次。tv_chart 在收到 `pine.ready` 之前不发 `pine.run`。

### 2.2 tv_chart → sandbox：`pine.run`
```json
{ "type": "pine.run", "protocol": 1, "nonce": "6c0e…", "code": "//@version=5\n…",
  "bars": [ { "openTime": 1791432000000, "open": 2650.1, "high": 2653.2, "low": 2648.0, "close": 2651.7, "volume": 1200, "closeTime": 1791435599999 } ],
  "inputs": { "Fast length": 9 }, "timeoutMs": 10000 }
```
- `code` ≤ 64 KB；`bars` 1～5000 根（手机默认 2000），按 `openTime` 升序，数值为 number（由行情的十进制字符串 `Number()` 转换）；`volume` 可为 0。
- `inputs`：可选，`input.*` 标题到值的映射，≤ 50 项。
- `timeoutMs`：1000～10000，默认 10000。

### 2.3 tv_chart → sandbox：`pine.cancel`
`{ "type": "pine.cancel", "protocol": 1, "nonce": "6c0e…" }` → sandbox terminate 当前 Worker 并新建一个，回一条 `pine.result`（`ok=false`，`errors[0].code="cancelled"`）。

### 2.4 sandbox → tv_chart：`pine.result`
```json
{ "type": "pine.result", "protocol": 1, "nonce": "6c0e…", "ok": true,
  "plots": [ { "id": "Fast", "title": "Fast", "kind": "line", "color": "#2962FF", "pane": "overlay", "values": [null, 2651.2, …] } ],
  "shapes": [ { "time": 1791432000000, "title": "Buy", "shape": "triangleup", "location": "belowbar", "color": "#4CAF50", "text": null } ],
  "signals": [ { "side": "long", "entryTime": 1791432000000, "entryPrice": 2712.32, "exitTime": 1791640800000, "exitPrice": 2772.65 } ],
  "errors": [], "stats": { "ms": 79, "bars": 500 } }
```
映射规则（sandbox 内的粘合代码，取自 PineTS `Context`，字段已核实）：
- `plots`：`ctx.plots` 中不以 `__` 开头、值为数值的项；`values[i]` 与 `bars[i]` 对齐，`NaN/±Infinity → null`；`color` 取 `options.color`。
- `shapes`：`plotshape` / `plotchar` 产生的布尔序列中为 `true` 的点。PineTS 0.13.1 的原始值是 `options.shape = "shape_triangle_up"`、`options.location = "BelowBar"`，sandbox 规范化为 `shape = 去掉 "shape_" 前缀再去掉下划线`（→ `triangleup`）、`location = 小写`（→ `belowbar`）；`color`、`text` 原样。（已用真实输出加 zod 校验确认，见 `portal/tool/pine/test/fixtures/pine.result.ok.json`。）
- `signals`：`ctx.strategy.closedtrades` + `ctx.strategy.opentrades`（`entry_time/entry_price/exit_time/exit_price`；未平仓的 `exit*` 为 null；`side` 由 `size` 正负判定）。只用于标记与 5 项统计（仅作分析展示），不含手续费、滑点。
- 门户按 `signals` 算每笔收益率 `(exit−entry)/entry×(long?1:−1)`，未平仓不计，交给门户的统计接口 `cpAiScript/metrics`（5 项基本统计）。

失败：
```json
{ "type": "pine.result", "protocol": 1, "nonce": "6c0e…", "ok": false, "plots": [], "shapes": [], "signals": [],
  "errors": [ { "code": "syntax", "message": "Unexpected token RPAREN ')' at 3:14", "line": 3, "column": 14 } ], "stats": { "ms": 3, "bars": 500 } }
```

`errors[].code`：
| code | 来源 |
|---|---|
| `syntax` | PineTS 转译失败（消息带 `行:列`，sandbox 解析成 `line/column`） |
| `runtime` | `PineRuntimeError` 或其他运行异常 |
| `timeout` | 超过 `timeoutMs`，Worker 被 terminate |
| `cancelled` | 收到 `pine.cancel` |
| `too_large` | 结果超出 §3 的上限（截断前检测，整次判失败） |
| `invalid_input` | `pine.run` 自身没通过 zod 校验 |
| `engine_unavailable` | Worker 创建失败或 PineTS 加载失败（含 CSP 拒绝 eval） |
| `forbidden_call` | 仅 SB 返回（白名单拒绝 `request.*` 等），浏览器不做白名单 |

## 3. zod schema（门户与 SB 共用；版本 zod 4.x，已用 4.6.7 验证通过）

```ts
import { z } from 'zod';

export const LIMITS = { bars: 5000, plots: 32, shapes: 5000, signals: 2000, errors: 20, text: 200, codeBytes: 65536 } as const;

const finite = z.number().finite();
const nullableNum = finite.nullable();
const ms = z.number().int().nonnegative();
const short = z.string().max(LIMITS.text);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/).nullable();

export const Bar = z.object({
  openTime: ms, open: finite, high: finite, low: finite, close: finite, volume: finite.nonnegative(), closeTime: ms,
}).strict();

export const PineRun = z.object({
  type: z.literal('pine.run'), protocol: z.literal(1), nonce: z.string().uuid(),
  code: z.string().min(1).refine(s => new TextEncoder().encode(s).length <= LIMITS.codeBytes, 'code too large'),
  bars: z.array(Bar).min(1).max(LIMITS.bars),
  inputs: z.record(short, z.union([finite, z.boolean(), short])).optional()
    .refine(o => !o || Object.keys(o).length <= 50, 'too many inputs'),
  timeoutMs: z.number().int().min(1000).max(10000).default(10000),
}).strict();

export const PineCancel = z.object({ type: z.literal('pine.cancel'), protocol: z.literal(1), nonce: z.string().uuid() }).strict();

export const PineReady = z.object({
  type: z.literal('pine.ready'), protocol: z.literal(1),
  engine: z.object({ name: z.literal('pinets'), version: short }).strict(),
}).strict();

export const PineError = z.object({
  code: z.enum(['syntax', 'runtime', 'timeout', 'cancelled', 'too_large', 'invalid_input', 'engine_unavailable', 'forbidden_call']),
  message: short, line: z.number().int().positive().optional(), column: z.number().int().positive().optional(),
}).strict();

export const PineResult = z.object({
  type: z.literal('pine.result'), protocol: z.literal(1), nonce: z.string().uuid(), ok: z.boolean(),
  plots: z.array(z.object({
    id: short, title: short, kind: z.enum(['line', 'histogram', 'area', 'columns', 'circles', 'cross', 'stepline']),
    color, pane: z.enum(['overlay', 'separate']), values: z.array(nullableNum).max(LIMITS.bars),
  }).strict()).max(LIMITS.plots),
  shapes: z.array(z.object({
    time: ms, title: short,
    shape: z.enum(['triangleup', 'triangledown', 'arrowup', 'arrowdown', 'circle', 'cross', 'xcross', 'diamond', 'square', 'flag', 'labelup', 'labeldown', 'char']),
    location: z.enum(['abovebar', 'belowbar', 'top', 'bottom', 'absolute']), color, text: short.nullable(),
  }).strict()).max(LIMITS.shapes),
  signals: z.array(z.object({
    side: z.enum(['long', 'short']), entryTime: ms, entryPrice: finite.positive(),
    exitTime: ms.nullable(), exitPrice: finite.positive().nullable(),
  }).strict()).max(LIMITS.signals),
  errors: z.array(PineError).max(LIMITS.errors),
  stats: z.object({ ms, bars: z.number().int().min(0).max(LIMITS.bars) }).strict(),
}).strict();

export type PineResult = z.infer<typeof PineResult>;
```

## 4. 安全与时序规则

tv_chart（父页）：
1. 只处理 `event.source === sandboxFrame.contentWindow` **且** `event.origin === "null"` 的消息；`pine.result` 还要求 `nonce` 等于当前运行的 nonce，否则丢弃。
2. 先 `PineReady.safeParse` / `PineResult.safeParse`，失败按 `engine_unavailable` 处理并重建 iframe。
3. 向 iframe 发消息用 `targetOrigin "*"`（不透明源无法指定）；消息里只有代码和 K 线，没有令牌、Cookie 或用户信息。
4. 看门狗：iframe 创建后 5 s 内没有 `pine.ready` → 销毁重建一次，仍失败则显示“脚本引擎不可用”；`pine.run` 发出后 `timeoutMs + 2000` ms 内没有结果 → 销毁并重建 iframe，按 `timeout` 显示。
5. 同一时刻只允许一个运行；新运行先发 `pine.cancel`。
6. 渲染：所有文字（标题、`text`、错误消息）当纯文本；每次运行前清掉上一次的图层，保留“撤销”。

sandbox.js：
1. 只接受 `event.source === parent` 的消息，`PineRun.safeParse` 失败回 `invalid_input`。
2. 每次运行设 `setTimeout(timeoutMs)`，到时 `worker.terminate()` 并新建 Worker，回 `timeout`。
3. 结果用 `PineResult.safeParse` 自检，超上限回 `too_large`，不截断。
4. 回消息 `parent.postMessage(msg, "*")`。

Worker：`new PineTS(bars)`（只用传入数组，不注册任何 provider）；`pine.setImportResolver(null)`；不读 `self.location` 以外的任何东西。

## 5. CSP 与静态托管（sandbox.html、worker-src.js、sandbox.js）

定案（经真实浏览器实测修订，2026-12-08，最终版）：

```
default-src 'none'; script-src 'sha256-<worker-src.js>' 'sha256-<sandbox.js>' blob: 'unsafe-eval'; worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'
```
- **只通过 `sandbox.html` 的 `<meta http-equiv="Content-Security-Policy">` 下发**：由门户的 `build.mjs` 从 `sandbox.template.html` 生成，构建时把两个哈希写进 meta（不依赖服务器响应头，不手填）。
- `'sha256-<…>'` 是 `worker-src.js`、`sandbox.js` 两个文件内容的 SHA-256（base64）。`sandbox.html` 中两个 `<script src>` 带对应的 `integrity="sha256-<…>"` 和 `crossorigin="anonymous"`（不透明源加载这两个文件属于跨源请求，CSP3 对外部脚本按 integrity 匹配哈希源）。
- **静态托管要求**：`/pine/worker-src.js` 和 `/pine/sandbox.js` 必须返回 `Access-Control-Allow-Origin: *`，否则 `crossorigin` 加载失败（由部署配置）。
- **不用 `'self'`**：在真实 Chrome 中发现，`script-src 'self'` 下沙箱里的 Blob Worker 仍能 `importScripts` 同源门户地址，GET 会到达服务器。改成只允许这两个哈希加 `blob:` 后，Worker 无法再加载任何同源或外部脚本。
- `'unsafe-eval'` 只加在不透明源沙箱页 `pine/sandbox.html`（及它加载的两个脚本和 Blob Worker）上：PineTS 0.13.1 用 `new Function(...)` 编译转译结果，没有它就报 “… 'unsafe-eval' is not an allowed source …”（在 Chrome 158、Edge 158 实测）。tv_chart 和门户其他页面一律不加。
- 保留 `connect-src 'none'`，iframe 不加 `allow-same-origin`：沙箱不能联网，读不到 Cookie 和 localStorage，`origin` 为 `"null"`（冒烟测试已确认 fetch、cookie、localStorage 三项）。
- 历史：方案原文 `script-src 'self' blob:` 下 PineTS 无法运行；曾提出 `script-src 'self' blob: 'unsafe-eval'`，已被本节取代。

**必备回归测试（同源 `importScripts` 被拦截已在 Chrome、Edge 实测通过）**：在 sandbox 页和其 Worker 内分别执行 `fetch`、`XMLHttpRequest`、`WebSocket`、`importScripts('/任意同源路径')`、`importScripts('https://…')`、`document.cookie`、`localStorage`、`indexedDB.open`、访问 `parent.document`，断言全部失败，**且服务器访问日志里没有对应请求**；断言 `self.origin === "null"`；断言 tv_chart 页的 CSP 不含 `'unsafe-eval'`；断言 `worker-src.js` 或 `sandbox.js` 被篡改一个字节后不能执行。

Android WebView：由真机验证同一组头（含 integrity 匹配）；Windows 桌面版无 WebView，显示“暂不可用”。

## 6. editor.html ⇄ Flutter（沿用 KlinePost 通道）

| 方向 | type | 字段 |
|---|---|---|
| editor → Flutter | `editor.ready` | `{protocol:1}` |
| editor → Flutter | `editor.run` | `{code}`（Ctrl+Enter） |
| editor → Flutter | `editor.save` | `{code, name?}`（Ctrl+S；存储由 Flutter 做，按用户 id 分键，≤ 50 个、单个 ≤ 64 KB） |
| editor → Flutter | `editor.askAi` | `{code, prompt, mode: write|fix|explain}` |
| editor → Flutter | `editor.changed` | `{dirty: boolean, code: string}`（**增补（2026-12-08）**：带当前全文，防抖 250 ms，供 Flutter 工具栏的运行、保存、问 AI、导出使用） |
| Flutter → editor | `editor.setCode` | `{code, name?, readOnly?: boolean}` |
| Flutter → editor | `editor.markErrors` | `{errors: PineError[]}`（定位行列） |
| Flutter → editor | `editor.setTheme` / `editor.setLocale` | `{theme}` / `{locale}` |

编辑器不执行代码；`editor.run` 由 Flutter 转给 tv_chart，再走 §2。
