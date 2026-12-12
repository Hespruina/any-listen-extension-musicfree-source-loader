/** 扩展命令：音源导入、订阅管理、一键检测、状态查询 */

import { MAX_PLUGINS } from '../shared/constants'
import type { ImportedPlugin, Subscription } from '../shared/types'
import { app, command, log, t } from './host'
import { tryEnableStandalone } from './enabled'
import { fetchText, getAllowPrivateNetwork } from './fetch'
import { formatHealthSummary, checkAllSources } from './health'
import { describeCapacity, describeStatus, syncRuntimes } from './manager'
import {
  importSubscriptionFromText,
  importSubscriptionFromUrl,
  removeSubscription,
  updateAllSubscriptions,
  updateSubscription,
} from './subscriptions'
import {
  addPluginFromCode,
  getStandaloneSources,
  getSubscriptions,
  getAllSources,
  listSourcesForInput,
  removePlugin,
} from './store'

const baseName = (path: string): string => path.split(/[/\\]/).pop() || path

const showError = (message: string): void => {
  log.error(`[musicfree] ${message}`)
  void app.showMessage(message, { type: 'error' })
}

const showInfo = (message: string, detail?: string): void => {
  void app.showMessage(message, { type: 'info', ...(detail ? { detail, textSelect: true } : {}) })
}

/* ------------------------------ 单独导入的音源 ------------------------------ */

const addLocalPlugin = async (): Promise<void> => {
  const files = await app.showOpenDialog({
    title: t('command.addLocalPluginDialogTitle'),
    canSelectFiles: true,
    canSelectMany: true,
    filters: { JavaScript: ['js'] },
  })
  if (!files.length) return

  const added: string[] = []
  const idle: string[] = []
  for (const path of files) {
    const fileName = baseName(path)
    try {
      const content = await app.readOpenDialogFile(path, 'utf-8')
      const entry = await addPluginFromCode(content, fileName)
      added.push(entry.name)
      if (!(await tryEnableStandalone(entry.id))) idle.push(entry.name)
    } catch (error) {
      showError(t('error.addLocalPluginFailed', { name: fileName, message: (error as Error).message }))
    }
  }
  if (!added.length) return
  await syncRuntimes()
  showInfo(
    t('message.pluginsAdded', { names: added.join('、') }),
    idle.length ? t('message.pluginsNeedEnable', { names: idle.join('、'), max: MAX_PLUGINS }) : undefined
  )
}

