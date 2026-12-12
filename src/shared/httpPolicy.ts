/**
 * 带 SSRF 防护的 HTTP 请求流程（与传输层无关，便于在 AnyListen 之外直接测试）。
 *
 * 事实依据（NOTES.md §0.6）：宿主 request 在 `maxRedirect: 0` 时不安装 redirect interceptor，
 * 直接返回 3xx 响应。因此这里手动跟随重定向，并在**每一跳之前**重新校验目标地址。
 *
 * 生产环境的 transport 是宿主 `request`；测试环境的 transport 是 node:http(s)。
 */

import { SsrfBlockedError, assertSafeUrl } from './ssrf'
import { resolveUrlString } from './url'
import type { HostRequestParams, HostResponse } from './types'

export const MAX_REDIRECTS = 5
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

export interface TransportResponse {
  statusCode?: number
  headers: Record<string, string | string[] | undefined>
  body: unknown
  /** 宿主返回的重定向链路（宿主若自动跟随，这里会有中间地址） */
  history?: string[]
}

export type Transport = (
  url: string,
  options: {
    method: string
    headers?: Record<string, string | string[]>
    timeout?: number
    json?: Record<string, unknown> | unknown[]
    text?: string
    form?: Record<string, string | number | null | undefined | boolean>
    maxRedirect: 0
  }
) => Promise<TransportResponse>

const pickHeader = (headers: Record<string, string | string[] | undefined>, name: string): string | undefined => {
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue
    if (Array.isArray(value)) return value[0]
    return value
  }
  return undefined
}

const bodySize = (body: unknown): number => {
  if (body == null) return 0
  if (typeof body === 'string') return body.length
  if (body instanceof Uint8Array) return body.byteLength
  try {
    return JSON.stringify(body)?.length ?? 0
  } catch {
    return 0
  }
}

export interface PolicyOptions extends HostRequestParams {
  allowPrivateNetwork?: boolean
}

export interface PolicyDeps {
  transport: Transport
  /** 可选：记录跳转，便于宿主日志 */
  onRedirect?: (from: string, to: string, status: number) => void
}

export const requestWithPolicy = async (
  options: PolicyOptions,
  deps: PolicyDeps
): Promise<HostResponse> => {
  const allowPrivateNetwork = options.allowPrivateNetwork === true
  const policy = { allowPrivateNetwork }

  let currentUrl = assertSafeUrl(options.url, policy)
  let method = (options.method || 'GET').toUpperCase()
  let json = options.json as Record<string, unknown> | unknown[] | undefined
  let text = options.text
  let form = options.form
  const history: string[] = []

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await deps.transport(currentUrl, {
      method,
      headers: options.headers,
      timeout: options.timeout,
      json,
      text,
      form,
      maxRedirect: 0,
    })

    for (const url of response.history ?? []) {
      // 防御性校验：万一传输层仍然自动跟随了重定向，链路上的目标也必须合法
      assertSafeUrl(url, policy)
    }

    const statusCode = response.statusCode ?? 0
    const location = pickHeader(response.headers, 'location')
    if (REDIRECT_STATUS.has(statusCode) && location) {
      if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (limit ${MAX_REDIRECTS})`)
      const nextUrl = assertSafeUrl(resolveUrlString(location, currentUrl), policy)
      deps.onRedirect?.(currentUrl, nextUrl, statusCode)
      history.push(currentUrl)
      currentUrl = nextUrl
      if (statusCode === 303 || ((statusCode === 301 || statusCode === 302) && method !== 'GET' && method !== 'HEAD')) {
        method = 'GET'
        json = undefined
        text = undefined
        form = undefined
      }
      continue
    }

    const size = bodySize(response.body)
    if (size > MAX_RESPONSE_BYTES) {
      throw new Error(`Response body too large: ${size} bytes (limit ${MAX_RESPONSE_BYTES})`)
    }

    return {
      statusCode,
      headers: response.headers,
      body: response.body,
      finalUrl: currentUrl,
      history: [...history, currentUrl],
    }
  }

  throw new Error(`Too many redirects (limit ${MAX_REDIRECTS})`)
}

export const isSsrfError = (error: unknown): error is SsrfBlockedError => error instanceof SsrfBlockedError

/**
 * 把宿主 request 的响应体归一化成文本。
 *
 * 事实：宿主在 `content-type: application/json`（或无 content-type 且可 JSON.parse）时会
 * 直接把 body 解析成对象（packages/shared/nodejs/request.ts），因此订阅地址若以 .json 结尾
 * 拿到的就是对象而不是字符串。二进制（Buffer/Uint8Array）不做文本化。
 *
 * @returns 文本；无法当文本处理时返回 null
 */
export const toTextBody = (body: unknown): string | null => {
  if (typeof body === 'string') return body
  if (body == null) return null
  if (typeof body !== 'object') return null
  if (Array.isArray(body)) return JSON.stringify(body)
  if (typeof (body as { byteLength?: unknown }).byteLength === 'number') return null
  try {
    return JSON.stringify(body)
  } catch {
    return null
  }
}
