/**
 * 启用数量上限的执行器。
 *
 * 宿主设置页里 `configCheckboxMultiple` 的灰化依赖清单里的静态 `max`，
 * 无法随「VM 轮换」开关动态变化，因此改为：列表不灰化，勾选超限时
 * 由扩展**回滚该次配置变更并弹提示**。
 *
 * 时序注意：宿主是先写配置、再广播 `onConfigChanged`，所以这里做的是
 * 「事后纠偏」而不是拦截；回滚本身会再触发一次配置事件，用 `applying` 屏蔽。
 */

import { CONFIG_KEYS, MAX_PLUGINS } from '../shared/constants'
import { planEnabledLimit } from '../shared/limit'
import { resolveEnabled } from './enabled'
import { app, configuration, log, t } from './host'
import { getAllSources, getSubscriptions } from './store'

const GUARD_KEYS: string[] = [
  CONFIG_KEYS.enabled,
  CONFIG_KEYS.enabledSubscribed,
  CONFIG_KEYS.enabledSubscriptions,
]

/** 上一次被接受的生效集合，用来判断「本次新增的是谁」 */
let accepted: string[] = []
let applying = false

const sourceLabel = (sources: Map<string, string>, id: string): string => sources.get(id) ?? id

/**
 * 校验当前配置；超限时回滚并提示。
 * @param options.silent 静默模式：只回滚不弹窗（用于启动时收敛历史超限配置）
 * @returns 是否发生了回滚
 */
export const enforceEnabledLimit = async (options: { silent?: boolean } = {}): Promise<boolean> => {
  if (applying) return false

  const state = await resolveEnabled()
  if (state.rotationEnabled || state.all.length <= MAX_PLUGINS) {
    accepted = state.all
    return false
  }

  const [sources, subscriptions] = await Promise.all([getAllSources(), getSubscriptions()])
  const labels = new Map<string, string>()
  const subscriptionOf: Record<string, string | undefined> = {}
  for (const source of sources) {
    labels.set(source.id, source.displayName || source.platform || source.name || source.id)
    subscriptionOf[source.id] = source.subscriptionId
  }

  const childrenOf: Record<string, string[]> = {}
  for (const subscription of subscriptions) childrenOf[subscription.id] = []
  for (const source of sources) {
    if (!source.subscriptionId) continue
    ;(childrenOf[source.subscriptionId] ??= []).push(source.id)
  }

  const plan = planEnabledLimit({
    all: state.all,
    accepted,
    max: MAX_PLUGINS,
    subscriptionIds: state.subscriptionIds,
    childrenOf,
    subscriptionOf,
  })
  if (!plan) {
    accepted = state.all
    return false
  }

  applying = true
  try {
    await configuration.setConfigs({
      [CONFIG_KEYS.enabled]: plan.standaloneIds,
      [CONFIG_KEYS.enabledSubscribed]: plan.subscribedIds,
      [CONFIG_KEYS.enabledSubscriptions]: plan.subscriptionIds,
    })
  } catch (error) {
    log.error(t('error.limitRollbackFailed', { message: (error as Error).message }))
  } finally {
    applying = false
  }
  accepted = plan.keep

  const droppedNames = plan.dropped.map((id) => sourceLabel(labels, id)).join('、')
  log.warn(
    `[musicfree] rejected ${plan.dropped.length} source(s) beyond limit ${MAX_PLUGINS}: ${plan.dropped.join(', ')}`
  )
  if (!options.silent) {
    void app.showMessage(t('message.sourceLimitReached', { max: MAX_PLUGINS, names: droppedNames }), {
      type: 'warning',
      detail: t('message.sourceLimitHint', { max: MAX_PLUGINS }),
      textSelect: true,
    })
  }
  return true
}

/** 记录启动时的合法集合，并注册配置变更监听 */
export const installEnabledLimit = async (): Promise<void> => {
  const state = await resolveEnabled().catch(() => null)
  accepted = state ? state.effective : []

  // 历史配置可能已超过上限（旧版本是「截断生效、勾选保留」）：启动时静默收敛，不打扰用户
  await enforceEnabledLimit({ silent: true }).catch((error: unknown) => {
    log.error(t('error.limitCheckFailed', { message: (error as Error).message }))
  })

  configuration.onConfigChanged((keys) => {
    if (!keys.some((key) => GUARD_KEYS.includes(key))) return
    void enforceEnabledLimit().catch((error: unknown) => {
      log.error(t('error.limitCheckFailed', { message: (error as Error).message }))
    })
  })
}
