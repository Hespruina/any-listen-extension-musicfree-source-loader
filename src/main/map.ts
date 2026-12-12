/** MusicFree MusicItem → AnyListen MusicInfoOnline 的映射 */

import { formatInterval, normalizeDuration } from '../shared/quality'
import { SOURCE_ID } from '../shared/constants'
import type { MFMusicItem } from '../shared/types'
import type { ImportedPlugin } from '../shared/types'

export type MusicInfoOnline = AnyListen_API.MusicInfoOnline

export interface MappedMusic {
  musicInfo: MusicInfoOnline
  /** 是否丢弃（缺少必要字段） */
  dropped: boolean
  reason?: string
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** MusicFree 音质键 → AnyListen 音质键 */
const MF_TO_AL_QUALITY: Record<string, string> = {
  low: '128k',
  standard: '192k',
  high: '320k',
  super: 'flac',
}

/** 宿主 extension-preload 只接受这些音质键（qualityFilter 会丢弃其余键） */
const AL_QUALITY_KEYS = ['128k', '192k', '320k', 'wav', 'flac', 'flac24bit', 'dolby', 'master']

const formatSize = (size: unknown): string | null => {
  if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
    const mb = size / 1024 / 1024
    return mb >= 1 ? `${mb.toFixed(1)}MB` : `${Math.max(1, Math.round(size / 1024))}KB`
  }
  if (typeof size === 'string' && size.trim()) return size.trim().slice(0, 50)
  return null
}

/**
 * 生成 `meta.qualitys`。
 *
 * 宿主的 verifyOnlineMusicArray 要求 `meta.qualitys` 非空，否则整条搜索结果会被丢弃
 * （日志：`verify music search array item error ... meta.qualitys is null`）。
 * 插件声明了 `qualities` 就按它映射；没声明时给一个保守的档位集合，
 * 实际取链仍有降级/回退链兜底。
 */
const buildQualitys = (item: MFMusicItem): Record<string, { sizeStr: string | null }> => {
  const out: Record<string, { sizeStr: string | null }> = {}
  const source = item.qualities as Record<string, unknown> | null | undefined
  if (source && typeof source === 'object') {
    for (const [mfKey, alKey] of Object.entries(MF_TO_AL_QUALITY)) {
      const entry = source[mfKey]
      if (!entry || typeof entry !== 'object') continue
      out[alKey] = { sizeStr: formatSize((entry as { size?: unknown }).size) }
    }
    for (const key of AL_QUALITY_KEYS) {
      const entry = source[key]
      if (!entry || typeof entry !== 'object' || out[key]) continue
      out[key] = { sizeStr: formatSize((entry as { size?: unknown }).size) }
    }
  }
  if (!Object.keys(out).length) {
    out['128k'] = { sizeStr: null }
    out['320k'] = { sizeStr: null }
  }
  return out
}

/** 判断一个 MusicFree 返回项是否可用于展示与后续播放 */
export const isValidItem = (item: unknown): item is MFMusicItem => {
  if (!item || typeof item !== 'object') return false
  const it = item as Record<string, unknown>
  const id = it.id
  const title = it.title
  return (typeof id === 'string' || typeof id === 'number') && String(id).length > 0 && str(title).length > 0
}

/**
 * 生成 MusicInfoOnline。
 *
 * 关键点：把插件原始对象完整放进 `meta.pluginItem`。宿主在播放时会把这份 musicInfo
 * 原样回传给 musicUrl（NOTES.md §0.4），因此无需二次搜索即可还原 musicItem。
 */
export const toMusicInfo = (plugin: ImportedPlugin, item: MFMusicItem, now = Date.now()): MappedMusic => {
  if (!isValidItem(item)) {
    return { musicInfo: null as unknown as MusicInfoOnline, dropped: true, reason: 'missing id or title' }
  }
  const musicId = String(item.id)
  const duration = normalizeDuration(item.duration)
  const musicInfo: MusicInfoOnline = {
    id: `mf_${plugin.id}_${musicId}`.slice(0, 512),
    name: str(item.title),
    singer: str(item.artist),
    interval: formatInterval(duration),
    isLocal: false,
    meta: {
      musicId,
      albumName: str(item.album),
      picUrl: str(item.artwork) || null,
      createTime: now,
      updateTime: now,
      posTime: now,
      source: SOURCE_ID,
      pluginId: plugin.id,
      pluginPlatform: plugin.platform || plugin.name,
      // 宿主校验要求非空，否则整条结果会被丢弃
      qualitys: buildQualitys(item),
      // 透传：MusicFree 插件可能扩展任意字段
      pluginItem: item as unknown as Record<string, unknown>,
    },
  }
  return { musicInfo, dropped: false }
}

/** 从 musicInfo 还原 MusicFree 的 musicItem（优先用透传对象，缺失时按字段重建） */
export const toMFMusicItem = (musicInfo: MusicInfoOnline): MFMusicItem => {
  const meta = musicInfo.meta as Record<string, unknown>
  const raw = meta.pluginItem
  if (raw && typeof raw === 'object') {
    const item = { ...(raw as Record<string, unknown>) } as MFMusicItem
    if (!item.id) item.id = String(meta.musicId ?? '')
    if (!item.title) item.title = musicInfo.name
    if (!item.artist) item.artist = musicInfo.singer
    if (!item.album && meta.albumName) item.album = String(meta.albumName)
    if (!item.artwork && meta.picUrl) item.artwork = String(meta.picUrl)
    return item
  }
  return {
    id: String(meta.musicId ?? musicInfo.id),
    title: musicInfo.name,
    artist: musicInfo.singer,
    album: str(meta.albumName),
    artwork: str(meta.picUrl),
  }
}

/** 从 musicInfo 取插件 id */
export const getPluginId = (musicInfo: MusicInfoOnline): string | null => {
  const meta = musicInfo.meta as Record<string, unknown>
  const id = meta.pluginId
  return typeof id === 'string' && id ? id : null
}
