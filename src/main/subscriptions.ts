/**
 * MusicFree 订阅（plugins.json）的导入、更新、删除与定期更新。
 *
 * 订阅里的每个插件仍以独立 .js 落在 @storage/plugins/ 下，条目记录 subscriptionId，
 * 因此可以在设置里按订阅分组显示；订阅更新只增删它自己的子音源，不动单独导入的条目。
 */

import {
  CONFIG_KEYS,
  MAX_PLUGINS,
  MAX_SOURCES,
  MAX_SUBSCRIPTION_SOURCES,
  PLUGIN_DIR,
  PLUGIN_DOWNLOAD_TIMEOUT,
  SUBSCRIPTION_DOWNLOAD_CONCURRENCY,
  SUBSCRIPTION_TIMEOUT,
  UPDATE_INTERVAL_OPTIONS,
} from '../shared/constants'
import { guessSubscriptionName, parseSubscription } from '../shared/subscription'
import type { Subscription, SubscriptionEntryRef } from '../shared/types'
import { resolveEnabled } from './enabled'
import { fetchText, getAllowPrivateNetwork } from './fetch'
import { configuration, crypto, log, storage, t } from './host'
import { withSyncSuspended } from './manager'
import {
  formatTimestamp,
  getEnabledSubscribedIds,
  getStandaloneSources,
  getSubscribedSources,
  getSubscriptions,
  upsertSubscribedSource,
} from './store'

const PLUGIN_CODE_LIMIT = 2 * 1024 * 1024

export const describeSubscription = (sub: Subscription): string => {
  const countText = t('subscription.sourceCount', { count: sub.sourceCount })
  if (sub.lastError) {
    return `${countText} · ${t('subscription.failed', { time: formatTimestamp(sub.lastUpdate), reason: sub.lastError })}`
  }
  if (!sub.lastUpdate) return `${countText} · ${t('subscription.neverUpdated')}`
  return `${countText} · ${t('subscription.updatedAt', { time: formatTimestamp(sub.lastUpdate) })}`
}

const withDescription = (sub: Subscription): Subscription => ({ ...sub, fileDesc: describeSubscription(sub) })

const saveSubscription = async (sub: Subscription): Promise<void> => {
  const list = await getSubscriptions()
  const index = list.findIndex((item) => item.id === sub.id)
  const next = [...list]
  if (index >= 0) next[index] = withDescription(sub)
  else next.push(withDescription(sub))
  await configuration.setConfigs({ [CONFIG_KEYS.subscriptions]: next })
}

const mapLimit = async <T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await worker(items[index]!, index)
    }
  })
  await Promise.all(runners)
  return results
}

export interface SyncSummary {
  added: number
  updated: number
  removed: number
  skipped: number
  failed: Array<{ name: string; reason: string }>
}

