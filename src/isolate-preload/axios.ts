/**
 * axios 兼容层（MusicFree 插件的唯一网络出口）。
 *
 * 所有请求最终经 RPC 交给主进程，由主进程执行 `safeRequest`（SSRF 逐跳校验）。
 * 本文件内的 `assertSafeUrl` 只用于快速失败与更清晰的报错，**不是安全边界**。
 */

import { assertSafeUrl } from '../shared/ssrf'
import type { HostRequestParams, HostResponse } from '../shared/types'

type HostCall = (method: string, params: unknown, timeout: number) => Promise<unknown>

export interface AxiosConfig {
  url?: string
  method?: string
  baseURL?: string
  headers?: Record<string, unknown>
  params?: Record<string, unknown> | string
  data?: unknown
  timeout?: number
  responseType?: 'json' | 'text' | 'arraybuffer' | 'blob' | 'stream'
  validateStatus?: (status: number) => boolean
  paramsSerializer?: (params: Record<string, unknown>) => string
  [key: string]: unknown
}

export interface NormalizedResponse {
  data: unknown
  status: number
  statusText: string
  headers: Record<string, string>
  config: AxiosConfig
  request: Record<string, unknown>
}

export interface AxiosErrorLike extends Error {
  isAxiosError: true
  code?: string
  config?: AxiosConfig
  response?: NormalizedResponse
}

