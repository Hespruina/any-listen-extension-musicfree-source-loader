/**
 * 极简 JSON-RPC（分离式，双向可用）。
 *
 * 与 LX 加载器用 message2call 的定位一致，但只实现本项目需要的部分：
 * 命名方法调用、Promise 关联、超时、错误回传。消息由宿主通道 JSON 序列化。
 *
 * 安全性说明：隔离上下文内的插件可以直接调用 postMessage 伪造消息，
 * 因此**任何安全检查都不能只做在隔离侧**，必须在主进程侧再校验一次
 * （见 main/pluginRuntime.ts 与 main/safeRequest.ts）。
 */

export interface RpcErrorPayload {
  message: string
  stack?: string
  code?: string
}

export interface RpcMessage {
  t: 'call' | 'res'
  id: number
  m?: string
  p?: unknown
  ok?: boolean
  r?: unknown
  e?: RpcErrorPayload
}

/**
 * AnyListen 的扩展 vm 会加固内建对象，实测 `Error.prototype.name` 不可写，
 * 严格模式下 `this.name = ...` 会直接抛 `TypeError: Cannot assign to read only property 'name'`。
 * 用 defineProperty 定义**自有属性**（遮蔽原型），并吞掉定义失败的情况，
 * 保证错误对象本身永远可构造。
 */
const defineErrorProp = (error: Error, key: string, value: unknown): void => {
  try {
    Object.defineProperty(error, key, { value, writable: true, configurable: true, enumerable: false })
  } catch {
    /* 加固环境：放弃该属性，不影响错误信息 */
  }
}

export class RpcTimeoutError extends Error {
  readonly code = 'RPC_TIMEOUT'

  constructor(
    readonly method: string,
    readonly timeout: number
  ) {
    super(`Plugin call "${method}" timed out after ${timeout}ms`)
    defineErrorProp(this, 'name', 'RpcTimeoutError')
  }
}

export class RpcRemoteError extends Error {
  readonly code: string

  constructor(payload: RpcErrorPayload) {
    super(payload.message)
    defineErrorProp(this, 'name', 'RpcRemoteError')
    this.code = payload.code ?? 'RPC_REMOTE_ERROR'
    if (payload.stack) defineErrorProp(this, 'stack', payload.stack)
  }
}

type Handler = (params: unknown) => unknown | Promise<unknown>
type Sender = (message: RpcMessage) => void

interface Pending {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  timer: ReturnType<typeof setTimeout> | null
  method: string
}

export class RpcPeer {
  private seq = 0
  private readonly pending = new Map<number, Pending>()
  private readonly handlers = new Map<string, Handler>()
  private closed = false

  constructor(private readonly send: Sender) {}

  on(method: string, handler: Handler): void {
    this.handlers.set(method, handler)
  }

  /** 通道可能已被销毁：发送失败不能变成未捕获异常 */
  private safeSend(message: RpcMessage): void {
    if (this.closed) return
    try {
      this.send(message)
    } catch {
      /* ignore */
    }
  }

  call<T = unknown>(method: string, params?: unknown, timeoutMs = 0): Promise<T> {
    if (this.closed) return Promise.reject(new Error('RPC channel is closed'))
    const id = ++this.seq
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id)
          if (!entry) return
          this.pending.delete(id)
          reject(new RpcTimeoutError(method, timeoutMs))
        }, timeoutMs)
      }
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method,
      })
      this.safeSend({ t: 'call', id, m: method, p: params })
    })
  }

  handle(raw: unknown): void {
    if (this.closed || !raw || typeof raw !== 'object') return
    const message = raw as RpcMessage
    if (typeof message.id !== 'number') return
    if (message.t === 'res') {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (entry.timer != null) clearTimeout(entry.timer)
      if (message.ok) {
        entry.resolve(message.r)
        return
      }
      const payload = message.e ?? { message: 'Unknown plugin error' }
      // 构造错误对象本身失败（宿主加固 Environment）不能顺带炸掉整个 worker
      let error: Error
      try {
        error = new RpcRemoteError(payload)
      } catch {
        error = new Error(String(payload.message))
        ;(error as Error & { code?: string }).code = payload.code ?? 'RPC_REMOTE_ERROR'
      }
      entry.reject(error)
      return
    }
    if (message.t !== 'call') return

    const handler = message.m ? this.handlers.get(message.m) : undefined
    if (!handler) {
      this.safeSend({
        t: 'res',
        id: message.id,
        ok: false,
        e: { message: `Unknown RPC method: ${String(message.m)}`, code: 'RPC_NO_METHOD' },
      })
      return
    }
    void (async () => {
      try {
        const result = await handler(message.p)
        this.safeSend({ t: 'res', id: message.id, ok: true, r: result })
      } catch (error) {
        this.safeSend({
          t: 'res',
          id: message.id,
          ok: false,
          e: {
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
            code: (error as { code?: string }).code,
          },
        })
      }
    })()
  }

  /** 关闭通道：拒绝所有未完成调用 */
  close(reason = 'RPC channel closed'): void {
    this.closed = true
    for (const [id, entry] of this.pending) {
      if (entry.timer != null) clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(new Error(reason))
    }
    this.handlers.clear()
  }
}
