# AnyListen × MusicFree 适配扩展 — 环境事实与实现记录

本文件记录**实际阅读源码后确认**的事实（不是猜测），以及由此产生的设计取舍。
查阅的仓库（浅克隆于 `.refs/`，已加入 `.gitignore`）：

| 仓库 | 用途 |
| --- | --- |
| `any-listen/extension-kit` | 构建工具 + **扩展 API 类型定义**（权威） |
| `any-listen/extension-template` | 工程结构模板 |
| `any-listen/any-listen-extension-lx-api-source-loader` | 架构参考（LX 音源加载器） |
| `any-listen/any-listen`（主仓库，按需抓取单文件） | **扩展运行时真相**：vm 上下文、隔离上下文、request、代理 |
| `maotoumao/musicfree-skills` | MusicFree 插件协议完整版 |

---

## 0. 关键环境事实（逐条有源码依据）

### 0.1 AnyListen 扩展的两种执行环境

扩展包结构：`ext.tgz`（内含 `main.js`、`manifest.json`、`resources/`、`i18n/`）+ `sig`（RSA-SHA256 签名 + 公钥）。

**主进程 `main.js`** —— `packages/shared/app/modules/worker/extensionService/vm/index.ts`：

```ts
const vmContext = vm.createContext(context, { codeGeneration: { strings: false, wasm: false } })
vm.runInContext(code, vmContext, { breakOnSigint: true, timeout: 5_000 })
```

`packages/shared/extension-preload/src/index.ts` 注入的 `require` 只认一个模块：

```ts
globalThis.require = (moduleName) => {
  if (moduleName != 'any-listen') throw new Error(`Can't find the module: ${moduleName}`)
  return extensionAPI
}
```

**结论（决定性）**：扩展主进程内 **拿不到 `node:vm`、`fs`、`net`、`child_process`**，且 `codeGeneration.strings=false` 使 `eval` / `new Function` 不可用。
因此「在扩展内自己 `vm.createContext()` 造沙箱」在 AnyListen 里**不可能**。任何声称这样做的实现，要么没跑通，要么已经逃逸出宿主约束。

### 0.2 真正的沙箱能力来自宿主：`createIsolateContext`

`packages/shared/app/modules/worker/extensionService/vm/hostContext/apis/isolateContext.ts`：

- 需要 `grant: ['isolate_context']`；
- 宿主为每个隔离上下文调用 **`vm.createContext(..., { codeGeneration: { strings: false, wasm: false } })`**（即 Node 原生 `vm`，非 vm2）；
- 上下文内只有：`postMessage/onmessage`（消息必须 JSON 可序列化）、`setTimeout/setInterval`、`clearTimeout/clearInterval`；
- `run(code)` / `runFile(path)` 用 `vm.runInContext(..., { timeout: 10_000 })` 执行（**宿主侧**执行，所以不受 `codeGeneration:false` 限制）；
- 路径前缀 `@root` → 扩展目录，`@storage` → 扩展存储目录；
- **`MAX_ISOLATE_CONTEXTS = 5`**（每个扩展最多 5 个隔离上下文）；
- 上下文销毁时清理其计时器。

**结论**：本扩展的「MusicFree 沙箱」= 宿主 `vm` 隔离上下文（禁用动态代码生成）+ 我们注入的白名单 `require` + JSON 消息通道 + 超时。这正是 `vm.createContext` 要求在当前平台上的唯一合法落点。LX 加载器走的是同一条路。

### 0.3 资源提供者 API（`extension-kit/types/app/api.d.ts`）

```ts
registerResourceAction(actions: Partial<ResourceAction>): void

