/**
 * 隔离上下文入口（`resources/isolate-preload.js`）。
 *
 * 由主进程通过 `isolate.runFile('@root/resources/isolate-preload.js')` 加载，
 * 之后：
 *   1) RPC `init` 安装沙箱全局；
 *   2) 宿主用 `runFile('@storage/plugins/<id>.js')` 执行插件源码；
 *   3) 通过 `info` / `invoke` 读取 `module.exports` 并调用插件方法。
 */

// 必须是第一个 import：cheerio 等在模块求值阶段就需要 Buffer/atob
import './prelude'

import { RpcPeer } from '../shared/rpc'
import type { IsolateInitParams, MFLyricSource, MFMediaSource, MFSearchResult, PluginIntrospection } from '../shared/types'
import { getPluginExports, installSandbox } from './sandbox'

/* 先捕获通道再删除全局：插件代码因此无法直接伪造 RPC 消息 */
const hostPostMessage = (globalThis as unknown as { postMessage?: (message: unknown) => void }).postMessage
const hostOnMessage = (globalThis as unknown as { onmessage?: (listener: (message: unknown) => void) => void })
  .onmessage

if (typeof hostPostMessage !== 'function' || typeof hostOnMessage !== 'function') {
  throw new Error('isolate channel is not available')
}

delete (globalThis as unknown as Record<string, unknown>).postMessage
delete (globalThis as unknown as Record<string, unknown>).onmessage

const peer = new RpcPeer((message) => hostPostMessage(message))
hostOnMessage((message) => peer.handle(message))

const callHost = (method: string, params: unknown, timeout: number): Promise<unknown> =>
  peer.call(method, params, timeout)

const MAX_RESULT_BYTES = 4 * 1024 * 1024

const assertSerializable = (value: unknown): unknown => {
  let text: string
  try {
    text = JSON.stringify(value) ?? 'null'
  } catch (error) {
    throw new Error(`Plugin returned non-serializable data: ${(error as Error).message}`)
  }
  if (text.length > MAX_RESULT_BYTES) {
    throw new Error(`Plugin result is too large: ${text.length} bytes (limit ${MAX_RESULT_BYTES})`)
  }
  return JSON.parse(text)
}

const toError = (error: unknown): Error => {
  if (error instanceof Error) return error
  if (typeof error === 'string') return new Error(error)
  try {
    return new Error(JSON.stringify(error))
  } catch {
    return new Error(String(error))
  }
}

const METHOD_ALIASES: Record<string, string[]> = {
  search: ['search'],
  getMediaSource: ['getMediaSource'],
  getLyric: ['getLyric'],
  getMusicInfo: ['getMusicInfo'],
}

const pickMethod = (method: string): ((...args: unknown[]) => unknown) | null => {
  const exported = getPluginExports()
  for (const name of METHOD_ALIASES[method] ?? [method]) {
    const candidate = exported[name]
    if (typeof candidate === 'function') return candidate as (...args: unknown[]) => unknown
  }
  return null
}

peer.on('init', (raw) => {
  const params = raw as IsolateInitParams
  installSandbox({
    allowPrivateNetwork: params?.allowPrivateNetwork === true,
    requestTimeout: Number(params?.requestTimeout) || 5_000,
    callHost,
  })
  return { ok: true }
})

peer.on('info', (): PluginIntrospection => {
  const exported = getPluginExports()
  const str = (value: unknown): string => (typeof value === 'string' ? value : '')
  const supported = Array.isArray(exported.supportedSearchType)
    ? (exported.supportedSearchType as unknown[]).filter((item): item is string => typeof item === 'string')
    : []
  return {
    platform: str(exported.platform),
    version: str(exported.version),
    author: str(exported.author),
    srcUrl: str(exported.srcUrl),
    supportedSearchType: supported,
    hasSearch: typeof exported.search === 'function',
    hasGetMediaSource: typeof exported.getMediaSource === 'function',
    hasGetLyric: typeof exported.getLyric === 'function',
    hasGetMusicInfo: typeof exported.getMusicInfo === 'function',
  }
})

peer.on('invoke', async (raw) => {
  const { method, args } = (raw ?? {}) as { method?: string; args?: unknown[] }
  if (!method) throw new Error('Missing plugin method name')

  const fn = pickMethod(method)
  if (!fn) {
    const error = new Error(`Plugin does not implement "${method}"`) as Error & { code?: string }
    error.code = 'METHOD_NOT_IMPLEMENTED'
    throw error
  }

  const exported = getPluginExports()
  try {
    const result = await fn.apply(exported, args ?? [])
    if (method === 'search') {
      const shaped: MFSearchResult = Array.isArray(result)
        ? { data: result as MFSearchResult['data'], isEnd: true }
        : ((result ?? { data: [] }) as MFSearchResult)
      if (!Array.isArray(shaped.data)) shaped.data = []
      return assertSerializable(shaped)
    }
    if (method === 'getMediaSource') {
      if (result == null) return null
      const source = result as MFMediaSource
      if (typeof source.url !== 'string' || !source.url) return null
      return assertSerializable({
        url: source.url,
        headers: source.headers,
        userAgent: source.userAgent,
        maxAge: source.maxAge,
        quality: source.quality,
      })
    }
    if (method === 'getLyric') {
      if (result == null) return null
      const lyric = result as MFLyricSource
      return assertSerializable({
        rawLrc: lyric.rawLrc ?? lyric.lrc,
        translation: lyric.translation,
        romanization: lyric.romanization,
      })
    }
    return assertSerializable(result)
  } catch (error) {
    throw toError(error)
  }
})

peer.on('ping', () => 'pong')

// 供调试：告知宿主预加载已完成（主进程不依赖此消息）
void peer.call('log', { level: 'debug', message: 'isolate preload ready' }, 5_000).catch(() => {})

export {}
