/**
 * 主进程侧的 HTTP 请求：把宿主 `request` 作为传输层接到共享的 SSRF 策略上
 * （`src/shared/httpPolicy.ts` 是唯一实现，测试也复用同一份逻辑）。
 */

import { requestWithPolicy, type TransportResponse } from '../shared/httpPolicy'
import type { HostRequestParams, HostResponse } from '../shared/types'
import { log, request, zlib, iconv } from './host'

export interface SafeRequestOptions extends HostRequestParams {
  allowPrivateNetwork?: boolean
}

const pickHeader = (
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string | undefined => {
  if (!headers) return undefined
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue
    return Array.isArray(value) ? value[0] : (value ?? undefined)
  }
  return undefined
}

/**
 * 宿主的 request 基于 undici，`body.text()` 不会解 content-encoding：
 * 压缩响应会被按 UTF-8 解码成乱码，插件的 JSON.parse 随之失败。
 * 因此用 `needRaw` 拿原始字节，在这里按响应头自行解压后再交给上层。
 *
 * 注意：扩展主进程运行在 vm 上下文里，宿主的字节数组来自另一个 realm，
 * `instanceof Uint8Array` 会为 false，必须用 `ArrayBuffer.isView` 判断；
 * 同时 vm 里没有 TextDecoder，文本解码交给宿主 `api.utils.iconv`。
 */
const decodeBody = async (
  raw: unknown,
  headers: Record<string, string | string[] | undefined>
): Promise<unknown> => {
  if (!ArrayBuffer.isView(raw)) return raw
  let bytes = raw as Uint8Array
  const encoding = pickHeader(headers, 'content-encoding')?.toLowerCase() ?? ''
  // 多段编码按声明顺序的逆序解
  const encodings = encoding
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .reverse()
  for (const item of encodings) {
    try {
      if (item === 'gzip' || item === 'x-gzip') bytes = await zlib.gunzip(bytes)
      else if (item === 'deflate') bytes = await zlib.inflate(bytes)
      else break
    } catch {
      // 解压失败保留原始字节，避免掩盖可诊断的错误
      break
    }
  }
  return iconv.decode(bytes, 'utf-8')
}

export const safeRequest = async (options: SafeRequestOptions): Promise<HostResponse> => {
  return requestWithPolicy(options, {
    async transport(url, opts): Promise<TransportResponse> {
      const response = await request(url, {
        method: opts.method as AnyListen_API.RequestOptions['method'],
        headers: opts.headers,
        timeout: opts.timeout,
        json: opts.json as Record<string, unknown> | unknown[] | undefined,
        text: opts.text,
        form: opts.form,
        // 关键：不让宿主自动跟随，重定向由策略层逐跳校验
        maxRedirect: 0,
        // 拿原始字节自行解压（宿主 body.text() 不解 content-encoding）
        needRaw: true,
      })
      return {
        statusCode: response.statusCode,
        headers: response.headers,
        body:
          response.raw != null ? await decodeBody(response.raw, response.headers) : response.body,
        history: response.history,
      }
    },
    onRedirect(from, to, status) {
      log.debug(`[musicfree] redirect ${status}: ${from} -> ${to}`)
    },
  })
}
