/**
 * 单个 MusicFree 插件的运行时：宿主隔离上下文 + RPC 桥。
 *
 * 隔离上下文由宿主用 Node 原生 `vm.createContext({ codeGeneration: { strings: false } })` 创建
 * （NOTES.md §0.2），我们的 `resources/isolate-preload.js` 在其中安装白名单 `require` 与
 * MusicFree `module.exports` 宿主环境。
 */

import {
  CONFIG_KEYS,
  INIT_TIMEOUT,
  ISOLATE_PRELOAD_PATH,
  METHOD_TIMEOUT_DEFAULT,
  METHOD_TIMEOUT_MAX,
  METHOD_TIMEOUT_MIN,
  pluginScriptPath,
} from '../shared/constants'
import { RpcPeer, RpcTimeoutError, type RpcMessage } from '../shared/rpc'
import type { HostRequestParams, ImportedPlugin, IsolateInitParams, MFMediaSource, MFLyricSource, MFSearchResult, PluginIntrospection } from '../shared/types'
import { assertSafeUrl } from '../shared/ssrf'
import { safeRequest } from './safeRequest'
import { configuration, createIsolateContext, log, storage, t } from './host'
import { updateSources } from './store'

export type RuntimeState = 'idle' | 'loading' | 'ready' | 'error'

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

export class PluginRuntime {
  state: RuntimeState = 'idle'
  lastError: string | null = null
  introspection: PluginIntrospection | null = null
  /** 正在被调用的次数（轮换回收时不能动 busy 的上下文） */
  useCount = 0
  /** 最近一次使用时间，LRU 回收依据 */
  lastUsedAt = 0

  private isolate: AnyListen_API.IsolateContext | null = null
  private peer: RpcPeer | null = null
  private loading: Promise<void> | null = null
  private allowPrivateNetwork = false

  constructor(readonly entry: ImportedPlugin) {}

  get id(): string {
    return this.entry.id
  }

  get displayName(): string {
    return this.entry.name || this.entry.platform || this.entry.fileName || this.entry.id
  }

  private async readSettings(): Promise<{ allowPrivateNetwork: boolean }> {
    const [allowPrivateNetwork] = await configuration.getConfigs<[boolean]>([CONFIG_KEYS.allowPrivateNetwork])
    return { allowPrivateNetwork: allowPrivateNetwork === true }
  }

