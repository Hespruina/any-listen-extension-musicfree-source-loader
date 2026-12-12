/**
 * vm 隔离上下文缺失的常用全局（Node/浏览器内置在这里都不存在，已实测）。
 *
 * 只提供 MusicFree 插件真实会用到的子集，实现保持无依赖、可审计。
 * URL / URLSearchParams 与主进程共用 `src/shared/url.ts`（那里解释了为什么不能依赖全局 URL）。
 */

import { URLPoly, URLSearchParamsPoly } from '../shared/url'

export { URLPoly, URLSearchParamsPoly }

/* ------------------------------- UTF-8 ------------------------------- */

export const utf8Encode = (text: string): Uint8Array => {
  const bytes: number[] = []
  for (const char of text) {
    const cp = char.codePointAt(0)!
    if (cp < 0x80) bytes.push(cp)
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f))
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    else
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      )
  }
  return new Uint8Array(bytes)
}

export const utf8Decode = (bytes: Uint8Array | number[]): string => {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let out = ''
  let i = 0
  while (i < arr.length) {
    const b = arr[i]!
    if (b < 0x80) {
      out += String.fromCharCode(b)
      i += 1
    } else if (b < 0xe0) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (arr[i + 1]! & 0x3f))
      i += 2
    } else if (b < 0xf0) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((arr[i + 1]! & 0x3f) << 6) | (arr[i + 2]! & 0x3f))
      i += 3
    } else {
      const cp = ((b & 0x07) << 18) | ((arr[i + 1]! & 0x3f) << 12) | ((arr[i + 2]! & 0x3f) << 6) | (arr[i + 3]! & 0x3f)
      out += String.fromCodePoint(cp)
      i += 4
    }
  }
  return out
}

/* ------------------------------- base64 ------------------------------ */

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1)
  for (let i = 0; i < B64_CHARS.length; i++) table[B64_CHARS.charCodeAt(i)] = i
  table['='.charCodeAt(0)] = -2
  return table
})()

export const base64Encode = (bytes: Uint8Array): string => {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!
    const b1 = bytes[i + 1]
    const b2 = bytes[i + 2]
    out += B64_CHARS[b0 >> 2]
    out += B64_CHARS[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)]
    out += b1 === undefined ? '=' : B64_CHARS[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)]
    out += b2 === undefined ? '=' : B64_CHARS[b2 & 0x3f]
  }
  return out
}

export const base64Decode = (text: string): Uint8Array => {
  const clean = text.replace(/[^A-Za-z0-9+/=]/g, '')
  const bytes: number[] = []
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_LOOKUP[clean.charCodeAt(i)] ?? -1
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)] ?? -1
    const c2 = B64_LOOKUP[clean.charCodeAt(i + 2)] ?? -2
    const c3 = B64_LOOKUP[clean.charCodeAt(i + 3)] ?? -2
    if (c0 < 0 || c1 < 0) break
    bytes.push((c0 << 2) | (c1 >> 4))
    if (c2 >= 0) bytes.push(((c1 & 0x0f) << 4) | (c2 >> 2))
    if (c3 >= 0) bytes.push(((c2 & 0x03) << 6) | c3)
  }
  return new Uint8Array(bytes)
}

/* -------------------------------- Buffer ------------------------------ */

/**
 * 轻量 Buffer 子集。继承 Uint8Array 以便与二进制处理兼容；
 * 静态工厂放在 `BufferPoly` 对象上，避免与 Uint8Array 的静态成员签名冲突。
 */
class BufferImpl extends Uint8Array {
  toString(encoding: string = 'utf-8', start = 0, end = this.length): string {
    const view = this.subarray(start, end)
    switch (encoding.toLowerCase()) {
      case 'base64':
        return base64Encode(view)
      case 'hex':
        return [...view].map((b) => b.toString(16).padStart(2, '0')).join('')
      case 'latin1':
      case 'binary':
        return [...view].map((b) => String.fromCharCode(b)).join('')
      default:
        return utf8Decode(view)
    }
  }

