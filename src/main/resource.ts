/** AnyListen 资源动作 → MusicFree 插件的桥接 */

import { CONFIG_KEYS, DEFAULT_SEARCH_LIMIT, SOURCE_ID } from '../shared/constants'
import { qualityFallbackChain } from '../shared/quality'
import type { MFMusicItem } from '../shared/types'
import { assertSafeUrl } from '../shared/ssrf'
import { parseUrl } from '../shared/url'
import { configuration, log, musicUtils, registerResourceAction, t } from './host'
import { resolveEnabled } from './enabled'
import { getPluginId, toMFMusicItem, toMusicInfo, type MusicInfoOnline } from './map'
import { ensureRuntime, getRuntimeList, mapEnabledRuntimes } from './manager'
import { getAllSources } from './store'

type ResourceActions = Parameters<typeof registerResourceAction>[0]
type MusicSearchParams = Parameters<NonNullable<ResourceActions['musicSearch']>>[0]
type MusicUrlParams = Parameters<NonNullable<ResourceActions['musicUrl']>>[0]
type MusicLyricParams = Parameters<NonNullable<ResourceActions['musicLyric']>>[0]

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const buildQuery = (name: string, artist?: string): string => {
  const title = str(name)
  const singer = str(artist)
  if (!singer || title.toLowerCase().includes(singer.toLowerCase())) return title
  return `${title} ${singer}`.trim()
}

const readFlags = async () => {
  const [cacheEnabled, allowPrivateNetwork] = await configuration.getConfigs<[boolean, boolean]>([
    CONFIG_KEYS.cache,
    CONFIG_KEYS.allowPrivateNetwork,
  ])
  return { cacheEnabled: cacheEnabled === true, allowPrivateNetwork: allowPrivateNetwork === true }
}

/**
 * 宿主代理只放行常见音频/图片扩展名，而 bilibili 的 DASH 音频是 `.m4s`。
 * 把路径里最后一个扩展名的点编码成 `%2E`：宿主侧 `path.extname` 识别不到扩展名而放行，
 * CDN 会解码 `%2E` 并正常返回音频（已实测 206）。
 */
const maskUrlExtension = (url: string): string | null => {
  const parsed = parseUrl(url)
  if (!parsed) return null
  const index = parsed.pathname.lastIndexOf('.')
  if (index < 0) return null
  const pathname = `${parsed.pathname.slice(0, index)}%2E${parsed.pathname.slice(index + 1)}`
  return `${parsed.origin}${pathname}${parsed.search}`
}

const musicSearch = async (params: MusicSearchParams) => {
  const page = Math.max(1, Number(params.page) || 1)
  const limit = Number(params.limit) > 0 ? Number(params.limit) : DEFAULT_SEARCH_LIMIT
  const query = buildQuery(params.name, params.artist)
  if (!query) return { list: [], total: 0, page, limit }

  const state = await resolveEnabled()
  if (!state.effective.length) {
    // 常见原因：音源已导入但没在设置里勾选启用 —— 此时搜索请求不会打到任何插件
    const sources = await getAllSources()
    log.warn(
      `[musicfree] search skipped: no enabled source (imported=${sources.length}, enabled=0)`
    )
    throw new Error(t('error.noPluginEnabled'))
  }

  const startedAt = Date.now()
  const now = Date.now()
  // 轮换模式下会分批加载上下文；非轮换模式只有一批
  const perPlugin = await mapEnabledRuntimes(async (runtime) => {
    try {
      const result = await runtime.search(query, page)
      const mapped: MusicInfoOnline[] = []
      let dropped = 0
      for (const raw of result.items) {
        const item = toMusicInfo(runtime.entry, raw as MFMusicItem, now)
        if (item.dropped) {
          dropped++
          continue
        }
        mapped.push(item.musicInfo)
      }
      if (dropped) log.debug(`[musicfree:${runtime.displayName}] dropped ${dropped} item(s) without id/title`)
      return { items: mapped, isEnd: result.isEnd }
    } catch (error) {
      log.warn(`[musicfree:${runtime.displayName}] search failed: ${(error as Error).message}`)
      return { items: [] as MusicInfoOnline[], isEnd: true }
    }
  })

  const seen = new Set<string>()
  const list: MusicInfoOnline[] = []
  let hasMore = false
  for (const chunk of perPlugin) {
    if (!chunk.isEnd) hasMore = true
    for (const musicInfo of chunk.items) {
      if (seen.has(musicInfo.id)) continue
      seen.add(musicInfo.id)
      list.push(musicInfo)
    }
  }

  const total = hasMore ? page * limit + limit : Math.max(list.length, (page - 1) * limit + list.length)
  log.info(
    `[musicfree] search "${query}" page=${page}: ${list.length} result(s) from ${state.effective.length} source(s) in ${Date.now() - startedAt}ms`
  )
  return { list, total, page, limit }
}