interface ResourceAction {
  musicSearch: (p: { extensionId, source, name, artist?, albumName?, page, limit? })
      => Promise<{ list: MusicInfoOnline[], total, page, limit }>
  musicUrl:   (p: { extensionId, source, musicInfo: MusicInfoOnline, quality?, type? })
      => Promise<{ url: string, quality: string }>
  musicLyric: (p: { extensionId, source, musicInfo }) => Promise<Music.LyricInfo>
  // …tipSearch / hotSearch / musicPic / songlist* / topSongs* 等
}
```

`MusicInfoOnline`：

```ts
{ id, name, singer, interval: string | null, isLocal: false,
  meta: { musicId, albumName, picUrl?, createTime, updateTime, posTime, source,
          qualitys?, [key: string]: 任意可序列化值 } }
```

要点：
- 搜索入参是 `name` / `artist`（**不是** `keyword`），`page` 从 1 开始；
- `meta` 允许任意扩展字段 → 这是**透传 MusicFree 原始 `musicItem`** 的正式位置；
- `interval` 是 `"mm:ss"` 字符串。

### 0.4 播放取 URL 的调用链（`packages/shared/app/modules/resources/tools.ts`）

```
getMusicUrl(musicInfo) → findMusic() → 先直接 handler(musicInfo)（即扩展 musicUrl）
                         ↘ 失败则按 name/singer/album/interval 反查 musicSearch，再试
handleGetMusicUrl → getExtSource('musicUrl', exclude, musicInfo.meta.source) → 按 meta.source 找扩展资源
```

**结论**：
1. `meta.source` 必须等于清单里 `contributes.resource[].id`，否则播放时找不到本扩展；
2. `musicInfo` 会**原样**传回 `musicUrl`，所以把插件原始对象放进 `meta` 是最稳的还原方式；
3. 插件挂掉时宿主会自动 fallback 到「按名字重新搜索」，属于免费的降级路径。

### 0.5 代理播放（解决 CORS）：`musicUtils.createProxyUrl`

```ts
createProxyUrl(url: string, options?: RequestOptions, cacheEnabled?: boolean): Promise<string>
```

LX 加载器用法（`src/main/onlineResource/index.ts`）：拿到直链后
`musicUtils.createProxyUrl(url, {}, cacheEnabled)` 再返回给宿主。
`RequestOptions` 支持 `headers` → 可以把插件返回的 `headers` / `userAgent` 交给代理，CDN 校验 Referer/UA 时不会失败。

**结论**：播放 URL **可以且应该**经宿主代理，不存在「扩展无法注册 HTTP 路由」的限制。
注意：`allowedUrl()` 只接受 `http(s)://` 或宿主虚拟协议，`data:` / `blob:` 会被宿主拒绝。

### 0.6 宿主 HTTP 请求（`packages/shared/nodejs/request.ts`）

- 基于 undici；`maxRedirect: 0` 时**不装 redirect interceptor**，直接把 3xx 响应返回（带 `statusCode`、`headers.location`）；
- 默认 `maxRedirect: 5`；
- **非 2xx 不抛错**（只返回 `statusCode`）→ 需要我们自己按 axios 语义抛错；
- `history: string[]` 是重定向链路（无重定向时是 `[url]`）；
- `timeout` 同时作用于 headersTimeout / bodyTimeout；
- 网络层错误才抛异常。

**结论**：SSRF 的「重定向后重新校验」可以真正实现 —— 用 `maxRedirect: 0` 手动跟随，每一跳先校验再请求。

### 0.7 MusicFree 插件协议（官方协议页 + `musicfree-skills/plugin-protocol.md`）

```js
module.exports = {
  platform: '插件名（唯一标识）', author?, version?, srcUrl?,
  supportedSearchType?: ['music','album','artist','playlist','lyric'],
  userVariables?: [{ key, name?, hint? }],
  async search(query, page, type) -> { isEnd?: boolean, data: MusicItem[] }   // page 从 1 开始
  async getMediaSource(musicItem, quality) -> { url, headers?, userAgent?, maxAge?, quality? } | null
  async getMusicInfo(musicItem) -> Partial<MusicItem> | null
  async getLyric(musicItem) -> { rawLrc?, translation?, romanization?, lines? } | null
  // album/artist/playlist/toplist/import 等方法可选
}
```

