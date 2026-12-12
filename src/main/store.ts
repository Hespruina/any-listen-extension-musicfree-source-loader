/**
 * 音源持久化：脚本文件（@storage/plugins/*.js）+ 两组权威配置数组。
 *
 * v1.1 起把「单独导入」与「订阅内」拆成两个独立数组：
 *   - standalonePlugins：单独导入的 .js，直接在设置里显示
 *   - subscribedSources：订阅带来的音源，归属 subscriptionId，按订阅分组显示
 * 旧的 importedPlugins 仅作为迁移来源（见 migrateLegacy）。
 */

import { CONFIG_KEYS, MAX_SOURCES, PLUGIN_DIR } from '../shared/constants'
import { parseIntro, truncate } from '../shared/intro'
import type { ImportedPlugin, SourceHealth, Subscription } from '../shared/types'
import { configuration, crypto, log, storage, t } from './host'

const pluginPath = (id: string) => `${PLUGIN_DIR}/${id}.js`

const readArray = async <T>(key: string): Promise<T[]> => {
  const [value] = await configuration.getConfigs<[T[]]>([key])
  return Array.isArray(value) ? value : []
}

export const getStandaloneSources = (): Promise<ImportedPlugin[]> => readArray<ImportedPlugin>(CONFIG_KEYS.standalone)
export const getSubscribedSources = (): Promise<ImportedPlugin[]> => readArray<ImportedPlugin>(CONFIG_KEYS.subscribed)
export const getSubscriptions = (): Promise<Subscription[]> => readArray<Subscription>(CONFIG_KEYS.subscriptions)

export const getAllSources = async (): Promise<ImportedPlugin[]> => {
  const [standalone, subscribed] = await Promise.all([getStandaloneSources(), getSubscribedSources()])
  return [...standalone, ...subscribed]
}

export const getEnabledIds = (): Promise<string[]> => readArray<string>(CONFIG_KEYS.enabled)
export const getEnabledSubscribedIds = (): Promise<string[]> => readArray<string>(CONFIG_KEYS.enabledSubscribed)
export const getEnabledSubscriptionIds = (): Promise<string[]> => readArray<string>(CONFIG_KEYS.enabledSubscriptions)

export const readPluginCode = (id: string): Promise<string> => storage.readFile(pluginPath(id), 'utf-8')

