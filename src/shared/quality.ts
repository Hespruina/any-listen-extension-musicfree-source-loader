/** AnyListen ↔ MusicFree 音质与时长格式的映射 */

export type MFQuality = 'low' | 'standard' | 'high' | 'super'

/** AnyListen 音质 → MusicFree 音质 */
const QUALITY_MAP: Record<string, MFQuality> = {
  '128k': 'standard',
  '192k': 'standard',
  '320k': 'high',
  // 无损及以上统一按 super 请求（MusicFree 只有四档）
  flac: 'super',
  flac24bit: 'super',
  wav: 'super',
  dolby: 'super',
  master: 'super',
  // MusicFree 原生取值直接透传
  low: 'low',
  standard: 'standard',
  high: 'high',
  super: 'super',
}

export const toMFQuality = (quality?: string | null): MFQuality => QUALITY_MAP[quality ?? ''] ?? 'standard'

/**
 * 降级链：从请求档开始逐级下调，与 MusicFree 客户端"换档重试"的行为对齐。
 * 例：flac → ['super', 'high', 'standard', 'low']
 *
 * 末尾追加「更高档」：部分插件只声明 super/high，用户全局音质设成 128k 时
 * 单纯下调会全部失败，回退到同一首歌可用的更高档更符合预期。
 */
export const qualityFallbackChain = (quality?: string | null): MFQuality[] => {
  const start = toMFQuality(quality)
  const order: MFQuality[] = ['low', 'standard', 'high', 'super']
  const index = order.indexOf(start)
  const down = order.slice(0, index + 1).reverse()
  const up = order.slice(index + 1)
  return [...down, ...up]
}

/** 秒 → "mm:ss"（AnyListen 的 interval 格式） */
export const formatInterval = (seconds?: number | null): string | null => {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null
  const total = Math.round(seconds)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** MusicFree 的歌曲时长单位是秒；有些插件会写成毫秒或 "mm:ss" */
export const normalizeDuration = (duration: unknown): number | null => {
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    return duration > 24 * 3600 ? Math.round(duration / 1000) : Math.round(duration)
  }
  if (typeof duration === 'string') {
    if (/^\d+:\d{1,2}(:\d{1,2})?$/.test(duration.trim())) {
      const parts = duration.trim().split(':').map((n) => Number(n))
      return parts.reduce((acc, n) => acc * 60 + n, 0)
    }
    const n = Number(duration)
    if (Number.isFinite(n) && n > 0) return normalizeDuration(n)
  }
  return null
}
