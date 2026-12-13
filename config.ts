import type { ExtensionConfig } from '@any-listen/extension-kit/config'

import pkg from './package.json' with { type: 'json' }

/**
 * 设置页只有固定表单控件（input / boolean / selection / 复选框列表），
 * 没有树形控件，所以「订阅内音源」用第二条列表呈现，显示名为「订阅 › 音源」，
 * 并按订阅顺序相邻排列，读起来就是分组结构。
 */
const config: ExtensionConfig = {
  id: 'musicfree-source-loader',
  name: 'MusicFree Source Loader',
  description: '{description}',
  version: pkg.version,
  homepage: pkg.homepage,
  license: pkg.license,
  author: pkg.author,
  target_engine: '1.3.1',
  categories: ['music'],
  tags: ['musicfree', 'source'],
  download_url_template: `${pkg.homepage}/releases/download/v{version}`,
  icon: './resources/icon.png',
  grant: ['internet', 'isolate_context'],
  contributes: {
    resource: [
      {
        id: 'musicfree',
        name: '{resource.musicfree}',
        resource: ['musicSearch', 'musicUrl', 'musicLyric'],
      },
    ],
    settings: [
      {
        field: 'enabledSubscriptions',
        name: '{settings.subscriptions}',
        description: '{settings.subscriptionsDescription}',
        type: 'configCheckboxMultiple',
        default: [],
        enumConfigFiled: 'subscriptions',
        enumFiled: 'id',
        enumNameFiled: 'name',
        enumDescriptionFiled: 'fileDesc',
        removeable: true,
        actionCommands: ['addSubscription', 'addLocalSubscription', 'updateSubscriptions'],
        actionCommandNames: [
          '{settings.addSubscription}',
          '{settings.addLocalSubscription}',
          '{settings.updateSubscriptions}',
        ],
      },
      {
        field: 'enabledSubscriptionSources',
        name: '{settings.subscribedSources}',
        description: '{settings.subscribedSourcesDescription}',
        type: 'configCheckboxMultiple',
        default: [],
        enumConfigFiled: 'subscribedSources',
        enumFiled: 'id',
        enumNameFiled: 'displayName',
        enumDescriptionFiled: 'fileDesc',
        removeable: false,
        actionCommands: ['checkSources'],
        actionCommandNames: ['{settings.checkSources}'],
      },
      {
        field: 'enabledPlugins',
        name: '{settings.plugins}',
        description: '{settings.pluginsDescription}',
        type: 'configCheckboxMultiple',
        default: [],
        enumConfigFiled: 'standalonePlugins',
        enumFiled: 'id',
        enumNameFiled: 'displayName',
        enumDescriptionFiled: 'fileDesc',
        removeable: true,
        actionCommands: ['addLocalPlugin', 'addRemotePlugin', 'checkSources'],
        actionCommandNames: [
          '{settings.addLocalPlugin}',
          '{settings.addRemotePlugin}',
          '{settings.checkSources}',
        ],
      },
      {
        field: 'rotationEnabled',
        name: '{settings.rotation}',
        description: '{settings.rotationDescription}',
        type: 'boolean',
        default: false,
      },
      {
        field: 'methodTimeout',
        name: '{settings.methodTimeout}',
        description: '{settings.methodTimeoutDescription}',
        type: 'input',
        default: '10000',
      },
      {
        field: 'updateIntervalHours',
        name: '{settings.updateInterval}',
        description: '{settings.updateIntervalDescription}',
        type: 'selection',
        default: '0',
        enum: ['0', '6', '12', '24', '168'],
        enumName: [
          '{settings.updateIntervalOff}',
          '{settings.updateInterval6h}',
          '{settings.updateInterval12h}',
          '{settings.updateInterval24h}',
          '{settings.updateInterval7d}',
        ],
      },
      {
        field: 'probeQuery',
        name: '{settings.probeQuery}',
        description: '{settings.probeQueryDescription}',
        type: 'input',
        default: '周杰伦',
      },
      {
        field: 'enabledCache',
        name: '{settings.enabledCache}',
        description: '{settings.enabledCacheDescription}',
        type: 'boolean',
        default: false,
      },
      {
        field: 'allowPrivateNetwork',
        name: '{settings.allowPrivateNetwork}',
        description: '{settings.allowPrivateNetworkDescription}',
        type: 'boolean',
        default: false,
      },
    ],
    commands: [
      {
        command: 'addLocalPlugin',
        name: '{command.addLocalPluginName}',
        description: '{command.addLocalPluginDescription}',
      },
      {
        command: 'addRemotePlugin',
        name: '{command.addRemotePluginName}',
        description: '{command.addRemotePluginDescription}',
      },
      {
        command: 'addSubscription',
        name: '{command.addSubscriptionName}',
        description: '{command.addSubscriptionDescription}',
      },
      {
        command: 'addLocalSubscription',
        name: '{command.addLocalSubscriptionName}',
        description: '{command.addLocalSubscriptionDescription}',
      },
      {
        command: 'updateSubscriptions',
        name: '{command.updateSubscriptionsName}',
        description: '{command.updateSubscriptionsDescription}',
      },
      {
        command: 'updateSubscription',
        name: '{command.updateSubscriptionName}',
        description: '{command.updateSubscriptionDescription}',
      },
      {
        command: 'removeSubscription',
        name: '{command.removeSubscriptionName}',
        description: '{command.removeSubscriptionDescription}',
      },
      {
        command: 'checkSources',
        name: '{command.checkSourcesName}',
        description: '{command.checkSourcesDescription}',
      },
      {
        command: 'removePlugin',
        name: '{command.removePluginName}',
        description: '{command.removePluginDescription}',
      },
      {
        command: 'pluginStatus',
        name: '{command.pluginStatusName}',
        description: '{command.pluginStatusDescription}',
      },
    ],
  },
  buildConfig: {
    // isolate-preload.js 由 scripts/build-isolate.mjs 先单独构建到 resources/，
    // 再由 extension-kit 的 cpResources 复制进 dist。若开启 isolate 模式，
    // extension-kit 会并行构建两个产物且共用同一个 outDir（都开 emptyOutDir），
    // 后完成的构建会清空目录并删掉另一产物（CI 上表现为 dist/main.js ENOENT）。
    isIsolateMode: false,
    mainEntry: 'src/main/index.ts',
  },
}

export default config
