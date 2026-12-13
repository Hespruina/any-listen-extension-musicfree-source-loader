/**
 * MusicFree 插件的沙箱宿主环境（运行在宿主创建的 vm 隔离上下文中）。
 *
 * 职责：
 * 1. 安装 `module` / `exports` / `require`（白名单模块，其余一律拒绝）；
 * 2. 补齐 vm 上下文缺失的 Web/Node 全局（Buffer/URL/atob/TextEncoder…）；
 * 3. 注入 MusicFree 协议要求的 `env`；
 * 4. 屏蔽动态代码执行（宿主已设 codeGeneration.strings=false，这里再做一层）；
 * 5. 把 console 输出经 RPC 送到宿主日志。
 */

import * as cheerioNamespace from 'cheerio'
import CryptoJSImport from 'crypto-js'
import dayjsImport from 'dayjs'
import bigIntImport from 'big-integer'
import * as heNamespace from 'he'
import * as qsNamespace from 'qs'

import { createAxios, type AxiosInstance } from './axios'
import { installCoreGlobals } from './globals'
import {
  base64Decode,
  base64Encode,
  utf8Decode,
  utf8Encode,
} from './compat'

type HostCall = (method: string, params: unknown, timeout: number) => Promise<unknown>

export interface SandboxOptions {
  allowPrivateNetwork: boolean
  requestTimeout: number
  callHost: HostCall
}

interface SandboxState {
  module: { exports: Record<string, unknown> }
  axios: AxiosInstance
  installed: boolean
}

const state: SandboxState = {
  module: { exports: {} },
  axios: null as unknown as AxiosInstance,
  installed: false,
}

/**
 * 允许被 require 的模块；键即模块名。
 *
 * 与 MusicFree 官方沙箱对齐（官方注入的依赖名：axios、cheerio、crypto-js、
 * dayjs、big-integer、qs、he、webdav）。真实插件确实会用到 `he`（HTML 实体解码），
 * 缺它会导致插件在初始化阶段直接抛 `Cannot find module 'he'`。
 */
const buildModules = (axios: AxiosInstance): Record<string, unknown> => {
  // TS 编译产物常用 `require("axios").default`，兼容层必须自挂 default，否则
  // 插件侧 `axios_1.default.get` 会因 default 为 undefined 而报错。
  const axiosModule = axios as AxiosInstance & { default?: AxiosInstance }
  axiosModule.default = axiosModule

  const cheerio = Object.assign({}, cheerioNamespace) as Record<string, unknown>
  cheerio.default = cheerio

  const cryptoJs = CryptoJSImport as unknown as Record<string, unknown>
  cryptoJs.default = CryptoJSImport

  const he = Object.assign({}, heNamespace) as Record<string, unknown>
  he.default = he

  const qs = Object.assign({}, qsNamespace) as Record<string, unknown>
  qs.default = qs

  const dayjs = dayjsImport as unknown as Record<string, unknown>
  dayjs.default = dayjsImport

  const bigInt = bigIntImport as unknown as Record<string, unknown>
  bigInt.default = bigIntImport

  // webdav 依赖 node-fetch 与原生 http，无法在宿主 vm 里安全运行（请求必须走宿主管控）。
  // 保留同名模块，避免 require 阶段直接失败，调用时给出明确原因。
  const webdav = {
    createClient: () => {
      throw new Error(
        'webdav client is not available in the AnyListen sandbox: HTTP must go through the host proxy'
      )
    },
  }

  return {
    axios: axiosModule,
    cheerio,
    'crypto-js': cryptoJs,
    he,
    qs,
    dayjs,
    'big-integer': bigInt,
    webdav,
  }
}

const MODULE_HINT = 'axios, cheerio, crypto-js, he, qs, dayjs, big-integer, webdav'


const createRequire = (modules: Record<string, unknown>) => {
  const requireFn = (name: string): unknown => {
    if (typeof name !== 'string') throw new TypeError('Module name must be a string')
    const key = name.startsWith('node:') ? name.slice(5) : name
    if (Object.prototype.hasOwnProperty.call(modules, key)) return modules[key]
    // 明确拒绝：包括 fs / child_process / net / vm 等 Node 内置
    const error = new Error(
      `Cannot find module '${name}'. The MusicFree sandbox only provides: ${MODULE_HINT}`
    ) as Error & { code?: string }
    error.code = 'MODULE_NOT_ALLOWED'
    throw error
  }
  Object.defineProperty(requireFn, 'resolve', {
    value: (name: string) => name,
    enumerable: false,
  })
  return requireFn
}

