/**
 * 预加载：在任何第三方模块（cheerio / crypto-js）求值之前装好基础全局。
 * 必须作为入口的**第一个** import，否则 cheerio 初始化会因缺少 Buffer 直接抛错。
 */

import { installCoreGlobals } from './globals'

installCoreGlobals()
