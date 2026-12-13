/**
 * 单独构建隔离上下文预加载脚本到 resources/isolate-preload.js。
 *
 * extension-kit 的 isolate 模式会用 Promise.all 并行构建 main.js 与 isolate-preload.js，
 * 两者共用同一个 outDir 且都开启 emptyOutDir，后完成的构建会在 renderStart 阶段
 * 清空目录，偶发删掉另一个产物（CI 上表现为打包时 lstat dist/main.js 失败）。
 * 这里先单独产出 isolate-preload.js，再交给 extension-kit 的 cpResources 复制进 dist，
 * 主构建只剩一个，避免竞态。
 */
import { build } from 'vite'

await build({
  configFile: false,
  base: './',
  publicDir: false,
  build: {
    target: 'esnext',
    minify: false,
    emptyOutDir: false,
    outDir: 'resources',
    rolldownOptions: {
      external: ['any-listen'],
      input: {
        'isolate-preload': 'src/isolate-preload/index.ts',
      },
      output: {
        entryFileNames: '[name].js',
        format: 'iife',
      },
    },
  },
})