- `quality`：`'low' | 'standard' | 'high' | 'super'`；不支持时返回 `null` 或 `throw`，客户端自行换档重试。
- `MusicItem`：`id`、`title`、`artist` 必填；`album`、`artwork`、`duration`（**秒**）、`url`、`qualities`、`alias` 可选。
- 全局注入 `env`：`env.getUserVariables()`、`env.capabilities?.structuredLyric`。
- 协议明确 `getLyric` 等调用「两端最多等 10 秒」。
- 协议**未**列出更多内置模块；官方沙箱只给 `axios`（`cheerio` 为社区常用，一并提供）。

---

## 1. 由事实推导出的设计

| 决策 | 依据 |
| --- | --- |
| 每个 MusicFree 插件 = 一个宿主隔离上下文 | `module.exports` 需要独立作用域；上下文内无 `require('vm')` 可用 |
| **单一聚合音源** `id: 'musicfree'`，搜索结果带 `meta.pluginId` | 清单里 `contributes.resource` 是**静态**的，无法为用户动态导入的插件逐个注册源；聚合源是唯一可行解 |
| 原始 `musicItem` 透传到 `meta.pluginItem` | `musicUrl` 拿到的就是这份 `musicInfo`（§0.4），无需二次搜索 |
| 播放 URL 走 `createProxyUrl`，并带上插件给的 headers | §0.5，规避 CORS 且保留 Referer/UA |
| SSRF 在**主进程侧**强制校验 | 隔离上下文里的插件能直接 `postMessage` 伪造 RPC 调用，只信隔离侧的检查等于没检查 |
| `maxRedirect: 0` + 手动跟随 + 每跳校验 | §0.6，否则「重定向后重新校验」无法落地 |
| 最多同时加载 5 个插件 | 宿主硬限制 `MAX_ISOLATE_CONTEXTS = 5` |
| 模块白名单：`axios` / `cheerio` / `crypto-js` | 协议要求 axios，cheerio 为常见依赖；其余一律拒绝 |

### 已知限制（必须写在交付说明里）

1. **同步死循环无法被中断**：`vm` 的 `timeout` 只作用于 `runInContext`（编译/顶层执行）。插件方法内部的 `while(true)` 会卡住扩展 worker 线程，主进程侧的超时 Promise 虽然会超时，但线程已被占住。→ 上报错误 + 下次调用前销毁重建上下文，但**无法抢占**。
2. **DNS 级 SSRF 未覆盖**：隔离上下文与主进程都没有 `dns` 模块，无法把域名解析成 IP 再判断。仅拦截字面量 IP / localhost / 保留域，并逐跳校验重定向。恶意域名解析到内网（DNS rebinding）不在防护范围内。
3. **最多 5 个插件同时启用**（宿主限制），超出部分不加载并在日志/消息中说明。
4. 消息通道是 JSON：`Date`、`Uint8Array` 等会降级为字符串/数组（MusicFree 返回值本身要求 JSON 可序列化）。

---

# v1.1 追加：订阅、检测与真实插件兼容（2026-12-12）

## 2.1 官方沙箱的模块白名单（实测修正）

v1.0 只放了 `axios` / `cheerio` / `crypto-js`，真实插件直接崩：

```
加载插件「弥音QQ(128k)」失败：Cannot find module 'he'
（插件地址 https://raw.gitcode.com/Crystim/mfp/raw/main/弥音QQ.js，require: axios / crypto-js / he）
```

MusicFree 官方沙箱注入的依赖名（与 LX-M 的兼容文档一致）：
`axios`、`cheerio`、`crypto-js`、`dayjs`、`big-integer`、`qs`、`he`、`webdav`。
现在按这套对齐；`he/qs/dayjs/big-integer` 打包进 `isolate-preload.js`（+276 KiB），
`webdav` 因依赖 node-fetch/原生 http 无法在 vm 内安全运行，保留同名模块但调用时抛出明确错误。

