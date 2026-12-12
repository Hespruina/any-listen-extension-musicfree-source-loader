/**
 * 核心全局安装（可重复调用）。
 *
 * 为什么单独一层：cheerio / crypto-js 在**模块初始化阶段**就会用到 `Buffer` / `atob`
 * （实测：cheerio 的 `decodeBase64` 在 bundle 求值时即执行）。因此这些全局必须在
 * 任何第三方模块被 import 之前装好 —— 见 `prelude.ts`。
 */

import {
  BufferPoly,
  TextDecoderPoly,
  TextEncoderPoly,
  URLPoly,
  URLSearchParamsPoly,
  atobPoly,
  btoaPoly,
} from './compat'

export const installCoreGlobals = (): void => {
  const target = globalThis as unknown as Record<string, unknown>
  const define = (name: string, value: unknown): void => {
    if (typeof target[name] === 'undefined') target[name] = value
  }
  define('Buffer', BufferPoly)
  define('atob', atobPoly)
  define('btoa', btoaPoly)
  define('TextEncoder', TextEncoderPoly)
  define('TextDecoder', TextDecoderPoly)
  define('URL', URLPoly)
  define('URLSearchParams', URLSearchParamsPoly)
}