const createConsole = (callHost: HostCall) => {
  let budget = 200
  const emit = (level: string, args: unknown[]): void => {
    if (budget <= 0) return
    budget--
    const message = args
      .map((arg) => {
        if (typeof arg === 'string') return arg
        try {
          return JSON.stringify(arg)
        } catch {
          return String(arg)
        }
      })
      .join(' ')
      .slice(0, 2_000)
    void callHost('log', { level, message }, 5_000).catch(() => {})
  }
  return {
    log: (...args: unknown[]) => emit('info', args),
    info: (...args: unknown[]) => emit('info', args),
    debug: (...args: unknown[]) => emit('debug', args),
    warn: (...args: unknown[]) => emit('warn', args),
    error: (...args: unknown[]) => emit('error', args),
    trace: (...args: unknown[]) => emit('debug', args),
    group: (...args: unknown[]) => emit('info', args),
    groupEnd: () => {},
    time: () => {},
    timeEnd: () => {},
    assert: (condition: unknown, ...args: unknown[]) => {
      if (!condition) emit('error', ['Assertion failed:', ...args])
    },
  }
}

/** 关闭动态代码执行（宿主已禁，这里是第二道闸） */
const hardenDynamicCode = (context: Record<string, unknown>): void => {
  try {
    context.eval = () => {
      throw new Error('eval is not available in the MusicFree sandbox')
    }
  } catch {
    /* ignore */
  }
  try {
    const FunctionCtor = (globalThis as unknown as { Function: FunctionConstructor }).Function
    const blocked = new Proxy(FunctionCtor, {
      apply() {
        throw new Error('Dynamic code execution is not allowed in the MusicFree sandbox')
      },
      construct() {
        throw new Error('Dynamic code execution is not allowed in the MusicFree sandbox')
      },
    })
    context.Function = blocked
    Object.defineProperty(FunctionCtor.prototype, 'constructor', {
      value: blocked,
      writable: false,
      configurable: false,
      enumerable: false,
    })
  } catch {
    /* ignore */
  }
}

const installGlobals = (options: SandboxOptions): void => {
  const target = globalThis as unknown as Record<string, unknown>
  installCoreGlobals()
  const modules = buildModules(state.axios)
  const requireFn = createRequire(modules)

  state.module = { exports: {} }
  target.module = state.module
  target.exports = state.module.exports
  target.require = requireFn
  target.__musicfreeRequire = requireFn

  target.__mfBase64 = { decode: base64Decode, encode: base64Encode, utf8Decode, utf8Encode }

  // MusicFree 协议注入的 env
  target.env = {
    getUserVariables: () => ({}),
    capabilities: { structuredLyric: false },
  }

  target.console = createConsole(options.callHost)

  Object.freeze(modules)
  Object.freeze(requireFn)
  Object.freeze(target.env)

  hardenDynamicCode(target)
}

export const installSandbox = (options: SandboxOptions): void => {
  state.axios = createAxios({
    callHost: options.callHost,
    allowPrivateNetwork: options.allowPrivateNetwork,
    defaultTimeout: options.requestTimeout,
    maxTimeout: 10_000,
  })
  installGlobals(options)
  state.installed = true
}

export const isSandboxInstalled = (): boolean => state.installed

export const getPluginExports = (): Record<string, unknown> => {
  const exported = state.module.exports as unknown
  if (!exported || typeof exported !== 'object') return {}
  const record = exported as Record<string, unknown>
  // 兼容打包成 ESM 形态的插件：真正的方法挂在 exports.default 上
  if (typeof record.search !== 'function') {
    const fallback = record.default
    if (fallback && typeof fallback === 'object' && typeof (fallback as Record<string, unknown>).search === 'function') {
      return fallback as Record<string, unknown>
    }
  }
  return record
}