const addRemotePlugin = async (): Promise<void> => {
  const input = await app.showInputDialog({
    title: t('command.addRemotePluginDialogTitle'),
    placeholder: t('command.addRemotePluginDialogPlaceholder'),
    prompt: t('command.addRemotePluginDialogPrompt'),
  })
  const url = (input || '').trim()
  if (!url) return

  try {
    const text = (await fetchText(url, { timeout: 20_000, allowPrivateNetwork: await getAllowPrivateNetwork() })).trim()
    if (/^[[{]/.test(text)) throw new Error(t('error.looksLikeSubscription'))

    const fileName = `${baseName(url.split(/[?#]/)[0] ?? url) || 'remote-plugin.js'}`.replace(/[?#].*$/, '')
    const entry = await addPluginFromCode(text, fileName.endsWith('.js') ? fileName : `${fileName}.js`, url)
    const enabledNow = await tryEnableStandalone(entry.id)
    await syncRuntimes()
    showInfo(
      t('message.pluginsAdded', { names: entry.name }),
      enabledNow ? undefined : t('message.pluginsNeedEnable', { names: entry.name, max: MAX_PLUGINS })
    )
  } catch (error) {
    showError(t('error.addRemotePluginFailed', { message: (error as Error).message }))
  }
}

/* -------------------------------- 订阅管理 -------------------------------- */

const summarizeSync = (result: { summary: { added: number; updated: number; removed: number; skipped: number; failed: { name: string; reason: string }[] } }): string => {
  const parts = [
    result.summary.added ? t('summary.added', { count: result.summary.added }) : '',
    result.summary.updated ? t('summary.updated', { count: result.summary.updated }) : '',
    result.summary.removed ? t('summary.removed', { count: result.summary.removed }) : '',
    result.summary.skipped ? t('summary.skipped', { count: result.summary.skipped }) : '',
    result.summary.failed.length ? t('summary.failed', { count: result.summary.failed.length }) : '',
  ].filter(Boolean)
  const failed = result.summary.failed.length
    ? '\n' + result.summary.failed.map((item) => `· ${item.name}: ${item.reason}`).join('\n')
    : ''
  return (parts.join(' · ') || t('summary.noChange')) + failed
}

const addSubscription = async (): Promise<void> => {
  const url = (
    await app.showInputDialog({
      title: t('command.addSubscriptionDialogTitle'),
      placeholder: t('command.addSubscriptionDialogPlaceholder'),
      prompt: t('command.addSubscriptionDialogPrompt'),
    })
  )?.trim()
  if (!url) return

  try {
    const result = await importSubscriptionFromUrl(url)
    await syncRuntimes()
    showInfo(
      t('message.subscriptionAdded', { name: result.subscription.name, count: result.subscription.sourceCount }),
      summarizeSync(result)
    )
  } catch (error) {
    showError(t('error.addSubscriptionFailed', { message: (error as Error).message }))
  }
}

const addLocalSubscription = async (): Promise<void> => {
  const files = await app.showOpenDialog({
    title: t('command.addLocalSubscriptionDialogTitle'),
    canSelectFiles: true,
    canSelectMany: false,
    filters: { JSON: ['json'] },
  })
  if (!files.length) return

  const path = files[0]!
  const fileName = baseName(path)
  try {
    const text = await app.readOpenDialogFile(path, 'utf-8')
    const result = await importSubscriptionFromText(text, `local://${fileName}`, fileName.replace(/\.json$/i, ''))
    await syncRuntimes()
    showInfo(
      t('message.subscriptionAdded', { name: result.subscription.name, count: result.subscription.sourceCount }),
      summarizeSync(result)
    )
  } catch (error) {
    showError(t('error.addSubscriptionFailed', { message: (error as Error).message }))
  }
}

const findSubscription = (subscriptions: Subscription[], input: string): Subscription | null => {
  const key = input.trim().toLowerCase()
  if (!key) return null
  const byIndex = /^\d+$/.test(key) ? subscriptions[Number(key) - 1] : undefined
  if (byIndex) return byIndex
  return (
    subscriptions.find((item) => item.id.toLowerCase() === key) ??
    subscriptions.find((item) => item.name.toLowerCase() === key) ??
    subscriptions.find((item) => item.name.toLowerCase().includes(key)) ??
    null
  )
}

const subscriptionListText = (subscriptions: Subscription[]): string =>
  subscriptions
    .map((item, i) => `${i + 1}. ${item.name} — ${item.fileDesc}`)
    .join('\n')

const updateSubscriptions = async (): Promise<void> => {
  const subscriptions = await getSubscriptions()
  if (!subscriptions.length) {
    showInfo(t('message.noSubscriptions'))
    return
  }
  const results = await updateAllSubscriptions()
  await syncRuntimes()
  const lines = results.map((item) => `${item.subscription.name}: ${summarizeSync(item)}`)
  showInfo(t('message.subscriptionsUpdated', { count: results.length }), lines.join('\n\n'))
}

const updateOneSubscription = async (): Promise<void> => {
  const subscriptions = await getSubscriptions()
  if (!subscriptions.length) {
    showInfo(t('message.noSubscriptions'))
    return
  }
  const input = await app.showInputDialog({
    title: t('command.updateSubscriptionDialogTitle'),
    prompt: subscriptionListText(subscriptions),
    placeholder: t('command.updateSubscriptionDialogPlaceholder'),
  })
  const target = findSubscription(subscriptions, input || '')
  if (!target) {
    if (input) showError(t('error.subscriptionNotFound', { key: input }))
    return
  }

  const result = await updateSubscription(target.id)
  await syncRuntimes()
  if (result.subscription.lastError) {
    showError(t('error.updateSubscriptionFailed', { name: target.name, message: result.subscription.lastError }))
    return
  }
  showInfo(t('message.subscriptionUpdated', { name: target.name }), summarizeSync(result))
}

const removeSubscriptionCommand = async (): Promise<void> => {
  const subscriptions = await getSubscriptions()
  if (!subscriptions.length) {
    showInfo(t('message.noSubscriptions'))
    return
  }
  const input = await app.showInputDialog({
    title: t('command.removeSubscriptionDialogTitle'),
    prompt: subscriptionListText(subscriptions),
    placeholder: t('command.removeSubscriptionDialogPlaceholder'),
  })
  const target = findSubscription(subscriptions, input || '')
  if (!target) {
    if (input) showError(t('error.subscriptionNotFound', { key: input }))
    return
  }
  const removed = await removeSubscription(target.id)
  await syncRuntimes()
  showInfo(t('message.subscriptionRemoved', { name: removed?.name ?? target.name }))
}

/* -------------------------------- 一键检测 -------------------------------- */

const checkSources = async (): Promise<void> => {
  const sources = await getAllSources()
  if (!sources.length) {
    showInfo(t('message.noPlugins'))
    return
  }
  log.info(`[musicfree] health check start: ${sources.length} source(s)`)
  const summary = await checkAllSources()
  await syncRuntimes()
  log.info(
    `[musicfree] health check done: search ${summary.searchOk}/${summary.total}, media ${summary.mediaOk}/${summary.total}, ${summary.durationMs}ms`
  )
  showInfo(t('message.healthCheckDone'), formatHealthSummary(summary))
}

/* --------------------------------- 通用 --------------------------------- */

const findSource = (sources: ImportedPlugin[], input: string): ImportedPlugin | null => {
  const key = input.trim().toLowerCase()
  if (!key) return null
  const byIndex = /^\d+$/.test(key) ? sources[Number(key) - 1] : undefined
  if (byIndex) return byIndex
  return (
    sources.find((p) => p.id.toLowerCase() === key) ??
    sources.find((p) => (p.displayName ?? p.name).toLowerCase() === key) ??
    sources.find((p) => p.name.toLowerCase() === key) ??
    sources.find((p) => p.platform.toLowerCase() === key) ??
    sources.find((p) => (p.displayName ?? p.name).toLowerCase().includes(key)) ??
    null
  )
}

const removePluginCommand = async (): Promise<void> => {
  const sources = await getAllSources()
  if (!sources.length) {
    showInfo(t('message.noPlugins'))
    return
  }
  const input = await app.showInputDialog({
    title: t('command.removePluginDialogTitle'),
    prompt: await listSourcesForInput(),
    placeholder: t('command.removePluginDialogPlaceholder'),
  })
  const target = findSource(sources, input || '')
  if (!target) {
    if (input) showError(t('error.pluginNotFound', { key: input }))
    return
  }
  const removed = await removePlugin(target.id)
  await syncRuntimes()
  showInfo(t('message.pluginRemoved', { name: removed?.displayName ?? removed?.name ?? target.name }))
}

const pluginStatus = async (): Promise<void> => {
  await syncRuntimes().catch(() => {})
  const [standalone, capacity] = await Promise.all([getStandaloneSources(), describeCapacity()])
  const lines = [
    capacity,
    t('status.standaloneCount', { count: standalone.length }),
    '',
    describeStatus() || t('message.noPlugins'),
  ]
  void app.showMessage(t('message.pluginStatusTitle'), {
    type: 'info',
    detail: lines.join('\n'),
    textSelect: true,
  })
}

export const initCommands = async (): Promise<void> => {
  await Promise.all([
    command.registerCommand('addLocalPlugin', addLocalPlugin),
    command.registerCommand('addRemotePlugin', addRemotePlugin),
    command.registerCommand('addSubscription', addSubscription),
    command.registerCommand('addLocalSubscription', addLocalSubscription),
    command.registerCommand('updateSubscriptions', updateSubscriptions),
    command.registerCommand('updateSubscription', updateOneSubscription),
    command.registerCommand('removeSubscription', removeSubscriptionCommand),
    command.registerCommand('checkSources', checkSources),
    command.registerCommand('removePlugin', removePluginCommand),
    command.registerCommand('pluginStatus', pluginStatus),
  ])
}