  toJSON(): { type: 'Buffer'; data: number[] } {
    return { type: 'Buffer', data: [...this] }
  }
}

const createBuffer = (input: string | number[] | Uint8Array | ArrayBuffer, encoding: string = 'utf-8'): BufferImpl => {
  if (typeof input === 'string') {
    switch (encoding.toLowerCase()) {
      case 'base64':
        return new BufferImpl(base64Decode(input))
      case 'hex': {
        const clean = input.replace(/[^0-9a-fA-F]/g, '')
        const out = new Uint8Array(Math.floor(clean.length / 2))
        for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
        return new BufferImpl(out)
      }
      case 'latin1':
      case 'binary':
        return new BufferImpl(new Uint8Array([...input].map((c) => c.charCodeAt(0) & 0xff)))
      default:
        return new BufferImpl(utf8Encode(input))
    }
  }
  if (input instanceof ArrayBuffer) return new BufferImpl(new Uint8Array(input))
  return new BufferImpl(input as Uint8Array | number[])
}

/**
 * 可调用 + 可 new 的 Buffer 构造器（`typeof Buffer === 'function'` 与真实 Buffer 一致，
 * 有些插件会按函数类型做判断）。
 */
function BufferConstructor(
  this: unknown,
  input: string | number[] | Uint8Array | ArrayBuffer,
  encoding?: string
): BufferImpl {
  return createBuffer(input, encoding)
}

export const BufferPoly = Object.assign(BufferConstructor, {
  from: createBuffer,
  of: (...items: number[]): BufferImpl => new BufferImpl(items),
  alloc(size: number, fill = 0): BufferImpl {
    const buf = new BufferImpl(size)
    if (fill) buf.fill(fill)
    return buf
  },
  isBuffer(value: unknown): value is BufferImpl {
    return value instanceof BufferImpl
  },
  concat(list: Uint8Array[], totalLength?: number): BufferImpl {
    const length = totalLength ?? list.reduce((sum, item) => sum + item.length, 0)
    const out = new BufferImpl(length)
    let offset = 0
    for (const item of list) {
      out.set(item, offset)
      offset += item.length
    }
    return out
  },
  byteLength(input: string | Uint8Array, encoding: string = 'utf-8'): number {
    if (typeof input === 'string') return utf8Encode(input).length
    return input.length
  },
})

BufferPoly.prototype = BufferImpl.prototype

export type BufferPoly = BufferImpl

/* -------------------------- TextEncoder/Decoder ----------------------- */

export class TextEncoderPoly {
  readonly encoding = 'utf-8'

  encode(input = ''): Uint8Array {
    return utf8Encode(String(input))
  }

  encodeInto(input: string, dest: Uint8Array): { read: number; written: number } {
    const bytes = utf8Encode(input)
    const written = Math.min(bytes.length, dest.length)
    dest.set(bytes.subarray(0, written), 0)
    return { read: written, written }
  }
}

export class TextDecoderPoly {
  readonly encoding: string

  constructor(encoding = 'utf-8') {
    this.encoding = encoding.toLowerCase()
  }

  decode(input?: Uint8Array | ArrayBuffer): string {
    if (!input) return ''
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
    if (this.encoding === 'utf-8' || this.encoding === 'utf8') return utf8Decode(bytes)
    if (this.encoding === 'latin1' || this.encoding === 'iso-8859-1')
      return [...bytes].map((b) => String.fromCharCode(b)).join('')
    return utf8Decode(bytes)
  }
}

/* ------------------------------- atob/btoa ---------------------------- */

export const atobPoly = (text: string): string => {
  const bytes = base64Decode(text)
  return [...bytes].map((b) => String.fromCharCode(b)).join('')
}

export const btoaPoly = (text: string): string => {
  const bytes = new Uint8Array([...String(text)].map((c) => c.charCodeAt(0) & 0xff))
  return base64Encode(bytes)
}
