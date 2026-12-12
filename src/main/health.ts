/**
 * 一键检测：逐个加载音源，实际发起一次搜索与一次取链，记录成功与否和耗时。
 *
 * 检测期间挂起自动同步并释放全部隔离上下文（宿主上限 5 个），
 * 每次检测只保留 1~2 个临时上下文，避免「已启用 5 个时再建第 6 个」直接报错。
 */

import {
  CONFIG_KEYS,
  HEALTH_PROBE_DEFAULT,
  HEALTH_QUALITY,
} from '../shared/constants'
import type { ImportedPlugin, SourceHealth } from '../shared/types'
import { configuration, t } from './host'
import { disposeAll, withSyncSuspended } from './manager'
import { isValidItem } from './map'
import { PluginRuntime } from './pluginRuntime'
import { applyHealthResults, getAllSources } from './store'

/** 检测并发：2 个临时上下文，留足余量给「最多 5 个」的宿主限制 */
const CONCURRENCY = 2

export interface HealthItem {
  entry: ImportedPlugin
  health: SourceHealth
}

export interface HealthSummary {
  probe: string
  durationMs: number
  total: number
  searchOk: number
  mediaOk: number
  items: HealthItem[]
}

const shortError = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('\n')[0]!.slice(0, 80)
}

const readProbe = async (): Promise<string> => {
  const [value] = await configuration.getConfigs<[string]>([CONFIG_KEYS.probeQuery])
  return (typeof value === 'string' ? value.trim() : '') || HEALTH_PROBE_DEFAULT
}

const probeSource = async (entry: ImportedPlugin, probe: string): Promise<SourceHealth> => {
  const health: SourceHealth = {
    at: Date.now(),
    searchOk: false,
    searchMs: 0,
    searchCount: 0,
    mediaOk: false,
    mediaMs: 0,
  }

  const runtime = new PluginRuntime(entry)
  try {
    try {
      await runtime.ensureReady()
    } catch (error) {
      health.searchError = shortError(error)
      return health
    }

    let items: unknown[] = []
    const searchStart = Date.now()
    try {
      const result = await runtime.search(probe, 1)
      items = result.items
      health.searchOk = true
      health.searchCount = items.length
    } catch (error) {
      health.searchError = shortError(error)
    } finally {
      health.searchMs = Date.now() - searchStart
    }

    if (!health.searchOk) return health

    const first = items.find((item) => isValidItem(item))
    if (!first) {
      health.mediaError = t('health.noResult')
      return health
    }

    const mediaStart = Date.now()
    try {
      const source = await runtime.getMediaSource(first as Record<string, unknown>, HEALTH_QUALITY)
      if (source?.url) health.mediaOk = true
      else health.mediaError = t('health.noUrl')
    } catch (error) {
      health.mediaError = shortError(error)
    } finally {
      health.mediaMs = Date.now() - mediaStart
    }
    return health
  } finally {
    await runtime.dispose('health check').catch(() => {})
  }
}

/** 检测全部已导入音源（单独导入 + 订阅内） */
export const checkAllSources = async (): Promise<HealthSummary> => {
  const [probe, sources] = await Promise.all([readProbe(), getAllSources()])
  const startedAt = Date.now()
  const results = new Map<string, SourceHealth>()

  if (sources.length) {
    await withSyncSuspended(async () => {
      await disposeAll('health check')
      let cursor = 0
      const runners = Array.from({ length: Math.min(CONCURRENCY, sources.length) }, async () => {
        for (;;) {
          const index = cursor++
          if (index >= sources.length) return
          const entry = sources[index]!
          results.set(entry.id, await probeSource(entry, probe))
        }
      })
      await Promise.all(runners)
    })
    await applyHealthResults(results)
  }

  const items: HealthItem[] = sources.map((entry) => ({
    entry,
    health: results.get(entry.id) ?? {
      at: Date.now(),
      searchOk: false,
      searchMs: 0,
      searchCount: 0,
      mediaOk: false,
      mediaMs: 0,
      searchError: t('health.unknownReason'),
    },
  }))

  return {
    probe,
    durationMs: Date.now() - startedAt,
    total: items.length,
    searchOk: items.filter((item) => item.health.searchOk).length,
    mediaOk: items.filter((item) => item.health.mediaOk).length,
    items,
  }
}

/** 汇总成一段可读文本（命令结果弹窗用） */
export const formatHealthSummary = (summary: HealthSummary): string => {
  if (!summary.total) return t('health.empty')
  const lines = summary.items.map(({ entry, health }) => {
    const search = health.searchOk
      ? t('health.searchOk', { ms: health.searchMs, count: health.searchCount })
      : t('health.searchFail', { reason: health.searchError || t('health.unknownReason') })
    const media = health.mediaError
      ? t('health.mediaFail', { reason: health.mediaError })
      : health.mediaOk
        ? t('health.mediaOk', { ms: health.mediaMs })
        : t('health.mediaSkipped')
    return `${entry.displayName || entry.name}: ${search} · ${media}`
  })
  return [
    t('health.summaryHeader', {
      total: summary.total,
      searchOk: summary.searchOk,
      mediaOk: summary.mediaOk,
      seconds: (summary.durationMs / 1000).toFixed(1),
      probe: summary.probe,
    }),
    '',
    ...lines,
  ].join('\n')
}
