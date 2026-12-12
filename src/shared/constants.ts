/** 全局常量（与宿主限制对齐，见 NOTES.md） */

/** 清单里声明的资源 id，必须与 meta.source 一致（宿主按它找扩展，见 NOTES.md §0.4） */
export const SOURCE_ID = 'musicfree'
export const SOURCE_NAME_KEY = 'resource.musicfree'

/**
 * 宿主 MAX_ISOLATE_CONTEXTS = 5（al-runtime/.../isolateContext.ts）：
 * 同时存在的隔离上下文超过 5 个时 createIsolateContext 直接抛错。
 * 因此「同时生效」的音源上限也是 5，订阅里其余音源只能待命。
 */
export const MAX_PLUGINS = 5

/** 单次插件方法调用超时（协议：两端最多等 10 秒） */
export const METHOD_TIMEOUT = 10_000
/** 插件初始化（runFile + info）超时；宿主对 runFile 自身另有 10s vm 限制 */
export const INIT_TIMEOUT = 15_000
/** 插件内 axios 请求默认超时（MusicFree 侧约 2s，这里放宽以适配冷启动/CDN，硬上限 10s） */
export const REQUEST_TIMEOUT_DEFAULT = 5_000
export const REQUEST_TIMEOUT_MAX = 10_000
/** 单次响应体上限，避免把内存打满 */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
/** 搜索默认条数（宿主未给 limit 时） */
export const DEFAULT_SEARCH_LIMIT = 30

/** 音源总量上限（单独导入 + 订阅内），避免一次订阅把磁盘写满 */
export const MAX_SOURCES = 80
/** 单个订阅一次最多导入的音源数 */
export const MAX_SUBSCRIPTION_SOURCES = 60
/** 订阅 JSON / 插件脚本的下载超时 */
export const SUBSCRIPTION_TIMEOUT = 20_000
export const PLUGIN_DOWNLOAD_TIMEOUT = 20_000
/** 订阅更新时的并发下载数（纯 HTTP，不占隔离上下文） */
export const SUBSCRIPTION_DOWNLOAD_CONCURRENCY = 4

/** 单次插件方法调用的默认超时（可被设置项 methodTimeout 覆盖） */
export const METHOD_TIMEOUT_DEFAULT = 10_000
/** 设置项允许的上下限 */
export const METHOD_TIMEOUT_MIN = 1_000
export const METHOD_TIMEOUT_MAX = 120_000

/** 一键检测：搜索与取链的独立超时 */
export const HEALTH_SEARCH_TIMEOUT = 8_000
export const HEALTH_MEDIA_TIMEOUT = 10_000
/** 检测用的默认关键词（可在设置里改） */
export const HEALTH_PROBE_DEFAULT = '周杰伦'
/** 检测取链使用的 MusicFree 音质档位 */
export const HEALTH_QUALITY = 'standard'

/** 定期更新可选间隔（小时），0 = 关闭 */
export const UPDATE_INTERVAL_OPTIONS = [0, 6, 12, 24, 168] as const
export type UpdateIntervalHours = (typeof UPDATE_INTERVAL_OPTIONS)[number]

export const PLUGIN_DIR = 'plugins'
export const ISOLATE_PRELOAD_PATH = '@root/resources/isolate-preload.js'
export const pluginScriptPath = (id: string) => `@storage/${PLUGIN_DIR}/${id}.js`

export const CONFIG_KEYS = {
  /** 单独导入的音源（v1.1 起为权威列表） */
  standalone: 'standalonePlugins',
  /** 订阅内音源（权威列表） */
  subscribed: 'subscribedSources',
  /** 订阅列表 */
  subscriptions: 'subscriptions',
  /** v1.0 的合并列表，仅用于迁移 */
  legacyImported: 'importedPlugins',
  /** 单独导入音源的启用列表 */
  enabled: 'enabledPlugins',
  /** 订阅内音源的逐条启用列表 */
  enabledSubscribed: 'enabledSubscriptionSources',
  /** 订阅级启用（勾选后该订阅下全部音源生效） */
  enabledSubscriptions: 'enabledSubscriptions',
  /** 定期更新间隔（小时） */
  updateInterval: 'updateIntervalHours',
  /** 一键检测的搜索关键词 */
  probeQuery: 'probeQuery',
  /** 上次自动更新的时间戳 */
  lastAutoUpdate: 'lastAutoUpdate',
  /** VM 轮换：开启后可启用超过 5 个音源，隔离上下文轮流复用 */
  rotation: 'rotationEnabled',
  /** 单次插件方法调用超时（毫秒） */
  methodTimeout: 'methodTimeout',
  cache: 'enabledCache',
  allowPrivateNetwork: 'allowPrivateNetwork',
} as const
