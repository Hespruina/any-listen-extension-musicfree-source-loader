/**
 * 最小 URL / URLSearchParams 实现。
 *
 * 为什么不用全局 `URL`：AnyListen 的扩展主进程与隔离上下文都跑在 `vm.createContext` 里，
 * 实测 `typeof URL === 'undefined'`（2026-12-12 实测，见 NOTES.md §0.8）。
 * 因此 URL 解析必须自带实现，且主进程与隔离上下文共用同一份。
 */

const URL_RXP = /^([a-zA-Z][a-zA-Z0-9+.-]*:)(\/\/[^/?#]*)?([^?#]*)(\?[^#]*)?(#.*)?$/

const splitSuffix = (input: string): [string, string] => {
  const index = input.search(/[?#]/)
  return index < 0 ? [input, ''] : [input.slice(0, index), input.slice(index)]
}

/** 归一化点段（真实订阅里常见 `./sub/x.js`、`../dist/x.js`） */
const normalizePath = (path: string): string => {
  const leading = path.startsWith('/')
  const trailing = path.endsWith('/')
  const stack: string[] = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      stack.pop()
      continue
    }
    stack.push(part)
  }
  const joined = stack.join('/')
  return `${leading ? '/' : ''}${joined}${trailing && joined ? '/' : ''}`
}

const removeDotSegments = (input: string): string => {
  const [path, suffix] = splitSuffix(input)
  return `${normalizePath(path)}${suffix}`
}

export const resolveUrlString = (input: string, base: string): string => {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)) return input
  const baseMatch = URL_RXP.exec(base)
  if (!baseMatch) return input
  const origin = `${baseMatch[1]}${baseMatch[2] ?? ''}`
  if (input.startsWith('//')) return `${baseMatch[1]}${input}`
  if (input.startsWith('/')) return `${origin}${removeDotSegments(input)}`
  if (input.startsWith('?')) return `${origin}${baseMatch[3] || '/'}${input}`
  if (input.startsWith('#')) return `${origin}${baseMatch[3] || '/'}${baseMatch[4] ?? ''}${input}`
  const basePath = baseMatch[3] || '/'
  const dir = basePath.slice(0, basePath.lastIndexOf('/') + 1)
  return `${origin}${removeDotSegments(`${dir}${input}`)}`
}

/** 宽容解码：真实 URL 解析器不会因非法百分号序列（如插件写的 `?%s`）报错 */
const safeDecode = (value: string): string => {
  const text = value.replace(/\+/g, ' ')
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

export class URLSearchParamsPoly {
  private readonly items: Array<[string, string]> = []

  constructor(init?: string | Record<string, string> | Array<[string, string]>) {
    if (typeof init === 'string') {
      const text = init.startsWith('?') ? init.slice(1) : init
      if (!text) return
      for (const pair of text.split('&')) {
        if (!pair) continue
        const index = pair.indexOf('=')
        const key = index < 0 ? pair : pair.slice(0, index)
        const value = index < 0 ? '' : pair.slice(index + 1)
        this.items.push([safeDecode(key), safeDecode(value)])
      }
    } else if (Array.isArray(init)) {
      for (const [k, v] of init) this.items.push([String(k), String(v)])
    } else if (init && typeof init === 'object') {
      for (const [k, v] of Object.entries(init)) this.items.push([k, String(v)])
    }
  }

  append(key: string, value: string): void {
    this.items.push([String(key), String(value)])
  }

  delete(key: string): void {
    for (let i = this.items.length - 1; i >= 0; i--) if (this.items[i]![0] === key) this.items.splice(i, 1)
  }

  get(key: string): string | null {
    return this.items.find(([k]) => k === key)?.[1] ?? null
  }

  getAll(key: string): string[] {
    return this.items.filter(([k]) => k === key).map(([, v]) => v)
  }

  has(key: string): boolean {
    return this.items.some(([k]) => k === key)
  }

  set(key: string, value: string): void {
    const index = this.items.findIndex(([k]) => k === key)
    if (index < 0) this.items.push([String(key), String(value)])
    else this.items[index] = [String(key), String(value)]
  }

  forEach(callback: (value: string, key: string) => void): void {
    for (const [k, v] of this.items) callback(v, k)
  }

  keys(): string[] {
    return this.items.map(([k]) => k)
  }

  values(): string[] {
    return this.items.map(([, v]) => v)
  }

  entries(): Array<[string, string]> {
    return [...this.items]
  }

  [Symbol.iterator](): Iterator<[string, string]> {
    return this.items[Symbol.iterator]()
  }

  toString(): string {
    return this.items.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  }
}

export class URLPoly {
  protocol = ''
  username = ''
  password = ''
  host = ''
  hostname = ''
  port = ''
  pathname = ''
  search = ''
  hash = ''
  readonly searchParams: URLSearchParamsPoly

  constructor(input: string, base?: string | URLPoly) {
    const resolved = base
      ? resolveUrlString(String(input), typeof base === 'string' ? base : base.href)
      : String(input)
    const match = URL_RXP.exec(resolved)
    if (!match) throw new TypeError(`Invalid URL: ${input}`)
    this.protocol = match[1]!.toLowerCase()
    const authority = match[2] ?? ''
    this.pathname = match[3] || '/'
    this.search = match[4] ?? ''
    this.hash = match[5] ?? ''

    if (authority) {
      let hostPart = authority.slice(2)
      const at = hostPart.lastIndexOf('@')
      if (at >= 0) {
        const userInfo = hostPart.slice(0, at)
        hostPart = hostPart.slice(at + 1)
        const colon = userInfo.indexOf(':')
        this.username = colon < 0 ? userInfo : userInfo.slice(0, colon)
        this.password = colon < 0 ? '' : userInfo.slice(colon + 1)
      }
      // IPv6 字面量：[::1]:8080
      if (hostPart.startsWith('[')) {
        const end = hostPart.indexOf(']')
        if (end > 0) {
          this.hostname = hostPart.slice(0, end + 1)
          const rest = hostPart.slice(end + 1)
          this.port = rest.startsWith(':') ? rest.slice(1) : ''
          this.host = hostPart
        } else {
          this.hostname = hostPart
          this.host = hostPart
        }
      } else {
        const portMatch = /:(\d+)$/.exec(hostPart)
        this.port = portMatch ? portMatch[1]! : ''
        this.hostname = portMatch ? hostPart.slice(0, -portMatch[0].length) : hostPart
        this.host = hostPart
      }
    }
    this.searchParams = new URLSearchParamsPoly(this.search)
  }

  get origin(): string {
    return this.host ? `${this.protocol}//${this.host}` : ''
  }

  get href(): string {
    const auth = this.host ? `//${this.host}` : this.protocol === 'file:' ? '//' : ''
    return `${this.protocol}${auth}${this.pathname}${this.search}${this.hash}`
  }

  toString(): string {
    return this.href
  }

  toJSON(): string {
    return this.href
  }
}

/** 解析 URL；失败返回 null（不抛异常） */
export const parseUrl = (input: string, base?: string): URLPoly | null => {
  try {
    return new URLPoly(input, base)
  } catch {
    return null
  }
}
