/**
 * 从 MusicFree 插件源码里静态提取展示信息。
 *
 * 协议要求插件导出对象并声明 `platform`，绝大多数插件以对象字面量声明，
 * 正则可覆盖常见写法；真正权威的信息在插件加载后由隔离侧的 `info` 回传
 * （见 main/pluginRuntime.ts）。
 */

const pickString = (code: string, key: string): string => {
  const rxp = new RegExp(`(?:^|[\\s,{])${key}\\s*:\\s*['"\`]([^'"\`]{1,120})['"\`]`, 'm')
  return rxp.exec(code)?.[1]?.trim() ?? ''
}

export interface PluginIntroLite {
  platform: string
  version: string
  author: string
  srcUrl: string
}

export const truncate = (value: string, max: number): string =>
  value.length > max ? `${value.substring(0, max)}...` : value

export const parseIntro = (code: string): PluginIntroLite => ({
  platform: truncate(pickString(code, 'platform'), 64),
  version: truncate(pickString(code, 'version'), 32),
  author: truncate(pickString(code, 'author'), 56),
  srcUrl: pickString(code, 'srcUrl'),
})