/** 把订阅 JSON 里的条目同步成本地音源（只处理该订阅名下的子集） */
const syncSources = async (
  sub: Subscription,
  entries: SubscriptionEntryRef[],
  allowPrivateNetwork: boolean,
  autoEnable: boolean
): Promise<{ summary: SyncSummary; sourceCount: number }> => {
  const [pool, standalone, enabledSubscribed] = await Promise.all([
    getSubscribedSources(),
    getStandaloneSources(),
    getEnabledSubscribedIds(),
  ])

  const before = pool.filter((item) => item.subscriptionId === sub.id)
  const beforeIds = new Set(before.map((item) => item.id))
  const keep = new Set<string>()
  const summary: SyncSummary = { added: 0, updated: 0, removed: 0, skipped: 0, failed: [] }

  const limited = entries.slice(0, MAX_SUBSCRIPTION_SOURCES)
  if (entries.length > MAX_SUBSCRIPTION_SOURCES) {
    log.warn(`[musicfree] subscription ${sub.name} has ${entries.length} entries, only first ${MAX_SUBSCRIPTION_SOURCES} imported`)
  }

  await mapLimit(limited, SUBSCRIPTION_DOWNLOAD_CONCURRENCY, async (entry) => {
    try {
      const fileName = `${(entry.name || 'plugin').replace(/[\\/:*?"<>|]/g, '_')}.js`
      const code = await fetchText(entry.url, {
        timeout: PLUGIN_DOWNLOAD_TIMEOUT,
        allowPrivateNetwork,
        maxChars: PLUGIN_CODE_LIMIT,
      })
      const id = (await crypto.sha256(code.trim())).slice(0, 16)

      // 同内容脚本已在别处存在：不重复落盘，避免删除时互相牵连
      const duplicateElsewhere =
        standalone.some((item) => item.id === id) ||
        pool.some((item) => item.id === id && item.subscriptionId !== sub.id)
      if (duplicateElsewhere) {
        summary.skipped++
        return
      }

      if (pool.length >= MAX_SOURCES) {
        summary.failed.push({ name: entry.name, reason: t('error.sourceLimit', { max: MAX_SOURCES }) })
        return
      }

      const { entry: source, changed } = await upsertSubscribedSource(
        code,
        fileName,
        entry.url,
        { id: sub.id, name: sub.name },
        pool
      )
      keep.add(source.id)
      if (!changed) return
      if (beforeIds.has(source.id)) summary.updated++
      else summary.added++
    } catch (error) {
      summary.failed.push({ name: entry.name, reason: (error as Error).message })
    }
  })

  // 订阅里已移除的条目：本地同步删除
  const dropped = pool.filter((item) => item.subscriptionId === sub.id && !keep.has(item.id))
  const droppedIds = new Set(dropped.map((item) => item.id))
  for (const item of dropped) await storage.removeFile(`${PLUGIN_DIR}/${item.id}.js`).catch(() => {})
  summary.removed = dropped.length

  const nextPool = pool.filter((item) => !droppedIds.has(item.id))
  const nextEnabled = enabledSubscribed.filter((id) => !droppedIds.has(id))

  // 首次导入时按剩余容量自动启用若干音源，避免「导入完全没反应」
  const addedIds = nextPool
    .filter((item) => item.subscriptionId === sub.id && keep.has(item.id) && !beforeIds.has(item.id))
    .map((item) => item.id)
  if (autoEnable && addedIds.length) {
    const state = await resolveEnabled()
    // 轮换模式没有上限；普通模式受 5 个上下文限制
    let capacity = state.rotationEnabled ? addedIds.length : Math.max(0, MAX_PLUGINS - state.effective.length)
    for (const id of addedIds) {
      if (capacity <= 0) break
      if (nextEnabled.includes(id)) continue
      nextEnabled.push(id)
      capacity--
    }
  }

  const sourceCount = nextPool.filter((item) => item.subscriptionId === sub.id).length
  const nextSub = withDescription({
    ...sub,
    lastUpdate: Date.now(),
    lastError: undefined,
    sourceCount,
  })

  const subscriptions = await getSubscriptions()
  const subIndex = subscriptions.findIndex((item) => item.id === sub.id)
  const nextSubscriptions = [...subscriptions]
  if (subIndex >= 0) nextSubscriptions[subIndex] = nextSub
  else nextSubscriptions.push(nextSub)

  await configuration.setConfigs({
    [CONFIG_KEYS.subscribed]: nextPool,
    [CONFIG_KEYS.enabledSubscribed]: nextEnabled,
    [CONFIG_KEYS.subscriptions]: nextSubscriptions,
  })

  return { summary, sourceCount }
}

export interface ImportResult {
  subscription: Subscription
  summary: SyncSummary
}

const buildSubscription = (id: string, url: string, name: string, desc: string): Subscription =>
  withDescription({
    id,
    name: name.trim() || guessSubscriptionName(url),
    url,
    desc: desc || undefined,
    ...(url.startsWith('local://') ? { local: true } : {}),
    lastUpdate: 0,
    sourceCount: 0,
    fileDesc: '',
  })

