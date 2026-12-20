// ============================================================================
// Lightweight In-Memory Account Busy Lock (Decision #7 / A6)
// Prevents two heavy operations (scrape / invite / clean / janitor) from
// running concurrently on the same Telegram account.
// ============================================================================

export interface AccountBusyLockInfo {
  accountId: string;
  owner: string;
  module: 'adder' | 'dm' | 'scraper' | 'janitor' | 'warming' | 'other';
  startedAt: number;
}

const activeLocks = new Map<string, AccountBusyLockInfo>();

/** Default stale timeout (15 minutes) so a crashed task can never lock forever. */
const DEFAULT_STALE_MS = 15 * 60 * 1000;

function cleanupIfStale(accountId: string): void {
  const existing = activeLocks.get(accountId);
  if (!existing) return;
  if (Date.now() - existing.startedAt > DEFAULT_STALE_MS) {
    activeLocks.delete(accountId);
  }
}

export function isAccountLocked(accountId: string): boolean {
  cleanupIfStale(accountId);
  return activeLocks.has(accountId);
}

export function getAccountLockInfo(accountId: string): AccountBusyLockInfo | null {
  cleanupIfStale(accountId);
  return activeLocks.get(accountId) ?? null;
}

export function listActiveAccountLocks(): AccountBusyLockInfo[] {
  const now = Date.now();
  for (const [id, info] of activeLocks.entries()) {
    if (now - info.startedAt > DEFAULT_STALE_MS) {
      activeLocks.delete(id);
    }
  }
  return Array.from(activeLocks.values());
}

export function tryAcquireAccountLock(
  accountId: string,
  meta: { owner: string; module: AccountBusyLockInfo['module'] }
): boolean {
  if (!accountId) return false;
  cleanupIfStale(accountId);
  const existing = activeLocks.get(accountId);
  if (existing && existing.owner !== meta.owner) {
    return false;
  }
  activeLocks.set(accountId, {
    accountId,
    owner: meta.owner,
    module: meta.module,
    startedAt: Date.now(),
  });
  return true;
}

export function releaseAccountLock(accountId: string, owner?: string): void {
  const existing = activeLocks.get(accountId);
  if (!existing) return;
  if (owner && existing.owner !== owner) return;
  activeLocks.delete(accountId);
}

export async function withAccountBusyLock<T>(
  accountId: string,
  meta: { owner: string; module: AccountBusyLockInfo['module'] },
  fn: () => Promise<T>
): Promise<{ acquired: true; result: T } | { acquired: false; lock: AccountBusyLockInfo | null }> {
  if (!tryAcquireAccountLock(accountId, meta)) {
    return { acquired: false, lock: getAccountLockInfo(accountId) };
  }
  try {
    const result = await fn();
    return { acquired: true, result };
  } finally {
    releaseAccountLock(accountId, meta.owner);
  }
}
