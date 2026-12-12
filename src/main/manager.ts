/**
 * 多音源生命周期管理。
 *
 * 宿主限制：每个扩展最多 5 个隔离上下文（MAX_ISOLATE_CONTEXTS）。
 * - 默认模式：同时生效最多 5 个音源，超出的只待命。
 * - VM 轮换模式：可勾选超过 5 个，上下文按需加载、LRU 回收复用，
 *   代价是换源时要重新加载插件（几十到几百毫秒）。
 */

import { MAX_PLUGINS } from '../shared/constants'
import type { ImportedPlugin } from '../shared/types'
import { resolveEnabled } from './enabled'
import { log, t } from './host'
import { PluginRuntime, type RuntimeState } from './pluginRuntime'
import { getAllSources, reconcileFiles } from './store'

const runtimes = new Map<string, PluginRuntime>()

/** 一键检测等批量操作期间挂起同步，避免反复创建/销毁上下文打爆 5 个名额 */
let suspendDepth = 0
let syncChain: Promise<void> = Promise.resolve()

export const getRuntime = (id: string): PluginRuntime | undefined => runtimes.get(id)

export const getRuntimeList = (): PluginRuntime[] => [...runtimes.values()]

export const enabledIds = async (): Promise<string[]> => (await resolveEnabled()).effective

const loadRuntime = async (entry: ImportedPlugin): Promise<PluginRuntime> => {
  const runtime = new PluginRuntime(entry)
  runtimes.set(entry.id, runtime)
  try {
    await runtime.ensureReady()
  } catch (error) {
    log.error(
      t('error.loadPluginFailed', {
        name: entry.name || entry.id,
        message: error instanceof Error ? error.message : String(error),
      })
    )
  }
  return runtime
}

/** 挑一个空闲上下文做回收目标：优先最久未用，且当前没有调用在进行 */
const pickIdleVictim = (excludeIds: Set<string> = new Set()): PluginRuntime | null => {
  let victim: PluginRuntime | null = null
  for (const runtime of runtimes.values()) {
    if (runtime.useCount > 0) continue
    if (excludeIds.has(runtime.id)) continue
    if (!victim || runtime.lastUsedAt < victim.lastUsedAt) victim = runtime
  }
  return victim
}

/**
 * 取一个可用运行时：已加载则直接用；没有则加载（必要时回收一个空闲上下文）。
 * 轮换模式的核心入口。
 */
export const ensureRuntime = async (id: string): Promise<PluginRuntime | null> => {
  const existing = runtimes.get(id)
  if (existing) {
    existing.touch()
    if (existing.state !== 'ready') await existing.ensureReady().catch(() => {})
    return existing
  }

  const entry = (await getAllSources()).find((item) => item.id === id)
  if (!entry) {
    log.warn(`[musicfree] source ${id} not found, skip`)
    return null
  }

  if (runtimes.size >= MAX_PLUGINS) {
    const victim = pickIdleVictim(new Set([id]))
    if (!victim) {
      log.warn(`[musicfree] no idle isolate context to recycle for ${entry.name}`)
      return null
    }
    log.debug(`[musicfree] rotating out ${victim.displayName} -> ${entry.name}`)
    await victim.dispose('rotation')
    runtimes.delete(victim.id)
  }

  return loadRuntime(entry)
}

/** 取用并标记 busy（调用期间不会被回收） */
const acquireRuntime = async (id: string): Promise<PluginRuntime | null> => {
  const runtime = await ensureRuntime(id)
  runtime?.beginUse()
  return runtime
}

/**
 * 在所有已启用音源上执行任务。
 *
 * 按 MAX_PLUGINS 分批：一批内并行，批间轮换上下文。非轮换模式下只有一批。
 */
export const mapEnabledRuntimes = async <T>(
  worker: (runtime: PluginRuntime, id: string) => Promise<T>
): Promise<T[]> => {
  const state = await resolveEnabled()
  const results: T[] = []
  for (let offset = 0; offset < state.effective.length; offset += MAX_PLUGINS) {
    const chunk = state.effective.slice(offset, offset + MAX_PLUGINS)
    const acquired: PluginRuntime[] = []
    for (const id of chunk) {
      const runtime = await acquireRuntime(id)
      if (runtime) acquired.push(runtime)
    }
    try {
      const part = await Promise.all(acquired.map((runtime) => worker(runtime, runtime.id)))
      results.push(...part)
    } finally {
      for (const runtime of acquired) runtime.endUse()
    }
  }
  return results
}

