/**
 * 「启用数量上限」的纯逻辑（不依赖宿主 API，便于测试）。
 *
 * 非轮换模式下宿主最多同时持有 MAX_PLUGINS 个隔离上下文。
 * 早期做法是「勾满 5 个就把其余项变灰」，但清单里的 `max` 是构建期静态值、
 * 无法随「VM 轮换」开关变化，而且只统计单个列表、不等于全局生效数。
 *
 * 现在改成：列表不再灰化，勾到第 6 个时**拒绝该次变更并回滚**，同时弹提示。
 * 回滚不是简单「截断到前 5 个」，而是尽量保留用户上次已启用的那批，
 * 只剔除本次新增且超限的那些 —— 这样勾第 6 个时被拒的是第 6 个，而不是把老的一脚踢掉。
 */

export interface LimitPlanInput {
  /** 本次配置展开后的全部已勾选音源（按生效优先级排序） */
  all: string[]
  /** 上一次被接受（合法）的集合，用于判断「谁是新增的」 */
  accepted: string[]
  /** 允许的同时生效数 */
  max: number
  /** 当前被勾选的订阅 id */
  subscriptionIds: string[]
  /** 订阅 id → 该订阅下全部音源 id */
  childrenOf: Record<string, string[]>
  /** 音源 id → 所属订阅 id（单独导入的为 undefined） */
  subscriptionOf: Record<string, string | undefined>
}

export interface LimitPlan {
  /** 最终保留的生效音源 */
  keep: string[]
  /** 因超限被剔除的音源 */
  dropped: string[]
  /** 回写：单独导入列表的勾选 */
  standaloneIds: string[]
  /** 回写：订阅内音源的逐条勾选 */
  subscribedIds: string[]
  /** 回写：仍然勾选的订阅（仅当该订阅下全部音源都被保留） */
  subscriptionIds: string[]
}

/**
 * 计算回滚方案。
 * @returns null 表示本次变更无需干预（未超限，或已开启轮换）
 */
export const planEnabledLimit = (input: LimitPlanInput): LimitPlan | null => {
  const { all, accepted, max, subscriptionIds, childrenOf, subscriptionOf } = input
  if (!Number.isFinite(max) || max <= 0) return null

  const unique = [...new Set(all)]
  if (unique.length <= max) return null

  const allSet = new Set(unique)
  const keep: string[] = []
  const keepSet = new Set<string>()

  // 1) 先保留上次已被接受、这次仍然勾选的（保持原顺序）
  for (const id of accepted) {
    if (keep.length >= max) break
    if (!allSet.has(id) || keepSet.has(id)) continue
    keepSet.add(id)
    keep.push(id)
  }
  // 2) 名额没用完（例如首次凑够 6 个）时按勾选顺序补齐
  for (const id of unique) {
    if (keep.length >= max) break
    if (keepSet.has(id)) continue
    keepSet.add(id)
    keep.push(id)
  }

  const dropped = unique.filter((id) => !keepSet.has(id))

  // 反推开关：订阅级勾选会展开其下全部音源，因此只有在「该订阅的音源全部被保留」时才能继续勾选
  const keptSubscriptions: string[] = []
  const coveredBySubscription = new Set<string>()
  for (const subscriptionId of subscriptionIds) {
    const children = (childrenOf[subscriptionId] ?? []).filter((id) => allSet.has(id))
    if (children.length && !children.every((id) => keepSet.has(id))) continue
    keptSubscriptions.push(subscriptionId)
    for (const id of children) coveredBySubscription.add(id)
  }

  const standaloneIds = keep.filter((id) => !subscriptionOf[id])
  // 订阅未整包保留时，被保留的子音源降级为逐条勾选，否则它们会随订阅一起失效
  const subscribedIds = keep.filter((id) => subscriptionOf[id] && !coveredBySubscription.has(id))

  return { keep, dropped, standaloneIds, subscribedIds, subscriptionIds: keptSubscriptions }
}