/** 从订阅 JSON 文本导入（本地文件或已下载内容） */
export const importSubscriptionFromText = async (
  text: string,
  url: string,
  name: string,
  options: { allowPrivateNetwork?: boolean } = {}
): Promise<ImportResult> => {
  const allowPrivateNetwork = options.allowPrivateNetwork ?? (await getAllowPrivateNetwork())
  const parsed = parseSubscription(text, /^https?:\/\//i.test(url) ? url : null)
  if (!parsed.entries.length) throw new Error(t('error.subscriptionEmpty'))

  const id = (await crypto.sha256(url)).slice(0, 12)
  const existing = (await getSubscriptions()).find((item) => item.id === id)
  const sub = existing
    ? { ...existing, name: name.trim() || existing.name }
    : buildSubscription(id, url, name, parsed.desc)

  // 下载期间脚本文件先落盘、配置后写入：挂起自动同步，避免 reconcileFiles 误删刚下载的脚本
  const summary = await withSyncSuspended(async () => {
    await saveSubscription(sub)
    const result = await syncSources(sub, parsed.entries, allowPrivateNetwork, !existing)
    return result.summary
  })

  const saved = (await getSubscriptions()).find((item) => item.id === id) ?? sub
  log.info(
    `[musicfree] subscription ${saved.name} imported: +${summary.added} ~${summary.updated} -${summary.removed} !${summary.failed.length}`
  )
  return { subscription: saved, summary }
}

/** 从在线地址导入 */
export const importSubscriptionFromUrl = async (url: string, name = ''): Promise<ImportResult> => {
  const allowPrivateNetwork = await getAllowPrivateNetwork()
  const text = await fetchText(url, { timeout: SUBSCRIPTION_TIMEOUT, allowPrivateNetwork })
  return importSubscriptionFromText(text, url, name, { allowPrivateNetwork })
}

export interface UpdateResult {
  subscription: Subscription
  summary: SyncSummary
}

/** 更新单个订阅；网络失败只记录 lastError，不销毁已导入的音源 */
export const updateSubscription = async (subscriptionId: string): Promise<UpdateResult> => {
  const subscriptions = await getSubscriptions()
  const sub = subscriptions.find((item) => item.id === subscriptionId)
  if (!sub) throw new Error(t('error.subscriptionNotFound', { key: subscriptionId }))
  if (sub.local) throw new Error(t('error.subscriptionLocalOnly', { name: sub.name }))

  const allowPrivateNetwork = await getAllowPrivateNetwork()
  try {
    const text = await fetchText(sub.url, { timeout: SUBSCRIPTION_TIMEOUT, allowPrivateNetwork })
    const parsed = parseSubscription(text, sub.url)
    if (!parsed.entries.length) throw new Error(t('error.subscriptionEmpty'))

    const summary = await withSyncSuspended(async () => {
      const result = await syncSources(
        { ...sub, desc: parsed.desc || sub.desc },
        parsed.entries,
        allowPrivateNetwork,
        false
      )
      return result.summary
    })
    const saved = (await getSubscriptions()).find((item) => item.id === sub.id)!
    log.info(
      `[musicfree] subscription ${saved.name} updated: +${summary.added} ~${summary.updated} -${summary.removed} !${summary.failed.length}`
    )
    return { subscription: saved, summary }
  } catch (error) {
    const message = (error as Error).message
    const failed = withDescription({
      ...sub,
      lastError: message,
      lastUpdate: sub.lastUpdate,
    })
    await saveSubscription(failed)
    log.warn(`[musicfree] subscription ${sub.name} update failed: ${message}`)
    return {
      subscription: failed,
      summary: { added: 0, updated: 0, removed: 0, skipped: 0, failed: [{ name: sub.name, reason: message }] },
    }
  }
}

export const updateAllSubscriptions = async (): Promise<UpdateResult[]> => {
  const subscriptions = await getSubscriptions()
  const results: UpdateResult[] = []
  for (const sub of subscriptions) {
    if (sub.local) continue
    results.push(await updateSubscription(sub.id))
  }
  return results
}

export const removeSubscription = async (subscriptionId: string): Promise<Subscription | null> => {
  const [subscriptions, subscribed, enabledSubscribed, enabledSubscriptions] = await Promise.all([
    getSubscriptions(),
    getSubscribedSources(),
    getEnabledSubscribedIds(),
    configuration.getConfigs<[string[]]>([CONFIG_KEYS.enabledSubscriptions]).then(([ids]) => (Array.isArray(ids) ? ids : [])),
  ])
  const sub = subscriptions.find((item) => item.id === subscriptionId)
  if (!sub) return null

  let removedCount = 0
  await withSyncSuspended(async () => {
    const children = subscribed.filter((item) => item.subscriptionId === subscriptionId)
    removedCount = children.length
    const childIds = new Set(children.map((item) => item.id))
    for (const child of children) await storage.removeFile(`${PLUGIN_DIR}/${child.id}.js`).catch(() => {})

    await configuration.setConfigs({
      [CONFIG_KEYS.subscribed]: subscribed.filter((item) => !childIds.has(item.id)),
      [CONFIG_KEYS.enabledSubscribed]: enabledSubscribed.filter((id) => !childIds.has(id)),
      [CONFIG_KEYS.enabledSubscriptions]: enabledSubscriptions.filter((id) => id !== subscriptionId),
      [CONFIG_KEYS.subscriptions]: subscriptions.filter((item) => item.id !== subscriptionId),
    })
  })
  log.info(`[musicfree] subscription ${sub.name} removed (${removedCount} source(s))`)
  return sub
}

/* ------------------------------ 定期更新 ------------------------------ */

let timer: ReturnType<typeof setTimeout> | null = null
let generation = 0
let running = false

const readIntervalHours = async (): Promise<number> => {
  const [value] = await configuration.getConfigs<[number]>([CONFIG_KEYS.updateInterval])
  const hours = Number(value)
  return (UPDATE_INTERVAL_OPTIONS as readonly number[]).includes(hours) ? hours : 0
}

const runAutoUpdate = async (): Promise<void> => {
  if (running) return
  running = true
  try {
    const subscriptions = await getSubscriptions()
    if (!subscriptions.length) return
    log.info(`[musicfree] auto update start (${subscriptions.length} subscription(s))`)
    await updateAllSubscriptions()
    await configuration.setConfigs({ [CONFIG_KEYS.lastAutoUpdate]: Date.now() })
  } catch (error) {
    log.warn(`[musicfree] auto update failed: ${(error as Error).message}`)
  } finally {
    running = false
  }
}

/** 依据 updateIntervalHours 重新安排下一次更新（0 = 关闭） */
export const restartAutoUpdate = async (): Promise<void> => {
  generation++
  const current = generation
  if (timer) {
    clearTimeout(timer)
    timer = null
  }

  const hours = await readIntervalHours()
  if (hours <= 0) return

  const [last] = await configuration.getConfigs<[number]>([CONFIG_KEYS.lastAutoUpdate])
  const intervalMs = hours * 3_600_000
  const dueAt = (Number(last) || 0) + intervalMs
  const delay = Math.max(0, Math.min(dueAt - Date.now(), intervalMs))

  timer = setTimeout(() => {
    timer = null
    if (current !== generation) return
    void runAutoUpdate()
      .then(() => {
        if (current !== generation) return
        void restartAutoUpdate()
      })
      .catch(() => {
        if (current !== generation) return
        void restartAutoUpdate()
      })
  }, delay)

  log.info(`[musicfree] auto update scheduled: every ${hours}h, next in ${Math.round(delay / 60_000)}min`)
}

