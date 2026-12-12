/**
 * 主进程侧的 HTTP 请求：把宿主 `request` 作为传输层接到共享的 SSRF 策略上
 * （`src/shared/httpPolicy.ts` 是唯一实现，测试也复用同一份逻辑）。
 */

import { requestWithPolicy, type TransportResponse } from '../shared/httpPolicy'
import type { HostRequestParams, HostResponse } from '../shared/types'
import { log, request } from './host'

export interface SafeRequestOptions extends HostRequestParams {
  allowPrivateNetwork?: boolean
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
      })
      return {
        statusCode: response.statusCode,
        headers: response.headers,
        body: response.body,
        history: response.history,
      }
    },
    onRedirect(from, to, status) {
      log.debug(`[musicfree] redirect ${status}: ${from} -> ${to}`)
    },
  })
}
