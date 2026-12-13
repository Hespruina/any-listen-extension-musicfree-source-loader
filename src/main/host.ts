/* eslint-disable @typescript-eslint/no-require-imports */
/** 宿主 API 引用（与 lx-api-source-loader/src/main/shared/hostAPI.ts 一致：扩展内只允许 require('any-listen')） */

const api = require('any-listen')

export const log = {
  info: (...args: unknown[]) => api.logcat.info(...args),
  warn: (...args: unknown[]) => api.logcat.warn(...args),
  error: (...args: unknown[]) => api.logcat.error(...args),
  debug: (...args: unknown[]) => api.logcat.debug(...args),
}

export const registerResourceAction = api.registerResourceAction
export const request = api.request!
export const t = api.t
export const storage = api.storage
export const configuration = api.configuration
export const musicUtils = api.musicUtils
export const command = api.command
export const app = api.app
export const createIsolateContext = api.utils.createIsolateContext!
export const crypto = api.utils.crypto
export const zlib = api.utils.zlib
export const iconv = api.utils.iconv

export const EXTENSION_DIR_PREFIX = '@root'
export const STORAGE_DIR_PREFIX = '@storage'
