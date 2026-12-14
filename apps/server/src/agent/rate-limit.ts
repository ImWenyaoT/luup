/** 进程级的同源发号闸。
 *
 * 每个来源一个实例、模块级持有：不管有多少个角色或 Run 在并发检索，同一个源的
 * 请求都排在同一条队上。绕过它直连会把整台机器的 IP 打进对方的临时封禁 ——
 * arXiv 的表现是连响应都不给（不是 429），且要等它自己过期。
 *
 * 采用可取消的显式 FIFO 队列：
 * - 调用方 AbortSignal 取消时立即从队列移除并拒绝，不会在队尾阻塞等待前序任务；
 * - 有界队列深度防止并发洪峰导致内存泄漏或数小时排队。
 */

const MAX_RATE_LIMIT_QUEUE = 256;

type Waiter = {
  intervalMs: number;
  signal?: AbortSignal;
  resolve: () => void;
  reject: (reason: unknown) => void;
  onAbort?: () => void;
  settled: boolean;
};

export function createRateLimiter(defaultIntervalMs: number) {
  const queue: Waiter[] = [];
  let lastCallAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let processing = false;

  function cleanupWaiter(waiter: Waiter) {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
  }

  function pump() {
    if (processing || timer !== null) return;
    processing = true;
    try {
      while (queue.length > 0) {
        const head = queue[0]!;
        if (head.settled) {
          queue.shift();
          continue;
        }
        if (head.signal?.aborted) {
          queue.shift();
          head.settled = true;
          cleanupWaiter(head);
          head.reject(head.signal.reason ?? new DOMException("Aborted", "AbortError"));
          continue;
        }
        const waiting = head.intervalMs - (Date.now() - lastCallAt);
        if (waiting > 0) {
          timer = setTimeout(() => {
            timer = null;
            pump();
          }, waiting);
          timer.unref?.();
          return;
        }
        queue.shift();
        head.settled = true;
        cleanupWaiter(head);
        lastCallAt = Date.now();
        head.resolve();
      }
    } finally {
      processing = false;
    }
  }

  return function acquire(intervalMs: number = defaultIntervalMs, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    if (queue.length >= MAX_RATE_LIMIT_QUEUE) {
      return Promise.reject(new Error("Rate limiter queue overflow"));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { intervalMs, signal, resolve, reject, settled: false };
      if (signal) {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = queue.indexOf(waiter);
          if (idx !== -1) queue.splice(idx, 1);
          cleanupWaiter(waiter);
          // If this waiter was head and armed the timer, cancel timer and re-pump next waiter.
          if (idx === 0 && timer !== null) {
            clearTimeout(timer);
            timer = null;
            pump();
          }
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      queue.push(waiter);
      pump();
    });
  };
}