  /** 单次方法调用超时：设置项可覆盖（1s ~ 120s），非法值回落到 10s 默认值 */
  private async readMethodTimeout(): Promise<number> {
    const [value] = await configuration.getConfigs<[number | string]>([CONFIG_KEYS.methodTimeout])
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed <= 0) return METHOD_TIMEOUT_DEFAULT
    return Math.min(Math.max(Math.trunc(parsed), METHOD_TIMEOUT_MIN), METHOD_TIMEOUT_MAX)
  }

  beginUse(): void {
    this.useCount++
    this.lastUsedAt = Date.now()
  }

  endUse(): void {
    this.useCount = Math.max(0, this.useCount - 1)
    this.lastUsedAt = Date.now()
  }

  touch(): void {
    this.lastUsedAt = Date.now()
  }

  ensureReady(): Promise<void> {
    if (this.state === 'ready' && this.isolate && this.peer) return Promise.resolve()
    if (this.loading) return this.loading
    this.loading = this.load().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  private async load(): Promise<void> {
    this.state = 'loading'
    this.lastError = null
    const settings = await this.readSettings()
    this.allowPrivateNetwork = settings.allowPrivateNetwork

    let send: (message: RpcMessage) => void = () => {}
    const peer = new RpcPeer((message) => send(message))
    let isolate: AnyListen_API.IsolateContext | null = null

    try {
      isolate = await createIsolateContext((message) => peer.handle(message))
      send = (message) => {
        void isolate?.sendMessage(message).catch((error: unknown) => {
          log.error(`[musicfree:${this.displayName}] send message failed: ${(error as Error).message}`)
        })
      }
      peer.on('request', (params) => this.handleHostRequest(params))
      peer.on('log', (params) => {
        const { level, message } = (params ?? {}) as { level?: string; message?: string }
        const text = `[plugin ${this.displayName}] ${String(message ?? '')}`
        if (level === 'error') log.error(text)
        else if (level === 'warn') log.warn(text)
        else log.info(text)
        return null
      })

      await isolate.runFile(ISOLATE_PRELOAD_PATH)

      const initParams: IsolateInitParams = {
        pluginId: this.entry.id,
        allowPrivateNetwork: this.allowPrivateNetwork,
        requestTimeout: 5_000,
        maxResponseBytes: 8 * 1024 * 1024,
      }
      await peer.call('init', initParams, INIT_TIMEOUT)

      // 宿主读取插件源码并在 vm 中执行（vm 自身 10s 限制）
      await isolate.runFile(pluginScriptPath(this.entry.id))

      this.introspection = await peer.call<PluginIntrospection>('info', undefined, 5_000)
      if (!this.introspection.hasSearch) {
        throw new Error(t('error.pluginNoSearch', { name: this.displayName }))
      }

      this.isolate = isolate
      this.peer = peer
      this.state = 'ready'
      log.info(
        `[musicfree:${this.displayName}] loaded: platform=${this.introspection.platform} version=${this.introspection.version} ` +
          `search=${this.introspection.hasSearch} mediaSource=${this.introspection.hasGetMediaSource} lyric=${this.introspection.hasGetLyric}`
      )
      void this.syncEntryInfo(this.introspection)
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.state = 'error'
      peer.close('load failed')
      if (isolate) await isolate.destroy().catch(() => {})
      this.isolate = null
      this.peer = null
      throw error
    }
  }

  /** 用插件自述信息修正清单里的展示字段（仅在变化时写配置，避免触发配置事件风暴） */
  private async syncEntryInfo(info: PluginIntrospection): Promise<void> {
    await updateSources((entry) => {
      if (entry.id !== this.entry.id) return null
      const next: ImportedPlugin = {
        ...entry,
        platform: info.platform || entry.platform,
        version: info.version || entry.version,
        author: info.author || entry.author,
        name: info.platform || entry.name,
        srcUrl: info.srcUrl || entry.srcUrl,
      }
      if (JSON.stringify(next) === JSON.stringify(entry)) return null
      return next
    }).catch(() => {})
  }

  /** 隔离侧发起的 HTTP 请求：主进程侧统一强制 SSRF 策略 */
  private async handleHostRequest(raw: unknown): Promise<unknown> {
    const params = (raw ?? {}) as HostRequestParams
    if (!params || typeof params.url !== 'string') throw new Error('Invalid request params')
    const url = assertSafeUrl(params.url, { allowPrivateNetwork: this.allowPrivateNetwork })
    const timeout = Math.min(Math.max(Number(params.timeout) || 5_000, 500), 10_000)
    const response = await safeRequest({
      ...params,
      url,
      timeout,
      allowPrivateNetwork: this.allowPrivateNetwork,
    })
    return {
      statusCode: response.statusCode,
      headers: response.headers,
      body: response.body,
      finalUrl: response.finalUrl,
    }
  }

  private async invoke<T>(method: string, args: unknown[], timeout?: number): Promise<T> {
    const limit = timeout ?? (await this.readMethodTimeout())
    await this.ensureReady()
    const peer = this.peer
    if (!peer) throw new Error(t('error.pluginNotReady', { name: this.displayName }))
    try {
      return await peer.call<T>('invoke', { method, args }, limit)
    } catch (error) {
      if (error instanceof RpcTimeoutError) {
        this.lastError = error.message
        // 超时说明插件不可信/卡死，销毁上下文，下次调用重新加载
        await this.dispose('timeout').catch(() => {})
        this.state = 'error'
        throw new Error(t('error.pluginTimeout', { name: this.displayName, timeout: limit }))
      }
      throw error
    }
  }

  async search(query: string, page: number, timeout?: number): Promise<{ items: unknown[]; isEnd: boolean }> {
    const result = await this.invoke<MFSearchResult | unknown[]>('search', [query, page, 'music'], timeout)
    if (Array.isArray(result)) return { items: result, isEnd: true }
    const items = Array.isArray(result?.data) ? result.data : []
    return { items, isEnd: result?.isEnd !== false }
  }

  async getMediaSource(item: Record<string, unknown>, quality: string): Promise<MFMediaSource | null> {
    const result = await this.invoke<MFMediaSource | null>('getMediaSource', [item, quality])
    if (!result || typeof result !== 'object') return null
    if (typeof result.url !== 'string' || !result.url) return null
    return result
  }

  async getLyric(item: Record<string, unknown>): Promise<MFLyricSource | null> {
    const result = await this.invoke<MFLyricSource | null>('getLyric', [item])
    if (!result || typeof result !== 'object') return null
    const raw = str(result.rawLrc) || str(result.lrc)
    if (!raw) return null
    return { ...result, rawLrc: raw }
  }

  async dispose(reason = 'dispose'): Promise<void> {
    const isolate = this.isolate
    const peer = this.peer
    this.isolate = null
    this.peer = null
    peer?.close(`plugin disposed: ${reason}`)
    if (isolate) await isolate.destroy().catch(() => {})
    if (this.state !== 'error') this.state = 'idle'
    log.debug(`[musicfree:${this.displayName}] disposed (${reason})`)
  }
}

export const readPluginSource = (id: string): Promise<string> => storage.readFile(`plugins/${id}.js`, 'utf-8')
