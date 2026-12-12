/**
 * SSRF 防护策略（纯函数，无宿主依赖，可单独测试）。
 *
 * 设计依据（见 NOTES.md §0.6）：宿主 request 支持 maxRedirect: 0，
 * 因此调用方可以手动跟随重定向，并在每一跳之前调用 assertSafeUrl 重新校验。
 *
 * 覆盖范围：字面量 IPv4/IPv6（含 WHATWG URL 归一化后的十进制/八进制/十六进制写法）、
 * localhost 及保留域名。**不覆盖 DNS 解析**（运行环境无 dns 模块，见 NOTES.md 已知限制 2）。
 */

import { parseUrl } from './url'

export class SsrfBlockedError extends Error {
  readonly code = 'SSRF_BLOCKED'

  constructor(
    readonly target: string,
    readonly reason: string
  ) {
    super(`Request to "${target}" is blocked by SSRF policy: ${reason}`)
    // 宿主的扩展 vm 里 Error.prototype.name 不可写，直接赋值会抛 TypeError
    try {
      Object.defineProperty(this, 'name', { value: 'SsrfBlockedError', writable: true, configurable: true })
    } catch {
      /* ignore */
    }
  }
}

export interface UrlPolicyOptions {
  /** 允许访问内网/环回地址（默认 false，即默认拒绝） */
  allowPrivateNetwork?: boolean
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])

/** 明确拒绝的保留主机名（大小写不敏感） */
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.google.internal.',
  'instance-data',
  'instance-data.ec2.internal',
])

/** IPv4 私有 / 保留网段 [网络地址, 前缀长度] */
const BLOCKED_V4_RANGES: Array<[string, number]> = [
  ['0.0.0.0', 8], // 本网络
  ['10.0.0.0', 8], // 私有
  ['100.64.0.0', 10], // 运营商级 NAT（含阿里云 100.100.100.200 元数据）
  ['127.0.0.0', 8], // 环回
  ['169.254.0.0', 16], // 链路本地 / 云元数据 169.254.169.254
  ['172.16.0.0', 12], // 私有
  ['192.0.0.0', 24], // IETF 协议分配
  ['192.0.2.0', 24], // 文档
  ['192.88.99.0', 24], // 6to4 中继
  ['192.168.0.0', 16], // 私有
  ['198.18.0.0', 15], // 基准测试
  ['198.51.100.0', 24], // 文档
  ['203.0.113.0', 24], // 文档
  ['224.0.0.0', 4], // 组播
  ['240.0.0.0', 4], // 保留
  ['255.255.255.255', 32], // 广播
]

const v4ToInt = (ip: string): number | null => {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    value = value * 256 + n
  }
  return value >>> 0
}

const intToV4 = (value: number): string =>
  [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join('.')

const rangeToInts = ([base, prefix]: [string, number]): [number, number] => {
  const baseInt = v4ToInt(base) ?? 0
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  // 必须转成无符号：172.16.0.0 这类地址 & 掩码后是负数，直接比较会漏判
  return [(baseInt & mask) >>> 0, mask]
}

const BLOCKED_V4 = BLOCKED_V4_RANGES.map(rangeToInts)

/** 判断一个点分十进制 IPv4 是否落在禁止网段 */
export const isBlockedIPv4 = (ip: string): string | null => {
  const value = v4ToInt(ip)
  if (value == null) return null
  for (let i = 0; i < BLOCKED_V4.length; i++) {
    const [network, mask] = BLOCKED_V4[i]!
    if ((value & mask) >>> 0 === network) return BLOCKED_V4_RANGES[i]![0] + '/' + BLOCKED_V4_RANGES[i]![1]
  }
  return null
}

/** 把 IPv6 展开成 8 个 16 位分组；支持 `::` 压缩与内嵌 IPv4 */
export const expandIPv6 = (input: string): number[] | null => {
  let host = input.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (!host.includes(':')) return null

  // 内嵌 IPv4（::ffff:127.0.0.1）→ 末段改写为两个 16 位分组
  const lastColon = host.lastIndexOf(':')
  const maybeV4 = host.slice(lastColon + 1)
  if (maybeV4.includes('.')) {
    const v4 = v4ToInt(maybeV4)
    if (v4 == null) return null
    host = `${host.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`
  }

  const halves = host.split('::')
  if (halves.length > 2) return null

  const parsePart = (part: string): number[] | null => {
    if (!part) return []
    const out: number[] = []
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null
      out.push(parseInt(g, 16))
    }
    return out
  }

  const head = parsePart(halves[0] ?? '')
  if (!head) return null
  if (halves.length === 1) return head.length === 8 ? head : null

  const rest = parsePart(halves[1] ?? '')
  if (!rest) return null
  const fill = 8 - head.length - rest.length
  if (fill < 1) return null
  return [...head, ...new Array<number>(fill).fill(0), ...rest]
}