const DEFAULT_HEADERS: Record<string, string> = {
  Accept: 'application/json, text/plain, */*',
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype

const isUrlSearchParams = (value: unknown): value is { toString(): string } => {
  if (!value || typeof value !== 'object') return false
  const globalCtor = (globalThis as unknown as Record<string, unknown>).URLSearchParams
  if (typeof globalCtor === 'function' && value instanceof (globalCtor as new () => unknown)) return true
  const candidate = value as { append?: unknown; getAll?: unknown }
  return typeof candidate.append === 'function' && typeof candidate.getAll === 'function'
}

const serializeParams = (params: Record<string, unknown>): string => {
  const parts: string[] = []
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue
    if (Array.isArray(value)) {
      for (const item of value) parts.push(`${encodeURIComponent(key)}[]=${encodeURIComponent(String(item))}`)
      continue
    }
    if (typeof value === 'object') {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(JSON.stringify(value))}`)
      continue
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  }
  return parts.join('&')
}

const joinUrl = (baseURL: string | undefined, url: string): string => {
  if (!baseURL) return url
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url
  return `${baseURL.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`
}

const makeError = (
  message: string,
  config: AxiosConfig,
  code: string,
  response?: NormalizedResponse
): AxiosErrorLike => {
  const error = new Error(message) as AxiosErrorLike
  error.isAxiosError = true
  error.code = code
  error.config = config
  if (response) error.response = response
  return error
}

export interface AxiosFactoryOptions {
  callHost: HostCall
  allowPrivateNetwork: boolean
  defaultTimeout: number
  maxTimeout: number
}

type InterceptorHandler = { fulfilled?: (value: any) => any; rejected?: (error: any) => any }

class InterceptorManager {
  private readonly handlers: Array<InterceptorHandler | null> = []

  use(fulfilled?: (value: any) => any, rejected?: (error: any) => any): number {
    this.handlers.push({ fulfilled, rejected })
    return this.handlers.length - 1
  }

  eject(id: number): void {
    if (this.handlers[id]) this.handlers[id] = null
  }

  list(): InterceptorHandler[] {
    return this.handlers.filter((item): item is InterceptorHandler => item != null)
  }
}

export const createAxios = (options: AxiosFactoryOptions) => {
  const { callHost, allowPrivateNetwork, defaultTimeout, maxTimeout } = options

  const state = {
    defaults: {
      headers: { ...DEFAULT_HEADERS } as Record<string, string>,
      timeout: defaultTimeout,
    } as AxiosConfig,
    interceptors: {
      request: new InterceptorManager(),
      response: new InterceptorManager(),
    },
  }

  const request = async (rawConfig: AxiosConfig | string, extra?: AxiosConfig): Promise<NormalizedResponse> => {
    const initial: AxiosConfig = typeof rawConfig === 'string' ? { ...(extra ?? {}), url: rawConfig } : { ...rawConfig }
    const method = String(initial.method || 'GET').toUpperCase()
    const timeout = Math.min(Math.max(Number(initial.timeout) || defaultTimeout, 300), maxTimeout)

    let config: AxiosConfig = initial
    // 与 axios 一致：请求拦截器可以改写 config
    for (const interceptor of state.interceptors.request.list()) {
      if (interceptor.fulfilled) config = await interceptor.fulfilled(config)
    }

    const base = (config.baseURL ?? state.defaults.baseURL) as string | undefined
    let url = joinUrl(base, String(config.url ?? ''))
    const params = config.params
    if (params) {
      const query =
        typeof params === 'string'
          ? params
          : config.paramsSerializer && isPlainObject(params)
            ? config.paramsSerializer(params)
            : isPlainObject(params)
              ? serializeParams(params)
              : ''
      if (query) url += (url.includes('?') ? '&' : '?') + query
    }

    url = assertSafeUrl(url, { allowPrivateNetwork })

    const headers: Record<string, string> = { ...DEFAULT_HEADERS }
    const defaultHeaders = (state.defaults.headers ?? {}) as Record<string, unknown>
    for (const [key, value] of Object.entries({ ...defaultHeaders, ...(config.headers ?? {}) })) {
      if (value == null) continue
      headers[key] = String(value)
    }

    // 宿主的 undici 请求不会解压 content-encoding 响应体，压缩数据会被按 UTF-8 解码成乱码，
    // 插件侧 JSON.parse 随之失败（如 bilibili 搜索报 reading 'result'）。
    // 主进程侧已改为拿原始字节自行解压；这里再剔除压缩协商，减少对解压路径的依赖，
    // 也让不支持 needRaw 的旧宿主同样能拿到明文。
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'accept-encoding') delete headers[key]
    }

    const body = config.data
    const hostParams: HostRequestParams = { url, method, headers, timeout }
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (typeof body === 'string') {
        hostParams.text = body
        headers['Content-Type'] ??= 'application/x-www-form-urlencoded'
      } else if (isUrlSearchParams(body)) {
        hostParams.text = body.toString()
        headers['Content-Type'] ??= 'application/x-www-form-urlencoded'
      } else if (ArrayBuffer.isView(body)) {
        throw makeError('Binary request body is not supported in the MusicFree sandbox', config, 'ERR_NOT_SUPPORTED')
      } else {
        hostParams.json = body
        headers['Content-Type'] ??= 'application/json'
      }
    }

    const response = (await callHost('request', hostParams, timeout + 5_000)) as HostResponse
    const responseHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(response.headers ?? {})) {
      if (value == null) continue
      responseHeaders[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
    }

    let data = response.body
    if (typeof data === 'string' && config.responseType !== 'text') {
      const trimmed = data.trim()
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          data = JSON.parse(trimmed)
        } catch {
          /* 保持原始字符串 */
        }
      }
    }

    const result: NormalizedResponse = {
      data,
      status: response.statusCode,
      statusText: '',
      headers: responseHeaders,
      config,
      request: {},
    }

    const validateStatus = config.validateStatus ?? ((status: number) => status >= 200 && status < 300)
    if (!validateStatus(response.statusCode)) {
      throw makeError(
        `Request failed with status code ${response.statusCode}`,
        config,
        response.statusCode >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST',
        result
      )
    }

    let finalResponse = result
    for (const interceptor of state.interceptors.response.list()) {
      if (interceptor.fulfilled) finalResponse = await interceptor.fulfilled(finalResponse)
    }
    return finalResponse
  }

  const instance: Record<string, any> = {
    defaults: state.defaults,
    interceptors: state.interceptors,
    request,
    get: (url: string, config?: AxiosConfig) => request({ ...(config ?? {}), url, method: 'GET' }),
    delete: (url: string, config?: AxiosConfig) => request({ ...(config ?? {}), url, method: 'DELETE' }),
    head: (url: string, config?: AxiosConfig) => request({ ...(config ?? {}), url, method: 'HEAD' }),
    options: (url: string, config?: AxiosConfig) => request({ ...(config ?? {}), url, method: 'OPTIONS' }),
    post: (url: string, data?: unknown, config?: AxiosConfig) => request({ ...(config ?? {}), url, data, method: 'POST' }),
    put: (url: string, data?: unknown, config?: AxiosConfig) => request({ ...(config ?? {}), url, data, method: 'PUT' }),
    patch: (url: string, data?: unknown, config?: AxiosConfig) =>
      request({ ...(config ?? {}), url, data, method: 'PATCH' }),
    all: (promises: Array<Promise<unknown>>) => Promise.all(promises),
    spread: (callback: (...args: unknown[]) => unknown) => (values: unknown[]) => callback(...values),
    isAxiosError: (value: unknown): value is AxiosErrorLike => !!(value as AxiosErrorLike | null)?.isAxiosError,
    create: (config?: AxiosConfig) => {
      const child = createAxios(options)
      child.defaults = { ...child.defaults, ...(config ?? {}) }
      return child
    },
  }

  // axios 本身可作为函数调用：axios(config) / axios(url, config)
  const axios = ((config: AxiosConfig | string, extra?: AxiosConfig) => request(config, extra)) as unknown as Record<
    string,
    any
  >
  for (const key of Object.keys(instance)) axios[key] = instance[key]
  return axios as typeof instance & {
    (config: AxiosConfig | string, extra?: AxiosConfig): Promise<NormalizedResponse>
  }
}

export type AxiosInstance = ReturnType<typeof createAxios>
