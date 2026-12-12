/**
 * 「同时生效」的音源解析。
 *
 * 三处开关合并：单独导入的逐条勾选、订阅内音源的逐条勾选、订阅级勾选（等于全选其下音源）。
 * 宿主 MAX_ISOLATE_CONTEXTS = 5，因此超出上限的音源只保留在列表里待命。
 */

import { CONFIG_KEYS, MAX_PLUGINS } from '../shared/constants'
import { configuration, log } from './host'
import {
  getEnabledIds,
  getEnabledSubscribedIds,
  getEnabledSubscriptionIds,
  getStandaloneSources,
  getSubscribedSources,
  getSubscriptions,
} from './store'

export interface EnabledState {
  /** 实际生效的音源 id：轮换模式下为全部，否则截断到 MAX_PLUGINS */
  effective: string[]
  /** 用户勾选的全部音源 id（不截断） */
  all: string[]
  /** 是否开启 VM 轮换 */
  rotationEnabled: boolean
  /** 因为上限被挤掉的个数（轮换模式下恒为 0） */
  overflow: number
  standaloneIds: string[]
  subscribedIds: string[]
  subscriptionIds: string[]
}

export const resolveEnabled = async (): Promise<EnabledState> => {
  const [
    standaloneSources,
    subscribedSources,
    subscriptions,
    standaloneIds,
    subscribedIds,
    subscriptionIds,
    rotationValue,
  ] = await Promise.all([
    getStandaloneSources(),
    getSubscribedSources(),
    getSubscriptions(),
    getEnabledIds(),
    getEnabledSubscribedIds(),
    getEnabledSubscriptionIds(),
    configuration.getConfigs<[boolean]>([CONFIG_KEYS.rotation]).then(([value]) => value),
  ])
  const rotationEnabled = rotationValue === true

  const standaloneSet = new Set(standaloneSources.map((p) => p.id))
  const subscribedSet = new Set(subscribedSources.map((p) => p.id))

  const ordered: string[] = []
  const seen = new Set<string>()
  const push = (id: string): void => {
    if (seen.has(id)) return
    seen.add(id)
    ordered.push(id)
  }

  // 1) 用户逐条勾选的单独导入音源
  for (const id of standaloneIds) if (standaloneSet.has(id)) push(id)
  // 2) 用户逐条勾选的订阅内音源
  for (const id of subscribedIds) if (subscribedSet.has(id)) push(id)
  // 3) 订阅级勾选：展开为该订阅下的全部音源
  for (const subscription of subscriptions) {
    if (!subscriptionIds.includes(subscription.id)) continue
    for (const entry of subscribedSources) {
      if (entry.subscriptionId === subscription.id) push(entry.id)
    }
  }

  return {
    effective: rotationEnabled ? ordered : ordered.slice(0, MAX_PLUGINS),
    all: ordered,
    rotationEnabled,
    overflow: rotationEnabled ? 0 : Math.max(0, ordered.length - MAX_PLUGINS),
    standaloneIds: standaloneIds.filter((id) => standaloneSet.has(id)),
    subscribedIds: subscribedIds.filter((id) => subscribedSet.has(id)),
    subscriptionIds: subscriptionIds.filter((id) => subscriptions.some((s) => s.id === id)),
  }
}

/**
 * 新导入的音源在容量允许时自动启用。
 *
 * 不这么做的话，用户「导入成功 → 直接搜索」会得到空结果：音源在列表里但没勾选，
 * 扩展里没有任何运行时，搜索请求甚至不会打到插件（日志里只有导入记录）。
 */
export const tryEnableStandalone = async (id: string): Promise<boolean> => {
  const state = await resolveEnabled()
  if (state.effective.includes(id)) return true
  if (state.effective.length >= MAX_PLUGINS) return false

  const ids = await getEnabledIds()
  if (ids.includes(id)) return true
  await configuration.setConfigs({ [CONFIG_KEYS.enabled]: [...ids, id] })
  return true
}

/**
 * 首次升级/首次使用时播种默认启用项。
 *
 * 触发条件：`enabledPlugins` 缺失或为空，且没有任何订阅。
 * 目的：避免「导入成功 → 搜索空白」这种静默失败（音源在列表里没勾选，请求根本不会进扩展）。
 * 有订阅时不介入，尊重用户「只用订阅音源」的选择。
 */
export const seedDefaultEnabled = async (): Promise<void> => {
  const [raw, subscriptions] = await Promise.all([
    configuration.getConfigs<[string[] | undefined]>([CONFIG_KEYS.enabled]).then(([value]) => value),
    getSubscriptions(),
  ])
  const emptyish = raw === undefined || (Array.isArray(raw) && raw.length === 0)
  if (!emptyish || subscriptions.length) return

  const standalone = await getStandaloneSources()
  if (!standalone.length) return

  const ids = standalone.slice(0, MAX_PLUGINS).map((entry) => entry.id)
  await configuration.setConfigs({ [CONFIG_KEYS.enabled]: ids })
  log.info(`[musicfree] seeded ${ids.length} default enabled source(s): ${ids.join(', ')}`)
}
