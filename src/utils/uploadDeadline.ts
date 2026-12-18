export const JSON_TIMEOUT_MS = 60_000

export function attachmentTimeoutMs(bytes: number): number {
  const mib = bytes / (1024 * 1024)
  const minutes = mib <= 5 ? Math.max(1, Math.ceil(mib)) : mib <= 20 ? 6 : mib <= 50 ? 8 : 10
  return minutes * 60_000
}

export function postDeadline(files: readonly Blob[]): number {
  return performance.now() + files.reduce((sum, file) => sum + attachmentTimeoutMs(file.size), JSON_TIMEOUT_MS)
}

export class UploadTimeoutError extends Error {
  readonly isTimeout = true
  constructor() { super('Tweet upload timeout') }
}

// Each stage shares one deadline across all attempts, including route discovery,
// backoff and video processing. A delayed callback must check before sending.
export class UploadDeadline {
  private readonly controller = new AbortController()
  readonly signal = this.controller.signal
  private readonly end: number

  constructor(budgetMs: number, postEnd = Infinity) {
    this.end = Math.min(postEnd, performance.now() + budgetMs)
  }

  remaining(): number {
    const ms = Math.ceil(this.end - performance.now())
    if (ms <= 0 || this.signal.aborted) throw new UploadTimeoutError()
    return ms
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const ms = this.remaining()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new UploadTimeoutError()
        reject(error)
        this.controller.abort(error)
      }, ms)
    })
    try {
      return await Promise.race([operation(), timeout])
    } finally {
      clearTimeout(timer)
    }
  }
}
