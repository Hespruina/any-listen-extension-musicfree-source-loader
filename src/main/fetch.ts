/** 带 SSRF 策略的文本下载（订阅 JSON / 插件脚本） */

import { CONFIG_KEYS, SUBSCRIPTION_TIMEOUT } from '../shared/constants'
import { toTextBody } from '../shared/httpPolicy'
import { assertSafeUrl } from '../shared/ssrf'
import { configuration, t } from './host'
import { safeRequest } from './safeRequest'

export const getAllowPrivateNetwork = async (): Promise<boolean> => {
  const [value] = await configuration.getConfigs<[boolean]>([CONFIG_KEYS.allowPrivateNetwork])
  return value === true
}

export interface FetchTextOptions {
  timeout?: number
  allowPrivateNetwork?: boolean
  headers?: Record<string, string>
  /** 文本体积上限（字符数近似字节），默认 2 MiB */
  maxChars?: number
}

const DEFAULT_MAX_CHARS = 2 * 1024 * 1024

export const fetchText = async (rawUrl: string, options: FetchTextOptions = {}): Promise<string> => {
  const allowPrivateNetwork = options.allowPrivateNetwork === true
  const url = assertSafeUrl(rawUrl, { allowPrivateNetwork })
  const response = await safeRequest({
    url,
    method: 'GET',
    headers: {
      accept: '*/*',
      'user-agent': 'AnyListen-MusicFreeLoader/1.1',
      ...(options.headers ?? {}),
    },
    timeout: options.timeout ?? SUBSCRIPTION_TIMEOUT,
    allowPrivateNetwork,
  })

  if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(t('error.remoteStatus', { status: String(response.statusCode ?? 0) }))
  }

  // 宿主 request 会把 content-type: application/json 的响应直接 JSON.parse 成对象，
  // 订阅地址若以 .json 结尾就会走到这里（例：https://moro.cn.mt/plugins/index.json）。
  const text = toTextBody(response.body as unknown)
  if (text == null) throw new Error(t('error.invalidRemoteText'))

  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  if (text.length > maxChars) {
    throw new Error(t('error.responseTooLarge', { size: Math.round(text.length / 1024) }))
  }
  return text
}