export const formatTimestamp = (ts: number): string => {
  if (!ts) return '—'
  const date = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 设置列表的描述行：版本 / 作者 / 最近一次检测结果 */
export const buildFileDesc = (entry: ImportedPlugin): string => {
  const version = entry.version ? `v${entry.version.replace(/^v/, '')}` : ''
  const author = entry.author ? `@${entry.author}` : ''
  return [version, author, describeHealth(entry.health)].filter(Boolean).join(' · ')
}

/** 健康检测结果 → 一行可读文本（失败时带原因） */
export const describeHealth = (health?: SourceHealth): string => {
  if (!health) return ''
  const search = health.searchOk
    ? t('health.searchOk', { ms: health.searchMs, count: health.searchCount })
    : t('health.searchFail', { reason: health.searchError || t('health.unknownReason') })
  const media = health.mediaError
    ? t('health.mediaFail', { reason: health.mediaError })
    : health.mediaOk
      ? t('health.mediaOk', { ms: health.mediaMs })
      : t('health.mediaSkipped')
  return `${search} · ${media}`
}

/** 订阅内音源的展示名：订阅 › 音源；单独导入的用自身名称 */
export const buildDisplayName = (entry: ImportedPlugin): string => {
  if (!entry.subscriptionId) return entry.name
  return `${entry.subscriptionName || entry.subscriptionId} › ${entry.name}`
}

const withDisplay = (entry: ImportedPlugin): ImportedPlugin => ({
  ...entry,
  displayName: buildDisplayName(entry),
  fileDesc: buildFileDesc(entry),
})

/** 从源码构建条目 */
const createEntry = (
  code: string,
  id: string,
  fileName: string,
  srcUrl: string | undefined,
  subscription?: { id: string; name: string }
): ImportedPlugin => {
  const intro = parseIntro(code)
  const entry: ImportedPlugin = {
    id,
    name: intro.platform || fileName,
    platform: intro.platform,
    version: intro.version,
    author: intro.author,
    fileDesc: '',
    fileName,
    srcUrl: srcUrl || intro.srcUrl || undefined,
    importedAt: Date.now(),
    updatedAt: Date.now(),
    ...(subscription ? { subscriptionId: subscription.id, subscriptionName: subscription.name } : {}),
  }
  return withDisplay(entry)
}

export interface AddSourceResult {
  entry: ImportedPlugin
  /** 命中了同内容脚本 */
  duplicate: boolean
}

/**
 * 加入一个单独导入的音源。
 * 同内容脚本、同 platform 的重复导入都会被拒绝（订阅内音源的增删走 subscriptions.ts）。
 */
/**
 * 判断内容是否明显不是插件脚本。
 *
 * 不能靠 `module.exports` 字面量判断：真实插件会被混淆器处理成
 * `module[被解码的字符串] = {...}`（例：moro.cn.mt 的 kw.js），
 * 文本里根本不存在 `module.exports`。这里只排除 JSON / HTML 这类明显抓错的内容，
 * 真正的合法性交给隔离侧的 `info`（是否导出 search/getMediaSource）判定。
 */
const looksLikeNonScript = (code: string): boolean => {
  const head = code.slice(0, 512).trimStart().toLowerCase()
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<')) return true
  // 真正的插件脚本几乎不可能是合法 JSON；能解析成功的一律视为抓错了内容
  try {
    JSON.parse(code)
    return true
  } catch {
    return false
  }
}

export const addPluginFromCode = async (
  code: string,
  fileName: string,
  srcUrl?: string
): Promise<ImportedPlugin> => {
  const trimmed = code.trim()
  if (!trimmed) throw new Error(t('error.emptyPluginFile'))
  if (looksLikeNonScript(trimmed)) throw new Error(t('error.notJavaScript', { fileName }))

  const id = (await crypto.sha256(trimmed)).slice(0, 16)
  const [standalone, subscribed] = await Promise.all([getStandaloneSources(), getSubscribedSources()])

  if ([...standalone, ...subscribed].some((p) => p.id === id))
    throw new Error(t('error.duplicatePlugin', { name: parseIntro(trimmed).platform || fileName }))

  const intro = parseIntro(trimmed)
  if (intro.platform && standalone.some((p) => p.platform && p.platform === intro.platform)) {
    const same = standalone.find((p) => p.platform === intro.platform)!
    throw new Error(t('error.duplicatePlatform', { platform: intro.platform, name: same.name }))
  }

  if (standalone.length + subscribed.length >= MAX_SOURCES)
    throw new Error(t('error.sourceLimit', { max: MAX_SOURCES }))

  const entry = createEntry(trimmed, id, fileName, srcUrl)
  await storage.writeFile(pluginPath(id), trimmed, 'utf-8')
  await configuration.setConfigs({ [CONFIG_KEYS.standalone]: [...standalone, entry] })
  log.info(`[musicfree] plugin imported: ${entry.name} (${id})`)
  return entry
}

/** 订阅更新用：按 (订阅, platform) 覆盖更新，不存在则新增 */
export const upsertSubscribedSource = async (
  code: string,
  fileName: string,
  srcUrl: string,
  subscription: { id: string; name: string },
  pool: ImportedPlugin[]
): Promise<{ entry: ImportedPlugin; changed: boolean }> => {
  const trimmed = code.trim()
  const id = (await crypto.sha256(trimmed)).slice(0, 16)
  const intro = parseIntro(trimmed)
  const platform = intro.platform || fileName

  const index = pool.findIndex(
    (p) => p.subscriptionId === subscription.id && (p.id === id || (platform && p.platform === platform))
  )

  if (index >= 0) {
    const current = pool[index]!
    const next = withDisplay({
      ...createEntry(trimmed, id, fileName, srcUrl, subscription),
      importedAt: current.importedAt,
      health: current.health,
    })
    const changed = JSON.stringify({ ...current, fileDesc: '' }) !== JSON.stringify({ ...next, fileDesc: '' })
    if (id !== current.id) await storage.writeFile(pluginPath(id), trimmed, 'utf-8')
    pool[index] = next
    return { entry: next, changed }
  }

  const entry = createEntry(trimmed, id, fileName, srcUrl, subscription)
  await storage.writeFile(pluginPath(id), trimmed, 'utf-8')
  pool.push(entry)
  return { entry, changed: true }
}

/** 按 id 更新条目元信息（加载后由插件自述信息修正，或写入检测结果） */
export const updateSources = async (mutate: (entry: ImportedPlugin) => ImportedPlugin | null): Promise<boolean> => {
  const [standalone, subscribed] = await Promise.all([getStandaloneSources(), getSubscribedSources()])
  let changed = false

  const apply = (entry: ImportedPlugin): ImportedPlugin => {
    const result = mutate(entry)
    if (!result || JSON.stringify(result) === JSON.stringify(entry)) return entry
    changed = true
    return withDisplay(result)
  }

  const nextStandalone = standalone.map(apply)
  const nextSubscribed = subscribed.map(apply)
  if (!changed) return false

  // 两个数组一次写入，避免触发多次配置事件
  await configuration.setConfigs({
    [CONFIG_KEYS.standalone]: nextStandalone,
    [CONFIG_KEYS.subscribed]: nextSubscribed,
  })
  return true
}

/** 批量写入检测结果 */
export const applyHealthResults = async (results: Map<string, SourceHealth>): Promise<void> => {
  if (!results.size) return
  await updateSources((entry) => {
    const health = results.get(entry.id)
    if (!health) return null
    return { ...entry, health }
  })
}

/** 移除任意音源（单独导入或订阅内） */
export const removePlugin = async (id: string): Promise<ImportedPlugin | null> => {
  const [standalone, subscribed, enabled, enabledSubscribed] = await Promise.all([
    getStandaloneSources(),
    getSubscribedSources(),
    getEnabledIds(),
    getEnabledSubscribedIds(),
  ])
  const entry = standalone.find((p) => p.id === id) ?? subscribed.find((p) => p.id === id)
  if (!entry) return null

  await storage.removeFile(pluginPath(id)).catch(() => {})
  await configuration.setConfigs({
    [CONFIG_KEYS.standalone]: standalone.filter((p) => p.id !== id),
    [CONFIG_KEYS.subscribed]: subscribed.filter((p) => p.id !== id),
    [CONFIG_KEYS.enabled]: enabled.filter((eid) => eid !== id),
    [CONFIG_KEYS.enabledSubscribed]: enabledSubscribed.filter((eid) => eid !== id),
  })
  log.info(`[musicfree] plugin removed: ${entry.name} (${id})`)
  return entry
}

/** 移除某个订阅下的全部音源（订阅删除 / 音源被订阅源移除时用） */
export const dropSubscriptionSources = async (
  subscriptionId: string,
  keepIds: Set<string> = new Set()
): Promise<ImportedPlugin[]> => {
  const [standalone, subscribed, enabledSubscribed] = await Promise.all([
    getStandaloneSources(),
    getSubscribedSources(),
    getEnabledSubscribedIds(),
  ])
  const removed = subscribed.filter((p) => p.subscriptionId === subscriptionId && !keepIds.has(p.id))
  if (!removed.length) return []

  const removedIds = new Set(removed.map((p) => p.id))
  for (const entry of removed) await storage.removeFile(pluginPath(entry.id)).catch(() => {})

  await configuration.setConfigs({
    [CONFIG_KEYS.standalone]: standalone,
    [CONFIG_KEYS.subscribed]: subscribed.filter((p) => !removedIds.has(p.id)),
    [CONFIG_KEYS.enabledSubscribed]: enabledSubscribed.filter((id) => !removedIds.has(id)),
  })
  log.info(`[musicfree] dropped ${removed.length} source(s) of subscription ${subscriptionId}`)
  return removed
}

/**
 * 启动时对齐存储与配置：
 * - 配置里存在但脚本文件缺失 → 从列表移除（用户可能在设置页删了文件）
 * - 没有对应条目的 *.js → 删除（设置页的「移除」会直接改配置数组）
 * - 子音源所属订阅已不存在 → 一并移除
 */
export const reconcileFiles = async (): Promise<ImportedPlugin[]> => {
  const [standalone, subscribed, subscriptions] = await Promise.all([
    getStandaloneSources(),
    getSubscribedSources(),
    getSubscriptions(),
  ])
  const files = await storage.listFiles(PLUGIN_DIR).catch(() => [] as string[])
  const fileIds = new Set(files.map((f) => f.replace(/\.js$/, '')))
  const subIds = new Set(subscriptions.map((s) => s.id))

  const validStandalone = standalone.filter((p) => fileIds.has(p.id))
  const validSubscribed = subscribed.filter((p) => fileIds.has(p.id) && (!p.subscriptionId || subIds.has(p.subscriptionId)))
  const valid = [...validStandalone, ...validSubscribed]

  const changed =
    validStandalone.length !== standalone.length || validSubscribed.length !== subscribed.length
  if (changed) {
    log.warn(`[musicfree] ${standalone.length + subscribed.length - valid.length} source(s) missing script or subscription, removed`)
    const [enabled, enabledSubscribed] = await Promise.all([getEnabledIds(), getEnabledSubscribedIds()])
    const validIds = new Set(valid.map((p) => p.id))
    await configuration.setConfigs({
      [CONFIG_KEYS.standalone]: validStandalone,
      [CONFIG_KEYS.subscribed]: validSubscribed,
      [CONFIG_KEYS.enabled]: enabled.filter((id) => validIds.has(id)),
      [CONFIG_KEYS.enabledSubscribed]: enabledSubscribed.filter((id) => validIds.has(id)),
    })
  }

  const known = new Set(valid.map((p) => p.id))
  for (const file of files) {
    const id = file.replace(/\.js$/, '')
    if (known.has(id)) continue
    await storage.removeFile(`${PLUGIN_DIR}/${file}`).catch(() => {})
  }

  return valid
}

/**
 * v1.0 → v1.1 迁移：把合并的 importedPlugins 拆到 standalonePlugins / subscribedSources。
 * 只在两个新数组都为空且旧数据存在时执行，避免覆盖用户后来的编辑。
 */
export const migrateLegacy = async (): Promise<void> => {
  const [legacy, standalone, subscribed] = await Promise.all([
    readArray<ImportedPlugin>(CONFIG_KEYS.legacyImported),
    getStandaloneSources(),
    getSubscribedSources(),
  ])
  if (!legacy.length) return
  if (standalone.length || subscribed.length) return

  const normalized = legacy.map((entry) =>
    withDisplay({
      ...entry,
      displayName: entry.displayName ?? entry.name,
    })
  )
  const standaloneNext = normalized.filter((p) => !p.subscriptionId)
  const subscribedNext = normalized.filter((p) => !!p.subscriptionId)

  await configuration.setConfigs({
    [CONFIG_KEYS.standalone]: standaloneNext,
    [CONFIG_KEYS.subscribed]: subscribedNext,
    [CONFIG_KEYS.legacyImported]: [],
  })
  log.info(`[musicfree] migrated legacy importedPlugins: ${standaloneNext.length} standalone, ${subscribedNext.length} subscribed`)
}

/** 供命令层展示的完整列表（按 单独 → 订阅 排序） */
export const listSourcesForInput = async (): Promise<string> => {
  const [standalone, subscribed] = await Promise.all([getStandaloneSources(), getSubscribedSources()])
  const lines: string[] = []
  standalone.forEach((p, i) => {
    lines.push(`${i + 1}. [单独] ${p.name}${p.version ? ` (v${p.version})` : ''} [${p.id}]`)
  })
  const offset = standalone.length
  subscribed.forEach((p, i) => {
    lines.push(`${offset + i + 1}. [${p.subscriptionName ?? '订阅'}] ${p.name}${p.version ? ` (v${p.version})` : ''} [${p.id}]`)
  })
  return lines.join('\n')
}

export const truncateName = (name: string): string => truncate(name, 64)