验证方式：`tests/fixtures/deps-plugin.js` 在真实 vm 里逐个 `require` 并校验行为，
另对两个真实插件做过「仅加载、不发请求」的 `info` 检查：
`弥音QQ` → platform/version/search/media/lyric 全部识别；`moro.cn.mt/plugins/kw.js` 同样。

## 2.2 不能用 `module.exports` 字面量判断插件合法性

`kw.js`（moro.cn.mt）用 javascript-obfuscator 处理过：unicode 标识符 + 字符串数组编码，
导出写成 `module[解码后的字符串] = {...}`，全文**没有** `module.exports` 字样。
旧的导入前校验因此把它判成「不是 MusicFree 插件」。

改为只排除明显非脚本的内容（JSON / HTML），合法性交给隔离侧 `info`
（是否有 `search` / `getMediaSource`）判断。同时补了 `exports.default` 兜底。

## 2.3 设置页没有树形控件 → 三条平铺列表

读了 `packages/view-main/src/views/Setting/ExtensionSetting/*` 与
`components/ConfigCheckboxItem.svelte`，确认设置项只有
`input / boolean / selection / configCheckbox / configCheckboxMultiple`，
且 `configCheckboxMultiple` 是**平铺复选框列表**（逐项渲染 name + description +
可选「移除」按钮）；`removeable` 的语义是**从 `enumConfigFiled` 指定的配置数组里删掉该条**。

因此「音源放在订阅内部显示」只能做成三条列表：

| 列表 | 配置数组 | 开关字段 | 展示 |
| --- | --- | --- | --- |
| 音源订阅 | `subscriptions` | `enabledSubscriptions` | 名称 + `N 个音源 · 更新于 …`，可移除、可更新 |
| 订阅内的音源 | `subscribedSources` | `enabledSubscriptionSources` | `订阅名 › 音源名`，按订阅顺序相邻排列 |
| 单独导入的音源 | `standalonePlugins` | `enabledPlugins` | 手动导入的 .js，与订阅无关 |

检测结果写回每条音源的 `fileDesc`（`v1.2.0 · @author · 搜索 320ms/12 条 · 取链 1.1s`），
列表会随配置更新自动刷新，这是设置页里唯一能承载结果的展示位。

## 2.4 订阅格式（以官方示例为准）

官方文档与示例 `https://gitee.com/maotoumao/MusicFreePlugins/raw/master/plugins.json`：

```json
{"desc":"...","plugins":[{"name":"Audiomack","url":"https://.../index.js","version":"0.0.2"}]}
```

解析器还兼容：根数组、纯地址数组、`{srcUrl, sourceName}` 单插件对象、
`plugins/sources/data/list/items` 容器、`url/srcUrl/download_url/link/path` 字段、
相对地址（按订阅地址解析并归一化 `.`/`..`）。

## 2.5 订阅/检测与「5 个上下文」的冲突处理

- 订阅可带几十个音源，但宿主硬限制同时 5 个隔离上下文 → 生效上限仍是 5，
  超出部分在日志与状态命令里明确说明，不静默丢弃。
- 订阅下载期间「脚本先落盘、配置后写入」，必须 `withSyncSuspended` 挂起自动同步，
  否则 `reconcileFiles` 会把刚下载、尚未进配置数组的脚本当孤儿删掉。
- 一键检测先 `disposeAll` 释放上下文，再以并发 2 逐个加载/检测/销毁，
  结束后统一 `syncRuntimes` 恢复已启用音源。

---

# v1.2 追加：灰化上限、VM 轮换、可配置超时（2026-12-12）

## 3.1 「勾满 5 个变灰」只能靠清单里的 `max`

