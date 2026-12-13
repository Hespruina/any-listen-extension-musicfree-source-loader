### Fix

- 修复 bilibili 等音源搜索失败：axios 兼容层补齐 `default` 导出；主进程改用 `needRaw` 获取原始字节并按 content-encoding 自行解压（gzip / deflate），同时剔除插件传入的 `accept-encoding` 作为兜底
- 调整构建流程：隔离上下文预加载脚本单独构建后随 resources 打包，避免并行构建产物被清空

### Feature

- 首次发布：在 AnyListen 内加载 MusicFree 插件，桥接搜索 / 播放 / 歌词
- 支持 JSON 订阅源，订阅内音源独立分组显示，支持更新全部 / 更新单个 / 定期更新
- 一键检测：逐音源验证能否搜索、能否取链，并记录两项耗时
- VM 轮换：可同时启用超过 5 个音源，空闲隔离上下文自动回收
- 音源调用超时可配置（1000–120000ms）
- 沙箱模块白名单对齐 MusicFree 官方；所有插件请求经 SSRF 校验（含逐跳重定向）
