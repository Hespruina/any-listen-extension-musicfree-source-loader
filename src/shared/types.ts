/** MusicFree 插件协议的最小类型描述（以官方协议页与 musicfree-skills 为准） */

export interface MFQualitys {
  low?: { url?: string; size?: number | string }
  standard?: { url?: string; size?: number | string }
  high?: { url?: string; size?: number | string }
  super?: { url?: string; size?: number | string }
  [key: string]: { url?: string; size?: number | string } | undefined
}

export interface MFMusicItem {
  id: string
  title: string
  artist?: string
  album?: string
  artwork?: string
  /** 秒 */
  duration?: number
  url?: string
  qualities?: MFQualitys
  alias?: string
  [key: string]: unknown
}

export interface MFSearchResult {
  isEnd?: boolean
  data: MFMusicItem[]
}

export interface MFMediaSource {
  url: string
  headers?: Record<string, string>
  userAgent?: string
  maxAge?: number
  quality?: string
}

export interface MFLyricSource {
  rawLrc?: string
  translation?: string
  romanization?: string
  lrc?: string
  lines?: unknown[]
}

/** 隔离上下文在 `info` 调用里回传的插件自述信息 */
export interface PluginIntrospection {
  platform: string
  version: string
  author: string
  srcUrl: string
  supportedSearchType: string[]
  hasSearch: boolean
  hasGetMediaSource: boolean
  hasGetLyric: boolean
  hasGetMusicInfo: boolean
}

/** 单次健康检测结果（一键检测写入，展示在设置列表的描述行里） */
export interface SourceHealth {
  at: number
  searchOk: boolean
  searchMs: number
  searchCount: number
  searchError?: string
  mediaOk: boolean
  mediaMs: number
  mediaError?: string
}

/** 持久化在配置里的插件条目（单独导入与订阅内音源共用同一结构） */
export interface ImportedPlugin {
  id: string
  /** 展示名（优先取 platform） */
  name: string
  /** 设置列表里的显示名：订阅内音源为「订阅 › 音源」 */
  displayName?: string
  platform: string
  version: string
  author: string
  fileDesc: string
  fileName: string
  srcUrl?: string
  importedAt: number
  updatedAt?: number
  /** 来自订阅时记录归属，单独导入的为空 */
  subscriptionId?: string
  subscriptionName?: string
  health?: SourceHealth
}

/** 订阅 JSON 里的一条例（MusicFree 官方格式：{name,url,version?}） */
export interface SubscriptionEntryRef {
  name: string
  url: string
  version?: string
}

/** 订阅 JSON 的解析结果（宽松兼容多种真实格式） */
export interface ParsedSubscription {
  desc: string
  entries: SubscriptionEntryRef[]
  /** 命中但无法解析的条目数量 */
  skipped: number
}

/** 已导入的订阅 */
export interface Subscription {
  id: string
  name: string
  url: string
  desc?: string
  /** 上次成功更新的时间戳（0 表示从未成功） */
  lastUpdate: number
  lastError?: string
  /** 本地 JSON 导入（无更新地址） */
  local?: boolean
  sourceCount: number
  /** 设置列表的描述行：N 个音源 · 更新于 … */
  fileDesc: string
}

/** 主进程 → 隔离上下文：初始化参数 */
export interface IsolateInitParams {
  pluginId: string
  allowPrivateNetwork: boolean
  requestTimeout: number
  maxResponseBytes: number
}

/** 隔离上下文 → 主进程：HTTP 请求（已由隔离侧做一次快速校验，主进程会再校验一次） */
export interface HostRequestParams {
  url: string
  method: string
  headers: Record<string, string>
  timeout: number
  json?: unknown
  text?: string
  form?: Record<string, string | number | null | undefined | boolean>
}

export interface HostResponse {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  body: unknown
  finalUrl: string
  history: string[]
}
