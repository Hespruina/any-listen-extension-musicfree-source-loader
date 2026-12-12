# MusicFree Source Loader

让 [AnyListen](https://github.com/any-listen/any-listen) 直接加载并调用 **MusicFree 插件**（`.js`）的扩展。安装后可在音源列表中导入插件或 JSON 订阅，并在 AnyListen 内完成搜索、播放与歌词获取。

架构与官方 [lx-api-source-loader](https://github.com/any-listen/any-listen-extension-lx-api-source-loader) 对齐，仅将协议层由 LX 替换为 MusicFree。

## 功能

| 能力 | 说明 |
| --- | --- |
| 搜索 / 播放 / 歌词 | 桥接 MusicFree 的 `search`、`getMediaSource`、`getLyric`；播放直链经 AnyListen 自身代理，避免浏览器 CORS |
| 单独导入音源 | 支持本地或在线导入单个 `.js`，独立列表管理，导入后自动启用（容量范围内） |
| JSON 订阅源 | 支持官方 `{"desc","plugins":[{"name","url","version"}]}` 格式，兼容根数组、纯地址数组、`{srcUrl,sourceName}` 单插件及相对地址 |
| 订阅管理 | 更新全部 / 更新单个 / 移除订阅（连带清理其音源）；订阅行显示音源数与最近更新时间 |
| 定期更新 | 可选关闭 / 6h / 12h / 24h / 7 天；启动时若已过周期立即补跑 |
| 一键检测 | 对每个音源实际执行一次 `search` 并对首条结果取链，记录成功与否及各自耗时，结果写回列表描述行 |
| VM 轮换 | 宿主每个扩展最多 5 个隔离上下文；开启后超过 5 个的音源按需加载、空闲上下文回收，全部已启用音源参与搜索 |
| 可配置超时 | 单次插件调用超时 1000–120000ms，默认 10000（与 MusicFree 一致） |

## 安装

1. 从 [Releases](https://github.com/Hespruina/any-listen-extension-musicfree-source-loader/releases) 下载 `.alix`；
2. AnyListen → 扩展管理 → 本地安装 → 选择该文件；
3. 进入扩展设置：导入 `.js` 插件或添加 JSON 订阅；
4. 勾选要启用的音源（未开启 VM 轮换时最多同时 5 个，勾第 6 个会被撤销并提示）。

## 安全边界

插件视为不可信代码，运行在宿主 `createIsolateContext` 提供的隔离上下文中：

- **仅使用 Node 原生 `vm`**，不使用 `vm2`（存在已知逃逸漏洞）；
- **模块白名单**与 MusicFree 官方对齐：`axios`、`cheerio`、`crypto-js`、`dayjs`、`big-integer`、`qs`、`he`、`webdav`；其余 `require` 一律拒绝；
- **SSRF 防护**：插件发起的所有 HTTP 请求（含逐跳重定向）默认拒绝环回地址、内网段、链路本地与云元数据地址；需访问局域网时可在设置中显式开启；
- **超时强制**：每次插件方法调用均有上限，超时销毁并重建该音源的上下文。

## 开发

```bash
npm install
npm run typecheck       # tsc --noEmit
npm run build           # 产出 dist/ 与 build/*.alix
```

构建需要 `.env` 中的签名密钥（`PRI_KEY` / `PUB_KEY`，PKCS#8 + SPKI 的 base64），**该文件不入库**；缺少密钥无法产出可被 AnyListen 接受的安装包。生成方式：

```bash
node -e "const c=require('node:crypto'),fs=require('node:fs');const {privateKey,publicKey}=c.generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'der'},publicKeyEncoding:{type:'spki',format:'der'}});fs.writeFileSync('.env','PRI_KEY='+privateKey.toString('base64')+'\nPUB_KEY='+publicKey.toString('base64')+'\n')"
```

### 目录结构

```
config.ts                 扩展清单（设置项、命令、资源动作）
src/main/                 主进程：store / manager（上下文池）/ resource（搜索播放歌词）/ subscriptions / health / limit
src/isolate-preload/      隔离侧：沙箱、axios 适配、vm 缺失的 Web/Node 全局兼容层
src/shared/               跨侧共享：映射、SSRF 策略、HTTP 策略、订阅解析、上限规划、RPC
i18n/                     中英文文案
```

## 发布

推送到 `main` 会由 `.github/workflows/release.yml` 自动构建、打 `v<version>` 标签并创建 Release（附 `.alix` 与 `publish/version.json`）。首次使用需在仓库 **Settings → Secrets and variables → Actions** 配置 `PRI_KEY` / `PUB_KEY`（与本地 `.env` 相同的 base64 内容）；未配置时工作流只告警不发版。

发版前要同步三处：`package.json` 的 `version`、`publish/version.json` 的 `version` 与 `download_url`（版本段必须一致，工作流会校验）、`publish/changeLog.md` 的更新说明。

上架扩展商店见 [any-listen-extension-store](https://github.com/any-listen/any-listen-extension-store)：Fork 后在 `extensions/musicfree-source-loader/` 提交 `meta.json` 与 `icon.png`，待提交文件与 PR 说明见 `publish/store/`。

## 已知限制

- **同时生效上限 5 个**（宿主 `MAX_ISOLATE_CONTEXTS`）。开启 VM 轮换可超过，但换源需重新加载插件，音源越多搜索越慢；
- **`webdav` 为抛错桩**：其依赖 node-fetch 与原生 http，无法在 vm 内安全运行；使用该模块的插件会明确报错而非静默失败；
- **设置页无树形控件**，因此「订阅内音源」以第二条列表 + `订阅 › 音源` 命名表达层级，而非真正的嵌套；
- **第 6 个勾选无法被真正拦截**：宿主先写配置再广播变更，扩展只能事后回滚并提示（勾选状态会自行弹回）；
- 播放 URL 经 `musicUtils.createProxyUrl` 代理；代理创建失败时回退直链，此时第三方 CDN 可能因 CORS 无法播放。

## License

[Apache License 2.0](LICENSE)
