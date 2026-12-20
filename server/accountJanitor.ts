import { Api } from 'telegram';
import {
  appendLogEntry,
  emitSseEvent,
  getAccountById,
  listAccounts,
  listProtectedDestinationTokens,
  upsertAccount,
} from './db';
import { getAccountLockInfo, tryAcquireAccountLock, releaseAccountLock } from './accountBusyLock';
import { withAccountClient } from './telegramService';

export interface JanitorOptions {
  accountIds?: string[];
  poolId?: string | null;
  leaveRandomGroups: boolean;
  keepLatestGroups: number;
  deleteMyOldMessages: boolean;
  clearDmChats: boolean;
  deleteAutoContacts: boolean;
  resetCorruptedSessions: boolean;
  clearLocalCache: boolean;
  minDelaySec: number;
  maxDelaySec: number;
  excludeDestinations: boolean;
}

export interface JanitorAccountReport {
  accountId: string;
  phone: string;
  status: 'ok' | 'skipped_locked' | 'error' | 'cancelled';
  groupsLeft: number;
  groupsProtected: number;
  messagesDeleted: number;
  dmsCleared: number;
  contactsDeleted: number;
  sessionsReset: boolean;
  cacheCleared: boolean;
  error?: string;
}

interface JanitorRuntimeState {
  running: boolean;
  paused: boolean;
  cancelled: boolean;
  processed: number;
  total: number;
  startedAt: string | null;
  finishedAt: string | null;
  reports: JanitorAccountReport[];
}

const runtime: JanitorRuntimeState = {
  running: false,
  paused: false,
  cancelled: false,
  processed: 0,
  total: 0,
  startedAt: null,
  finishedAt: null,
  reports: [],
};

function getProtectedDestinationTokens(): Set<string> {
  return listProtectedDestinationTokens();
}

async function waitWhilePaused(): Promise<void> {
  while (runtime.paused && !runtime.cancelled) {
    await new Promise((r) => setTimeout(r, 350));
  }
}

export function getJanitorStatus(): JanitorRuntimeState {
  return { ...runtime, reports: [...runtime.reports] };
}

export function pauseJanitor(paused: boolean): JanitorRuntimeState {
  runtime.paused = paused;
  emitSseEvent('janitor_progress', {
    running: runtime.running,
    paused: runtime.paused,
    processed: runtime.processed,
    total: runtime.total,
  });
  return getJanitorStatus();
}

export function cancelJanitor(): JanitorRuntimeState {
  runtime.cancelled = true;
  runtime.paused = false;
  return getJanitorStatus();
}