const wordsToV4 = (hi: number, lo: number): string => intToV4(((hi << 16) | lo) >>> 0)

/** 判断 IPv6 地址是否属于禁止网段，返回原因或 null */
export const isBlockedIPv6 = (ip: string): string | null => {
  const w = expandIPv6(ip)
  if (!w) return null
  const allZeroExceptLast = w.slice(0, 7).every((n) => n === 0)
  if (allZeroExceptLast && w[7] === 0) return 'unspecified address ::'
  if (allZeroExceptLast && w[7] === 1) return 'loopback ::1'

  const firstFiveZero = w.slice(0, 5).every((n) => n === 0)
  // IPv4 映射 / 兼容
  if (firstFiveZero && (w[5] === 0xffff || w[5] === 0)) return isBlockedIPv4(wordsToV4(w[6]!, w[7]!))

  const first = w[0]!
  if ((first & 0xfe00) === 0xfc00) return 'unique local fc00::/7'
  if ((first & 0xffc0) === 0xfe80) return 'link local fe80::/10'
  if ((first & 0xff00) === 0xff00) return 'multicast ff00::/8'
  if (first === 0x2001 && w[1] === 0x0db8) return 'documentation 2001:db8::/32'
  if (first === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return 'discard 100::/64'
  if (first === 0x2002) return isBlockedIPv4(wordsToV4(w[1]!, w[2]!)) ?? '6to4 2002::/16'
  return null
}

const stripBrackets = (host: string): string =>
  host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host

/**
 * 解析 inet_aton 风格的 IPv4 写法（浏览器/Node 都会接受）：
 * `127.1`、`2130706433`、`0177.0.0.1`、`0x7f.0.0.1` 等。
 * 返回标准点分十进制，无法解析时返回 null。
 */
export const parseLegacyIPv4 = (host: string): string | null => {
  if (!/^[0-9a-fx.]+$/i.test(host) || !/^[0-9]/.test(host)) return null
  const parts = host.split('.')
  if (parts.length > 4 || parts.some((part) => part === '')) return null
  const values: number[] = []
  for (const part of parts) {
    let value: number
    if (/^0x[0-9a-f]+$/i.test(part)) value = parseInt(part.slice(2), 16)
    else if (/^0[0-7]+$/.test(part)) value = parseInt(part.slice(1), 8)
    else if (/^\d+$/.test(part)) value = Number(part)
    else return null
    if (!Number.isFinite(value)) return null
    values.push(value)
  }
  const last = values.pop()!
  const maxLast = 2 ** (8 * (4 - values.length))
  if (values.some((v) => v > 255) || last >= maxLast) return null
  let address = last
  values.forEach((v, index) => {
    address += v * 2 ** (8 * (3 - index))
  })
  return intToV4(address >>> 0)
}

/**
 * 判断主机名是否被禁止访问。
 * @returns 命中时返回原因字符串，未命中返回 null
 */
export const getBlockedHostReason = (hostname: string): string | null => {
  const host = stripBrackets(hostname.trim().toLowerCase())
  if (!host) return 'empty host'
  if (BLOCKED_HOSTNAMES.has(host)) return 'reserved hostname'
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
    return 'reserved hostname suffix'

  if (host.includes(':')) return isBlockedIPv6(host)

  if (/^[0-9a-fx.]+$/i.test(host) && /^[0-9]/.test(host)) {
    const normalized = parseLegacyIPv4(host)
    if (normalized) {
      const range = isBlockedIPv4(normalized)
      return range ? `private/reserved IPv4 range ${range}` : null
    }
  }
  return null
}

/**
 * 校验 URL 是否允许访问，返回归一化后的 href。
 * @throws SsrfBlockedError
 */
export const assertSafeUrl = (rawUrl: string, options: UrlPolicyOptions = {}): string => {
  const url = parseUrl(rawUrl)
  if (!url) throw new SsrfBlockedError(String(rawUrl), 'invalid URL')
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new SsrfBlockedError(rawUrl, `protocol not allowed: ${url.protocol}`)
  }
  if (url.username || url.password) {
    throw new SsrfBlockedError(rawUrl, 'credentials in URL are not allowed')
  }
  if (!options.allowPrivateNetwork) {
    const reason = getBlockedHostReason(url.hostname)
    if (reason) throw new SsrfBlockedError(rawUrl, reason)
  }
  return url.href
}

/** 判断某个 URL 是否会被拦截（不抛异常） */
export const isUrlBlocked = (rawUrl: string, options: UrlPolicyOptions = {}): boolean => {
  try {
    assertSafeUrl(rawUrl, options)
    return false
  } catch {
    return true
  }
}
