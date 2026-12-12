/**
 * MusicFree 订阅（plugins.json）解析。
 *
 * 官方格式（musicfree.catcat.work「订阅」；示例 https://gitee.com/maotoumao/MusicFreePlugins/raw/master/plugins.json）：
 *   { "desc": "...", "plugins": [ { "name": "...", "url": "https://.../index.js", "version": "0.0.2" } ] }
 *
 * 现实中还存在若干变体，解析器按优先级兼容：
 *   1. 根对象含 `plugins` / `sources` / `data` / `list` / `items` 数组
 *   2. 根就是数组：[{name,url}] 或 ["https://.../index.js"]
 *   3. 单个插件对象：{ srcUrl, sourceName }（MusicFree 插件自身的更新地址字段）
 *   4. 条目的地址字段：url / srcUrl / download_url / downloadUrl / link / path / file
 */

import type { ParsedSubscription, SubscriptionEntryRef } from './types'
import { resolveUrlString } from './url'

const CONTAINER_KEYS = ['plugins', 'sources', 'data', 'list', 'items', 'plugin'] as const
const URL_KEYS = ['url', 'srcUrl', 'download_url', 'downloadUrl', 'link', 'path', 'file', 'js'] as const
const NAME_KEYS = ['name', 'title', 'label', 'sourceName', 'platform', 'id'] as const

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const pickUrl = (item: Record<string, unknown>): string => {
  for (const key of URL_KEYS) {
    const value = str(item[key])
    if (value) return value
  }
  return ''
}

const pickName = (item: Record<string, unknown>): string => {
  for (const key of NAME_KEYS) {
    const value = str(item[key])
    if (value) return value
  }
  return ''
}

const pickVersion = (item: Record<string, unknown>): string => {
  const value = item.version ?? item.ver ?? item.tag
  if (typeof value === 'number') return String(value)
  return str(value)
}

/** 订阅条目名缺失时的兜底：取 URL 的文件名（去掉 .js） */
export const nameFromUrl = (url: string): string => {
  const clean = url.split(/[?#]/)[0] ?? url
  const base = clean.split('/').filter(Boolean).pop() ?? clean
  return base.replace(/\.(js|json)$/i, '') || base || 'unknown'
}

/** 订阅名缺失时从地址推测：plugins.json → 目录名；无目录则用主机名 */
export const guessSubscriptionName = (rawUrl: string): string => {
  const clean = rawUrl.split(/[?#]/)[0] ?? rawUrl
  const parts = clean.split('/').filter(Boolean)
  const last = parts.pop() ?? ''
  if (last && !/^plugins?\.json$/i.test(last)) return last.replace(/\.json$/i, '')
  return parts.pop() || '订阅'
}

const normalizeEntry = (raw: unknown, baseUrl: string | null): SubscriptionEntryRef | null => {
  let url = ''
  let name = ''
  let version = ''

  if (typeof raw === 'string') {
    url = raw.trim()
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const item = raw as Record<string, unknown>
    url = pickUrl(item)
    name = pickName(item)
    version = pickVersion(item)
  }
  if (!url) return null

  let resolved = url
  if (baseUrl) {
    try {
      resolved = resolveUrlString(url, baseUrl)
    } catch {
      resolved = url
    }
  }
  if (!/^https?:\/\//i.test(resolved)) return null

  return {
    name: name || nameFromUrl(resolved),
    url: resolved,
    ...(version ? { version } : {}),
  }
}

const collectRawEntries = (root: unknown): { desc: string; items: unknown[] } => {
  if (Array.isArray(root)) return { desc: '', items: root }
  if (!root || typeof root !== 'object') return { desc: '', items: [] }

  const obj = root as Record<string, unknown>
  const desc = str(obj.desc) || str(obj.description) || str(obj.name) || str(obj.title)

  for (const key of CONTAINER_KEYS) {
    const value = obj[key]
    if (Array.isArray(value)) return { desc, items: value }
  }
  // 单插件对象：{ srcUrl, sourceName }
  if (pickUrl(obj)) return { desc, items: [obj] }
  return { desc, items: [] }
}

export const parseSubscription = (text: string, baseUrl: string | null = null): ParsedSubscription => {
  const source = text.replace(/^\uFEFF/, '').trim()
  if (!source) throw new Error('Empty subscription file')

  let root: unknown
  try {
    root = JSON.parse(source)
  } catch {
    throw new Error('Invalid JSON')
  }

  const { desc, items } = collectRawEntries(root)
  const entries: SubscriptionEntryRef[] = []
  const seen = new Set<string>()
  let skipped = 0

  for (const raw of items) {
    const entry = normalizeEntry(raw, baseUrl)
    if (!entry) {
      skipped++
      continue
    }
    if (seen.has(entry.url)) {
      skipped++
      continue
    }
    seen.add(entry.url)
    entries.push(entry)
  }

  return { desc, entries, skipped }
}
