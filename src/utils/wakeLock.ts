/**
 * Reference-counted Screen Wake Lock manager for long-running tasks on iPadOS Safari / PWA
 * (audio extraction, transcription, translation, and multi-GB OPFS library saves).
 *
 * - Supports overlapping tasks safely via unique Symbol tokens.
 * - Automatically re-acquires the wake lock on `visibilitychange` while work is active.
 * - Fails silently if the Wake Lock API is unsupported or denied by the OS/browser.
 */

interface WakeLockSentinelLike {
  readonly released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: 'release', listener: () => void) => void;
  removeEventListener?: (type: 'release', listener: () => void) => void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request: (type: 'screen') => Promise<WakeLockSentinelLike>;
  };
}

const activeTokens = new Set<symbol>();
let currentSentinel: WakeLockSentinelLike | null = null;
let requestInFlight: Promise<void> | null = null;
let visibilityBound = false;

function handleSentinelRelease(): void {
  currentSentinel = null;
}

function requestSentinelIfNeeded(): Promise<void> {
  if (activeTokens.size === 0) return Promise.resolve();
  if (typeof navigator === 'undefined') return Promise.resolve();
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return Promise.resolve();
  }

  const wakeLockApi = (navigator as unknown as NavigatorWithWakeLock).wakeLock;
  if (!wakeLockApi || typeof wakeLockApi.request !== 'function') {
    return Promise.resolve();
  }

  if (currentSentinel && !currentSentinel.released) {
    return Promise.resolve();
  }

  if (requestInFlight) {
    return requestInFlight;
  }

  requestInFlight = (async () => {
    try {
      const sentinel = await wakeLockApi.request('screen');

      // All holders released while the async request was pending: release immediately.
      if (activeTokens.size === 0) {
        await sentinel.release().catch(() => undefined);
        return;
      }

      currentSentinel = sentinel;
      sentinel.addEventListener?.('release', handleSentinelRelease);
    } catch {
      // Fail silently on unsupported contexts, low-power mode, or user/OS denial.
    } finally {
      requestInFlight = null;
    }
  })();

  return requestInFlight;
}

function handleVisibilityChange(): void {
  if (typeof document === 'undefined') return;
  if (document.visibilityState === 'visible' && activeTokens.size > 0) {
    void requestSentinelIfNeeded();
  }
}

function ensureVisibilityListener(): void {
  if (visibilityBound || typeof document === 'undefined') return;
  document.addEventListener('visibilitychange', handleVisibilityChange);
  visibilityBound = true;
}

function teardownVisibilityListener(): void {
  if (!visibilityBound || typeof document === 'undefined') return;
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  visibilityBound = false;
}

/**
 * Acquires a reference-counted screen wake lock for the given reason.
 * Returns an idempotent `release()` callback that must be called in `finally`.
 */
export function acquireWakeLock(reason = 'task'): () => void {
  const token = Symbol(reason);
  activeTokens.add(token);
  ensureVisibilityListener();
  void requestSentinelIfNeeded();

  let released = false;

  return function release(): void {
    if (released) return;
    released = true;

    activeTokens.delete(token);
    if (activeTokens.size > 0) return;

    teardownVisibilityListener();

    const sentinel = currentSentinel;
    currentSentinel = null;
    if (sentinel) {
      sentinel.removeEventListener?.('release', handleSentinelRelease);
      void sentinel.release().catch(() => undefined);
    }
  };
}
