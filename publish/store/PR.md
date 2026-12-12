# 扩展上架 PR：musicfree-source-loader

提交到 [any-listen/any-listen-extension-store](https://github.com/any-listen/any-listen-extension-store) 的物料与说明。

## 改动内容

在 `extensions/musicfree-source-loader/` 下新增两个文件：

| 文件 | 来源 |
| --- | --- |
| `meta.json` | 本目录 `meta.json`（自行托管模式，指向 releases 的 `version.json`） |
| `icon.png` | 本目录 `icon.png`（256×256，需与包内 `resources/icon.png` 一致） |

## PR 标题

```
Add extension: MusicFree Source Loader
```

## PR 描述

```markdown
## MusicFree Source Loader

让 AnyListen 直接加载并调用 **MusicFree 插件**（`.js`），把 MusicFree 生态的音源接入 AnyListen 的搜索、播放与歌词；架构与 `lx-api-source-loader` 对齐，仅协议层由 LX 换成 MusicFree。

- 扩展 ID：`musicfree-source-loader`
- 仓库：https://github.com/Hespruina/any-listen-extension-musicfree-source-loader
- 许可证：Apache-2.0
- 发布方式：自行托管（`version_info_url` 指向 releases 的 `version.json`）

### 功能

- **搜索 / 播放 / 歌词**：桥接 MusicFree 的 `search`、`getMediaSource`、`getLyric`，播放直链经 AnyListen 自身代理
- **单独导入音源**：本地或在线导入单个 `.js`，独立列表管理，导入后自动启用（容量内）
- **JSON 订阅源**：支持官方 `{"desc","plugins":[{"name","url","version"}]}`，兼容根数组、纯地址数组、`{srcUrl,sourceName}` 单插件与相对地址
- **订阅管理**：更新全部 / 更新单个 / 移除订阅（连带清理音源），支持 6h / 12h / 24h / 7 天定期更新
- **一键检测**：逐音源验证能否搜索、能否取链，并记录两项耗时
- **VM 轮换**：宿主每个扩展最多 5 个隔离上下文，开启后超过 5 个的音源按需加载、空闲上下文回收
- **可配置超时**：单次插件调用 1000–120000ms，默认 10000

### 安全边界

- 仅使用 Node 原生 `vm`（不使用 `vm2`），插件运行在宿主 `createIsolateContext` 中
- 模块白名单与 MusicFree 官方对齐：`axios`、`cheerio`、`crypto-js`、`dayjs`、`big-integer`、`qs`、`he`、`webdav`
- 所有插件 HTTP 请求（含逐跳重定向）默认拒绝环回、内网、链路本地与云元数据地址
- 每次插件方法调用强制超时

### 已做的校验

- 用本仓库 `scripts/index.ts` 在本地完整跑通过一次同步：成功生成 `datas/registry/musicfree-source-loader.json` 与 `list.json` 条目，`sha256` 与包一致，`zh-cn` / `en-us` 各合并 30 条文案
- 包内 `sig` 签名可被 `verifyExtension()` 正常验签
