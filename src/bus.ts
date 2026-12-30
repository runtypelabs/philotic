import type { Bus } from "./types.js";

// Snapshot the mailbox before reading SQL. A notification between the empty
// read and waiter registration then causes an immediate re-read, even over RPC.
export async function readOrWait<T>(
  bus: Bus,
  key: string,
  waitMs: number,
  signal: AbortSignal | undefined,
  read: () => Promise<T>,
  ready: (page: T) => boolean,
): Promise<T> {
  signal?.throwIfAborted();
  let revision: string | undefined;
  try {
    if (waitMs > 0) revision = await bus.checkpoint(key);
  } catch {
    // The wake channel is optional. Fall back to a nonblocking SQL read.
  }
  signal?.throwIfAborted();
  const page = await read();
  signal?.throwIfAborted();
  if (!revision || ready(page)) return page;
  try {
    await bus.wait(key, waitMs, signal, revision);
  } catch {
    // The object may have restarted after the write. Reconcile with SQL.
  }
  signal?.throwIfAborted();
  return read();
}

// Mail lives in SQL. Evicting a checkpoint only causes an early re-read.
export function memoryBus(): Bus {
  const channels = new Map<string, Set<() => void>>();
  const revisions = new Map<string, string>();
  return {
    async checkpoint(key) {
      const current = revisions.get(key);
      if (current) return current;
      if (revisions.size >= 1024)
        revisions.delete(revisions.keys().next().value!);
      const next = crypto.randomUUID();
      revisions.set(key, next);
      return next;
    },
    async notify(key) {
      revisions.delete(key);
      channels.get(key)?.forEach((wake) => wake());
    },
    async wait(key, ms, signal, revision) {
      if (
        signal?.aborted ||
        !(ms > 0) ||
        (revision && revisions.get(key) !== revision)
      )
        return;
      const listeners = channels.get(key) ?? new Set<() => void>();
      channels.set(key, listeners);
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timeout);
          signal?.removeEventListener("abort", wake);
          listeners.delete(wake);
          if (!listeners.size) channels.delete(key);
          resolve();
        };
        const timeout = setTimeout(wake, Math.min(ms, 30_000));
        listeners.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    },
  };
}