`ConfigCheckboxItem.svelte`：

```js
let disabled = $derived(item.type == 'configCheckboxMultiple' && item.max != null && item.value != null && item.value.length >= item.max)
<Checkbox disabled={!checked && disabled} />
```

`max` 来自 manifest，**构建期静态**，宿主不会按配置动态改（`updateExtensionSettings` 只更新 value/enum）。
所以「轮换开启后不要灰化」做不到；而且 `max` 只统计**本列表**的 value，不等于全局生效数。
现状：两个音源列表各设 `max: 5`（满足"勾满 5 个其它变灰"），轮换模式通过「勾订阅」或跨列表组合突破 5。

## 3.2 VM 轮换（默认关闭）

宿主 `MAX_ISOLATE_CONTEXTS = 5` 是硬限制，只能靠**复用**上下文实现「>5 个音源」。

- `resolveEnabled()` 返回 `all`（全部勾选）/ `effective`（轮换=all，否则前 5）/ `rotationEnabled`
- `manager.ensureRuntime(id)`：已加载直接用；否则先回收一个 **useCount=0 且最久未用** 的上下文再加载
- `manager.mapEnabledRuntimes(worker)`：按 5 个一批，批内并行、批间轮换；播放/歌词期间 `beginUse()/endUse()` 标记 busy，不参与回收
- 搜索耗时随音源数线性增长（每批都要重新加载），日志里保留 `search ... from N source(s) ... in Xms`

## 3.3 上游调用超时可配置

`methodTimeout`（input，默认 `10000`，范围 1000–120000）→ `PluginRuntime.readMethodTimeout()`，
作用于 `invoke()`（search / getMediaSource / getLyric）。一键检测也改用它（不再固定 8s）。

## 3.4 版本 1.2.0

`build/musicfree-source-loader_v1.2.0.alix`，304,988 B，sha256 3c3e8be6…b96。

---

# v1.2.1：改用「拒绝 + 提示」替代灰化（2026-12-12）

## 4.1 为什么灰化行不通

`ConfigCheckboxItem.svelte` 的 `disabled` 完全由清单里的静态 `max` 推导：

```js
disabled = item.type == 'configCheckboxMultiple' && item.max != null && item.value.length >= item.max
```

`max` 是构建期写死的，宿主 `updateExtensionSettings` 只改 value/enum、不重读 manifest，
所以「轮换开启时不灰化」在现有 API 下做不到。而且 `max` 只看单个列表的 value，不等于全局生效数。

## 4.2 现在的方案

- 清单里两个列表的 `max` 全部移除（不再灰化）；
- `configuration.onConfigChanged` 是唯一可用的钩子，且宿主是**先写配置再广播**，
  所以只能事后纠偏：`src/shared/limit.ts:planEnabledLimit()` 算出回滚方案，
  `src/main/limit.ts:enforceEnabledLimit()` 写回配置 + 弹 warning。
- 回滚不是「截断到前 5」，而是**保留上次已被接受的那批**，只剔除本次新增且超限的，
  这样勾第 6 个被拒的是第 6 个，不会把老的一脚踢掉（`accepted` 维护上次合法集合）。
- 订阅级勾选会展开其下全部音源：只有「该订阅的音源全部被保留」时才继续勾订阅，
  否则取消订阅勾选、把保留的子音源降级为逐条勾选，避免回滚后订阅又把超限音源带回来。
- 启动时若历史配置已超限，**静默收敛**（不弹窗），避免每次启动打扰。
- 回滚自身会触发配置事件，用 `applying` 屏蔽重入。

## 4.3 测试

`tests/cases-limit.mjs` 7 项：未超限不干预、勾第 6 个只拒新增、中间取消后新增、
首选项就选 6 个、整包大订阅降级、小订阅整包保留、accepted 含已删除 id。
合计 44/44 通过。产物 1.2.1：306,139 B，sha256 275e2579…c4dc。