/** 把上下文数量压回上限（轮换模式下由 on-demand 加载控制） */
const trimToLimit = async (keep: string[] = []): Promise<void> => {
  const keepSet = new Set(keep.slice(0, MAX_PLUGINS))
  while (runtimes.size > MAX_PLUGINS) {
    const victim = pickIdleVictim(keepSet) ?? pickIdleVictim()
    if (!victim) break
    log.debug(`[musicfree] trimming isolate context ${victim.displayName}`)
    await victim.dispose('rotate-trim')
    runtimes.delete(victim.id)
  }
}

const doSync = async (): Promise<void> => {
  const [sources, state] = await Promise.all([reconcileFiles(), resolveEnabled()])
  const enabledSet = new Set(state.effective)

  if (!state.rotationEnabled && state.overflow > 0) {
    log.warn(
      `[musicfree] ${state.effective.length + state.overflow} source(s) enabled but only ${MAX_PLUGINS} can be loaded at the same time (host limit); ` +
        `${state.overflow} left idle — enable "VM rotation" to use them all`
    )
  }

  // 停用/删除的上下文一律销毁（正在调用的等下一轮）
  for (const [id, runtime] of [...runtimes]) {
    if (enabledSet.has(id)) continue
    if (runtime.useCount > 0) continue
    await runtime.dispose('disabled')
    runtimes.delete(id)
  }

  const entryMap = new Map(sources.map((entry) => [entry.id, entry]))

  if (state.rotationEnabled) {
    await trimToLimit(state.effective)
    // 预热前 MAX_PLUGINS 个，其余按需轮换
    const warm = state.effective.slice(0, MAX_PLUGINS)
    await Promise.all(warm.map(async (id) => ensureRuntime(id)))
    return
  }

  const pending: Array<Promise<unknown>> = []
  for (const id of state.effective) {
    const entry = entryMap.get(id)
    if (!entry) {
      log.warn(`[musicfree] enabled source ${id} not found in imported list`)
      continue
    }
    const existing = runtimes.get(id)
    if (existing) {
      if (existing.state === 'error') pending.push(existing.ensureReady().catch(() => {}))
      continue
    }
    pending.push(loadRuntime(entry))
  }
  await Promise.all(pending)
}

/** 依据配置对齐运行时：停用/删除的销毁上下文，新启用的加载（串行执行，避免并发抖动） */
export const syncRuntimes = (): Promise<void> => {
  if (suspendDepth > 0) return Promise.resolve()
  syncChain = syncChain.then(doSync, doSync)
  return syncChain.catch(() => {})
}

/** 挂起自动同步执行一段批量操作，结束后统一对齐一次 */
export const withSyncSuspended = async <T>(fn: () => Promise<T>): Promise<T> => {
  suspendDepth++
  try {
    return await fn()
  } finally {
    suspendDepth--
    if (suspendDepth === 0) await syncRuntimes()
  }
}

/** 触发所有已启用音源加载，返回处于 ready 的运行时 */
export const getReadyRuntimes = async (): Promise<PluginRuntime[]> => {
  if (!runtimes.size) await syncRuntimes()
  await Promise.all(
    getRuntimeList().map(async (runtime) => {
      if (runtime.state === 'ready') return
      await runtime.ensureReady().catch(() => {})
    })
  )
  return getRuntimeList().filter((runtime) => runtime.state === 'ready')
}

export const disposeAll = async (reason = 'extension unload'): Promise<void> => {
  await Promise.all([...runtimes.values()].map((runtime) => runtime.dispose(reason)))
  runtimes.clear()
}

export const describeStatus = (): string => {
  const stateText: Record<RuntimeState, string> = {
    idle: t('status.idle'),
    loading: t('status.loading'),
    ready: t('status.ready'),
    error: t('status.error'),
  }
  return getRuntimeList()
    .map((runtime) => {
      const detail = runtime.state === 'error' && runtime.lastError ? ` (${runtime.lastError})` : ''
      return `${runtime.displayName}: ${stateText[runtime.state]}${detail}`
    })
    .join('\n')
}

/** 状态命令里附带启用/上限信息 */
export const describeCapacity = async (): Promise<string> => {
  const state = await resolveEnabled()
  if (state.rotationEnabled) {
    return t('status.capacityRotation', { enabled: state.effective.length, pooled: MAX_PLUGINS })
  }
  if (!state.overflow) return t('status.capacity', { loaded: state.effective.length, max: MAX_PLUGINS })
  return t('status.capacityOverflow', {
    loaded: state.effective.length,
    max: MAX_PLUGINS,
    overflow: state.overflow,
  })
}

/** 检测/更新期间的实时条目查找（不进 runtimes） */
export const findSource = async (id: string): Promise<ImportedPlugin | undefined> => {
  const sources = await getAllSources()
  return sources.find((entry) => entry.id === id)
}