export async function startAccountJanitor(opts: JanitorOptions): Promise<JanitorRuntimeState> {
  if (runtime.running) {
    throw new Error('تنظيف الحسابات قيد التشغيل بالفعل — انتظر انتهاءه أو أوقفه أولاً.');
  }

  const all = listAccounts(false);
  let targets = all;
  if (Array.isArray(opts.accountIds) && opts.accountIds.length > 0) {
    const idSet = new Set(opts.accountIds);
    targets = all.filter((a) => idSet.has(a.id));
  } else if (opts.poolId) {
    targets = all.filter((a) => a.poolId === opts.poolId);
  }
  targets = targets.filter((a) => a.role !== 'reserve'); // Decision #1: reserve strictly isolated

  runtime.running = true;
  runtime.paused = false;
  runtime.cancelled = false;
  runtime.processed = 0;
  runtime.total = targets.length;
  runtime.startedAt = new Date().toISOString();
  runtime.finishedAt = null;
  runtime.reports = [];

  const protectedDestinations = opts.excludeDestinations !== false ? getProtectedDestinationTokens() : new Set<string>();
  const keepLatest = Math.max(0, Math.min(50, Number(opts.keepLatestGroups) || 0));
  const minDelayMs = Math.max(0, Math.min(30, Number(opts.minDelaySec) || 0)) * 1000;
  const maxDelayMs = Math.max(minDelayMs, Math.min(60, Number(opts.maxDelaySec) || 0) * 1000);

  emitSseEvent('janitor_progress', {
    running: true,
    paused: false,
    processed: 0,
    total: targets.length,
    done: targets.length === 0,
  });

  // Execute synchronously for concise batches or await completion directly
  try {
    for (let i = 0; i < targets.length; i += 1) {
      await waitWhilePaused();
      const acc = getAccountById(targets[i].id, false) ?? targets[i];

      if (runtime.cancelled) {
        runtime.reports.push({
          accountId: acc.id,
          phone: acc.phone,
          status: 'cancelled',
          groupsLeft: 0,
          groupsProtected: 0,
          messagesDeleted: 0,
          dmsCleared: 0,
          contactsDeleted: 0,
          sessionsReset: false,
          cacheCleared: false,
        });
        continue;
      }

      const acquired = tryAcquireAccountLock(acc.id, { owner: 'janitor', module: 'janitor' });
      if (!acquired) {
        const lockInfo = getAccountLockInfo(acc.id);
        runtime.reports.push({
          accountId: acc.id,
          phone: acc.phone,
          status: 'skipped_locked',
          groupsLeft: 0,
          groupsProtected: 0,
          messagesDeleted: 0,
          dmsCleared: 0,
          contactsDeleted: 0,
          sessionsReset: false,
          cacheCleared: false,
          error: `الحساب مشغول بعملية أخرى (${lockInfo?.module ?? 'other'})`,
        });
        runtime.processed += 1;
        emitSseEvent('janitor_progress', {
          running: true,
          paused: runtime.paused,
          processed: runtime.processed,
          total: targets.length,
          phone: acc.phone,
          status: 'skipped_locked',
        });
        continue;
      }

      const rep: JanitorAccountReport = {
        accountId: acc.id,
        phone: acc.phone,
        status: 'ok',
        groupsLeft: 0,
        groupsProtected: 0,
        messagesDeleted: 0,
        dmsCleared: 0,
        contactsDeleted: 0,
        sessionsReset: false,
        cacheCleared: false,
      };

      try {
        if (opts.clearLocalCache) {
          rep.cacheCleared = true;
          upsertAccount({ ...acc, lastCheckedAt: new Date().toISOString() });
        }

        if (acc.hasConnectedSession) {
          await withAccountClient(acc.id, async (client) => {
            if (opts.leaveRandomGroups || opts.clearDmChats || opts.deleteMyOldMessages) {
              const dialogs = await client.getDialogs({ limit: 40 });
              const groupDialogs = dialogs.filter((d) => d.isGroup || d.isChannel);

              if (opts.leaveRandomGroups) {
                const candidates = groupDialogs.slice(keepLatest);
                for (const d of candidates) {
                  const ent = d.entity as { username?: string } | undefined;
                  const u = String(ent?.username || '').toLowerCase();
                  const idStr = String(d.id || '').toLowerCase();
                  if ((u && protectedDestinations.has(u)) || (idStr && protectedDestinations.has(idStr))) {
                    rep.groupsProtected += 1;
                    continue;
                  }
                  try {
                    if (d.entity) {
                      await client.invoke(new Api.channels.LeaveChannel({ channel: d.entity }));
                      rep.groupsLeft += 1;
                    }
                  } catch {
                    // ignore non-channel chats
                  }
                }
              }

              if (opts.clearDmChats) {
                const dmDialogs = dialogs.filter((d) => d.isUser && !d.entity?.['bot' as keyof typeof d.entity]).slice(0, 10);
                for (const d of dmDialogs) {
                  try {
                    if (d.inputEntity) {
                      await client.invoke(
                        new Api.messages.DeleteHistory({
                          peer: d.inputEntity,
                          maxId: 0,
                          justClear: true,
                          revoke: false,
                        })
                      );
                      rep.dmsCleared += 1;
                    }
                  } catch {
                    // ignore
                  }
                }
              }

              if (opts.deleteMyOldMessages) {
                for (const d of groupDialogs.slice(0, 5)) {
                  try {
                    if (!d.inputEntity) continue;
                    const msgs = await client.getMessages(d.inputEntity, { limit: 10, fromUser: 'me' });
                    const ids = msgs.map((m) => m.id).filter((id) => Number.isFinite(id));
                    if (ids.length > 0) {
                      await client.deleteMessages(d.inputEntity, ids, { revoke: true });
                      rep.messagesDeleted += ids.length;
                    }
                  } catch {
                    // ignore
                  }
                }
              }
            }

            if (opts.deleteAutoContacts) {
              const res = await client.invoke(new Api.contacts.GetContacts({ hash: 0 as unknown as Api.long }));
              if (res instanceof Api.contacts.Contacts && res.users.length > 0) {
                const toDelete = res.users
                  .filter((u): u is Api.User => u instanceof Api.User && !u.mutualContact)
                  .slice(0, 30)
                  .map((u) => new Api.InputUser({ userId: u.id, accessHash: u.accessHash ?? (0n as unknown as Api.long) }));
                if (toDelete.length > 0) {
                  await client.invoke(new Api.contacts.DeleteContacts({ id: toDelete }));
                  rep.contactsDeleted = toDelete.length;
                }
              }
            }

            if (opts.resetCorruptedSessions) {
              // Api.auth.ResetAuthorizations always preserves the current session
              await client.invoke(new Api.auth.ResetAuthorizations());
              rep.sessionsReset = true;
              upsertAccount({ ...acc, unknownSessionsCount: 0 });
            }
          });
        }

        appendLogEntry(
          'System',
          acc.phone,
          `تنظيف Janitor: مغادرة ${rep.groupsLeft} مجموعة (محمية: ${rep.groupsProtected}) · DM: ${rep.dmsCleared} · جهات اتصال: ${rep.contactsDeleted}`,
          'info'
        );
      } catch (err) {
        rep.status = 'error';
        rep.error = err instanceof Error ? err.message : 'تعذر تنفيذ التنظيف';
      } finally {
        releaseAccountLock(acc.id, 'janitor');
      }

      runtime.reports.push(rep);
      runtime.processed += 1;
      emitSseEvent('janitor_progress', {
        running: true,
        paused: runtime.paused,
        processed: runtime.processed,
        total: targets.length,
        phone: acc.phone,
        status: rep.status,
      });

      if (maxDelayMs > 0 && i < targets.length - 1 && !runtime.cancelled) {
        const waitMs = minDelayMs + Math.floor(Math.random() * Math.max(1, maxDelayMs - minDelayMs));
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  } finally {
    runtime.running = false;
    runtime.paused = false;
    runtime.finishedAt = new Date().toISOString();
    emitSseEvent('janitor_progress', {
      running: false,
      paused: false,
      processed: runtime.processed,
      total: targets.length,
      done: true,
    });
  }

  return getJanitorStatus();
}