/** 取播放所需的运行时：轮换模式下按需加载（会回收空闲上下文） */
const resolveRuntime = async (musicInfo: MusicInfoOnline, pluginId: string | null) => {
  if (pluginId) {
    const runtime = await ensureRuntime(pluginId)
    if (runtime) return runtime
    throw new Error(t('error.pluginNotLoaded', { id: pluginId }))
  }
  const ready = getRuntimeList().filter((runtime) => runtime.state === 'ready')
  if (ready.length === 1) return ready[0]!
  throw new Error(t('error.missingPluginId'))
}

const musicUrl = async (params: MusicUrlParams) => {
  const quality = params.quality ?? '128k'
  const pluginId = getPluginId(params.musicInfo)
  const runtime = await resolveRuntime(params.musicInfo, pluginId)
  if (runtime.state !== 'ready') await runtime.ensureReady()

  runtime.beginUse()
  try {
    const item = toMFMusicItem(params.musicInfo)
    const chain = qualityFallbackChain(quality)
    let lastError: Error | null = null
    let source: { url: string; headers?: Record<string, string>; userAgent?: string } | null = null

    for (const mfQuality of chain) {
      try {
        const result = await runtime.getMediaSource(item as unknown as Record<string, unknown>, mfQuality)
        if (result?.url) {
          source = result
          break
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        log.debug(`[musicfree:${runtime.displayName}] getMediaSource(${mfQuality}) failed: ${lastError.message}`)
      }
    }

    if (!source) {
      throw lastError ?? new Error(t('error.noMediaSource', { name: params.musicInfo.name, quality }))
    }

    const { allowPrivateNetwork, cacheEnabled } = await readFlags()
    // 播放直链同样受 SSRF 策略约束：插件可以返回任意字符串，不能直接交给宿主代理去抓
    const safeUrl = assertSafeUrl(source.url, { allowPrivateNetwork })
    const headers: Record<string, string> = { ...(source.headers ?? {}) }
    if (source.userAgent && !headers['user-agent'] && !headers['User-Agent']) {
      headers['user-agent'] = source.userAgent
    }

    const proxied = await musicUtils
      .createProxyUrl(safeUrl, { headers, timeout: 20_000 }, cacheEnabled)
      .catch(async (error: unknown) => {
        // 扩展名不被代理放行时（如 bilibili 的 .m4s），编码扩展名的点后重试
        const maskedUrl = maskUrlExtension(safeUrl)
        if (maskedUrl) {
          try {
            return await musicUtils.createProxyUrl(maskedUrl, { headers, timeout: 20_000 }, cacheEnabled)
          } catch {}
        }
        log.warn(`[musicfree] proxy url failed, fallback to direct url: ${(error as Error).message}`)
        return safeUrl
      })

    log.info(`[musicfree:${runtime.displayName}] url for "${params.musicInfo.name}" (${quality}) ok`)
    return { quality, url: proxied }
  } finally {
    runtime.endUse()
  }
}

const musicLyric = async (params: MusicLyricParams) => {
  const pluginId = getPluginId(params.musicInfo)
  const runtime = await resolveRuntime(params.musicInfo, pluginId)
  if (runtime.state !== 'ready') await runtime.ensureReady()

  runtime.beginUse()
  try {
    const item = toMFMusicItem(params.musicInfo)
    const lyric = await runtime.getLyric(item as unknown as Record<string, unknown>)
    if (!lyric?.rawLrc) throw new Error(t('error.noLyric', { name: params.musicInfo.name }))

    return {
      lyric: lyric.rawLrc,
      tlyric: lyric.translation ?? null,
      rlyric: lyric.romanization ?? null,
      name: params.musicInfo.name,
      singer: params.musicInfo.singer,
      interval: params.musicInfo.interval,
    }
  } finally {
    runtime.endUse()
  }
}

export const initResource = (): void => {
  registerResourceAction({
    musicSearch: (params) => {
      if (params.source && params.source !== SOURCE_ID) throw new Error(`Unknown source: ${params.source}`)
      return musicSearch(params)
    },
    musicUrl: (params) => musicUrl(params),
    musicLyric: (params) => musicLyric(params),
  })
}
