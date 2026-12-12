/** 扩展入口（运行在宿主的 vm 上下文中，只能 require('any-listen')） */

import { CONFIG_KEYS } from '../shared/constants'
import { initCommands } from './commands'
import { configuration, log, t } from './host'
import { resolveEnabled, seedDefaultEnabled } from './enabled'
import { installEnabledLimit } from './limit'
import { syncRuntimes } from './manager'
import { initResource } from './resource'
import { getAllSources, migrateLegacy } from './store'
import { restartAutoUpdate } from './subscriptions'

/** 影响「哪些音源生效」的配置项 */
const SYNC_KEYS: string[] = [
  CONFIG_KEYS.standalone,
  CONFIG_KEYS.subscribed,
  CONFIG_KEYS.subscriptions,
  CONFIG_KEYS.enabled,
  CONFIG_KEYS.enabledSubscribed,
  CONFIG_KEYS.enabledSubscriptions,
  CONFIG_KEYS.allowPrivateNetwork,
]

const init = async (): Promise<void> => {
  initResource()

  await initCommands().catch((error: unknown) => {
    log.error(t('error.initCommandsFailed', { message: (error as Error).message }))
  })

  // v1.0 的合并列表 → 单独导入 / 订阅内两组
  await migrateLegacy().catch((error: unknown) => {
    log.error(t('error.migrateFailed', { message: (error as Error).message }))
  })

  await seedDefaultEnabled().catch(() => {})

  // 勾选超过同时生效上限时回滚并提示（列表不再灰化）
  await installEnabledLimit().catch((error: unknown) => {
    log.error(t('error.limitCheckFailed', { message: (error as Error).message }))
  })

  await syncRuntimes().catch((error: unknown) => {
    log.error(t('error.initPluginsFailed', { message: (error as Error).message }))
  })

  // 常见踩坑：导入成功但没勾选启用，搜索时一个运行时都没有
  const [sources, state] = await Promise.all([getAllSources(), resolveEnabled()])
  if (sources.length && !state.effective.length) {
    log.warn(
      `[musicfree] ${sources.length} source(s) imported but none enabled — tick one in the extension settings or music search will stay empty`
    )
  }

  await restartAutoUpdate().catch((error: unknown) => {
    log.error(t('error.autoUpdateFailed', { message: (error as Error).message }))
  })

  configuration.onConfigChanged((keys) => {
    if (keys.some((key) => SYNC_KEYS.includes(key))) {
      void syncRuntimes().catch((error: unknown) => {
        log.error(t('error.syncPluginsFailed', { message: (error as Error).message }))
      })
    }
    if (keys.includes(CONFIG_KEYS.updateInterval)) {
      void restartAutoUpdate().catch((error: unknown) => {
        log.error(t('error.autoUpdateFailed', { message: (error as Error).message }))
      })
    }
  })

  log.info('[musicfree] extension initialized')
}

void init()
