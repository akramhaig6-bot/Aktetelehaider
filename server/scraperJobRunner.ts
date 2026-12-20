import { Api } from 'telegram';
import {
  appendLogEntry,
  getAccountById,
  growthRepo,
  incrementAccountJoinCount,
  incrementDailyStat,
  listLeads,
  runWithWorkspaceScope,
  scraperRepo,
  upsertLeads,
  getCurrentWorkspaceId,
} from './db';
import { releaseAccountLock, tryAcquireAccountLock } from './accountBusyLock';
import { withAccountClient } from './telegramService';
import {
  buildBomCsv,
  classifyPhoneSyntax,
  passesScrapeOptionsPure,
  sortScrapedLeads,
  timeWindowToCutoffEpoch,
  type ScrapeTimeWindow,
} from '../src/engine/scraperLogic';
import { parseTelegramInviteHash } from '../src/engine/omniLogic';
import type { AudienceLead, PhoneCheckRunSummary, ScrapeExtractOptions, ScrapeJobRecord } from '../src/types/omni';

interface JobController {
  paused: boolean;
  cancelled: boolean;
  liveFilters: ScrapeExtractOptions;
}

const activeControllers = new Map<string, JobController>();

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function mapUserRich(
  u: Api.User,
  sourceGroup: string,
  meta: {
    recentMessage?: string;
    role?: AudienceLead['role'];
    isAdmin?: boolean;
    messageCount?: number;
    lastMessageDate?: string;
    jobId?: string;
    dbId?: string | null;
    tags?: string[];
  } = {}
): AudienceLead {
  let lastSeen: AudienceLead['lastSeen'] = 'hidden';
  if (u.status instanceof Api.UserStatusOnline) lastSeen = 'online';
  else if (u.status instanceof Api.UserStatusRecently) lastSeen = 'recently';
  else if (u.status instanceof Api.UserStatusLastWeek) lastSeen = 'week';
  else if (u.status instanceof Api.UserStatusLastMonth) lastSeen = 'month';
  else if (u.status instanceof Api.UserStatusOffline) {
    const diffHours = (Date.now() / 1000 - u.status.wasOnline) / 3600;
    if (diffHours <= 24) lastSeen = '24h';
    else if (diffHours <= 72) lastSeen = '3d';
    else if (diffHours <= 168) lastSeen = 'week';
    else if (diffHours <= 720) lastSeen = 'month';
    else lastSeen = 'long_ago';
  }

  return {
    id: meta.dbId ? `lead-${meta.dbId}-${u.id.toString()}` : `lead-${u.id.toString()}`,
    userId: u.id.toString(),
    username: u.username ? `@${u.username}` : '',
    displayName: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || u.id.toString(),
    firstName: u.firstName || undefined,
    lastName: u.lastName || undefined,
    bio: '',
    phone: u.phone ? `+${u.phone}` : undefined,
    isBot: Boolean(u.bot),
    isAdmin: Boolean(meta.isAdmin || meta.role === 'owner' || meta.role === 'admin'),
    isDeleted: Boolean(u.deleted),
    hasPhoto: Boolean(u.photo),
    isPremium: Boolean(u.premium),
    lastSeen,
    sourceGroup,
    recentMessage: meta.recentMessage,
    role: meta.role ?? 'member',
    messageCount: meta.messageCount ?? 0,
    lastMessageDate: meta.lastMessageDate,
    scrapedAt: new Date().toISOString(),
    jobId: meta.jobId,
    dbId: meta.dbId ?? undefined,
    tags: meta.tags && meta.tags.length > 0 ? meta.tags : undefined,
    inDmFallbackQueue: false,
  };
}

function passesScrapeOptions(lead: AudienceLead, opts: ScrapeExtractOptions): boolean {
  return passesScrapeOptionsPure(lead, opts);
}

async function waitWhilePaused(ctrl: JobController): Promise<boolean> {
  while (ctrl.paused && !ctrl.cancelled) {
    await sleep(500);
  }
  return ctrl.cancelled;
}

function buildPreviewSummary(raw: AudienceLead[]): NonNullable<ScrapeJobRecord['previewSummary']> {
  const byLastSeen: Record<string, number> = {};
  let withUsername = 0;
  let withPhone = 0;
  let withPhoto = 0;
  let bots = 0;
  let premium = 0;
  for (const l of raw) {
    if (l.username.trim()) withUsername++;
    if (l.phone && l.phone.trim()) withPhone++;
    if (l.hasPhoto) withPhoto++;
    if (l.isBot) bots++;
    if (l.isPremium) premium++;
    byLastSeen[l.lastSeen] = (byLastSeen[l.lastSeen] ?? 0) + 1;
  }
  return { totalScanned: raw.length, withUsername, withPhone, withPhoto, bots, premium, byLastSeen };
}

async function extractFromSingleTarget(params: {
  accountId: string;
  target: string;
  job: ScrapeJobRecord;
  ctrl: JobController;
  delayMs: number;
  maxLimit: number;
  dbId: string | null;
}): Promise<{ leads: AudienceLead[]; pageCapHit: boolean }> {
  const { accountId, target, job, ctrl, delayMs, maxLimit, dbId } = params;
  const baseCutoff = timeWindowToCutoffEpoch(job.timeWindow as ScrapeTimeWindow);
  const customFromEpoch = job.filters.dateFrom ? Math.floor(Date.parse(`${job.filters.dateFrom}T00:00:00Z`) / 1000) : NaN;
  const customToEpoch = job.filters.dateTo ? Math.floor(Date.parse(`${job.filters.dateTo}T23:59:59Z`) / 1000) : NaN;
  const cutoffEpoch =
    Number.isFinite(customFromEpoch) && customFromEpoch > 0
      ? (baseCutoff ? Math.max(baseCutoff, customFromEpoch) : customFromEpoch)
      : baseCutoff;
  const maxEpoch = Number.isFinite(customToEpoch) && customToEpoch > 0 ? customToEpoch : null;
  let pageCapHit = false;

  const result = await withAccountClient(accountId, async (client) => {
    const collected = new Map<string, AudienceLead>();
    const meta = (extra: Partial<Parameters<typeof mapUserRich>[2]> = {}) => ({
      jobId: job.id,
      dbId,
      tags: job.tags,
      ...extra,
    });

    if (job.mode === 'my_dialogs') {
      const dialogs = await client.getDialogs({ limit: Math.min(200, maxLimit) });
      for (const d of dialogs) {
        if (await waitWhilePaused(ctrl)) break;
        if (collected.size >= maxLimit) break;
        if (d.entity instanceof Api.User && !collected.has(d.entity.id.toString())) {
          collected.set(d.entity.id.toString(), mapUserRich(d.entity, 'my_dialogs', meta({ role: 'member' })));
        }
      }
      try {
        const contacts = await client.invoke(new Api.contacts.GetContacts({ hash: BigInt(0) as unknown as Api.long }));
        if (contacts instanceof Api.contacts.Contacts) {
          for (const u of contacts.users) {
            if (collected.size >= maxLimit) break;
            if (u instanceof Api.User && !collected.has(u.id.toString())) {
              collected.set(u.id.toString(), mapUserRich(u, 'my_contacts', meta({ role: 'member' })));
            }
          }
        }
      } catch {
        // non-fatal
      }
      return Array.from(collected.values());
    }

    let joinedByRunner = false;
    let entity: Api.TypeEntityLike;
    const inviteHash = parseTelegramInviteHash(target.trim());
    const accSnapshot = getAccountById(accountId, false);
    const canJoinMore =
      !accSnapshot || (accSnapshot.dailyJoinsUsed ?? 0) < (accSnapshot.dailyJoinsCap ?? 15);

    if (job.autoJoin && inviteHash) {
      if (canJoinMore) {
        try {
          await client.invoke(new Api.messages.ImportChatInvite({ hash: inviteHash }));
          incrementAccountJoinCount(accountId, 1);
          joinedByRunner = true;
        } catch {
          // may already be joined
        }
      }
      const checked = await client.invoke(new Api.messages.CheckChatInvite({ hash: inviteHash }));
      if (checked instanceof Api.ChatInviteAlready) entity = checked.chat;
      else if (checked instanceof Api.ChatInvitePeek) entity = checked.chat;
      else throw new Error('تعذر الدخول إلى رابط الدعوة الخاص (تحقق من سقف الانضمام اليومي).');
    } else {
      entity = await client.getEntity(target.trim());
      if (job.autoJoin && canJoinMore && entity instanceof Api.Channel && entity.left) {
        try {
          await client.invoke(new Api.channels.JoinChannel({ channel: entity }));
          incrementAccountJoinCount(accountId, 1);
          joinedByRunner = true;
        } catch {
          // non-fatal
        }
      }
    }

    const scanDepth = Math.max(10, Math.min(1000, Number(ctrl.liveFilters.scanDepthPosts) || Math.min(30, Math.ceil(maxLimit / 15))));

    try {
    if (job.mode === 'channel_comments') {
      let discussionPeer: Api.TypeEntityLike = entity;
      try {
        if (entity instanceof Api.Channel && entity.broadcast) {
          const full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
          const linkedId = (full.fullChat as { linkedChatId?: { toString(): string } }).linkedChatId;
          if (linkedId) discussionPeer = await client.getEntity(Number(`-100${linkedId.toString()}`));
        }
      } catch {
        // fallback directly to entity
      }
      const msgs = await client.getMessages(discussionPeer, { limit: Math.min(1000, Math.max(scanDepth, maxLimit * 2)) });
      const engTypes = ctrl.liveFilters.engagementTypes;
      for (const m of msgs) {
        if (await waitWhilePaused(ctrl)) break;
        if (cutoffEpoch && m.date && m.date < cutoffEpoch) break;
        if (maxEpoch && m.date && m.date > maxEpoch) continue;
        if (collected.size >= maxLimit) break;
        if (engTypes && engTypes.length > 0 && !engTypes.includes('comment') && !engTypes.includes('reply')) {
          continue;
        }
        const sender = await m.getSender().catch(() => null);
        if (sender instanceof Api.User) {
          const id = sender.id.toString();
          const prev = collected.get(id);
          if (prev) {
            prev.messageCount = (prev.messageCount ?? 1) + 1;
          } else {
            collected.set(id, mapUserRich(sender, target, meta({
              recentMessage: m.message,
              role: 'commenter',
              messageCount: 1,
              lastMessageDate: m.date ? new Date(m.date * 1000).toISOString() : undefined,
            })));
          }
        }
      }
    } else if (job.mode === 'channel_reactions') {
      const emojiFilter = (ctrl.liveFilters.reactionEmoji || '').trim();
      const posts = await client.getMessages(entity, { limit: scanDepth });
      for (const p of posts) {
        if (await waitWhilePaused(ctrl)) break;
        if (cutoffEpoch && p.date && p.date < cutoffEpoch) break;
        if (maxEpoch && p.date && p.date > maxEpoch) continue;
        if (collected.size >= maxLimit) break;
        if (!p.reactions?.results?.length) continue;
        try {
          const rx = await client.invoke(new Api.messages.GetMessageReactionsList({
            peer: entity,
            id: p.id,
            reaction: emojiFilter ? new Api.ReactionEmoji({ emoticon: emojiFilter }) : undefined,
            limit: Math.min(100, maxLimit - collected.size),
          }));
          for (const u of rx.users) {
            if (u instanceof Api.User && !collected.has(u.id.toString())) {
              collected.set(u.id.toString(), mapUserRich(u, target, meta({ role: 'reactor' })));
            }
          }
          await sleep(Math.max(250, delayMs));
        } catch {
          // reactions list may be restricted on some channels
        }
      }
    } else if (job.mode === 'repliers_forwarders') {
      // C3: Extract repliers and visible forward origins (subject to MTProto privacy rules)
      const engTypes = ctrl.liveFilters.engagementTypes;
      const wantReplies = !engTypes || engTypes.length === 0 || engTypes.includes('reply') || engTypes.includes('comment');
      const wantForwards = !engTypes || engTypes.length === 0 || engTypes.includes('forward');
      const msgs = await client.getMessages(entity, { limit: Math.min(1000, Math.max(scanDepth, maxLimit * 2)) });
      for (const m of msgs) {
        if (await waitWhilePaused(ctrl)) break;
        if (cutoffEpoch && m.date && m.date < cutoffEpoch) break;
        if (maxEpoch && m.date && m.date > maxEpoch) continue;
        if (collected.size >= maxLimit) break;

        if (wantReplies && m.replyTo) {
          const sender = await m.getSender().catch(() => null);
          if (sender instanceof Api.User) {
            const id = sender.id.toString();
            const prev = collected.get(id);
            if (prev) prev.messageCount = (prev.messageCount ?? 1) + 1;
            else collected.set(id, mapUserRich(sender, target, meta({
              recentMessage: m.message,
              role: 'commenter',
              messageCount: 1,
              lastMessageDate: m.date ? new Date(m.date * 1000).toISOString() : undefined,
            })));
          }
        }
        if (wantForwards && m.fwdFrom?.fromId instanceof Api.PeerUser) {
          const fwdUserId = m.fwdFrom.fromId.userId.toString();
          if (!collected.has(fwdUserId)) {
            try {
              const fwdEntity = await client.getEntity(m.fwdFrom.fromId);
              if (fwdEntity instanceof Api.User) {
                collected.set(fwdUserId, mapUserRich(fwdEntity, target, meta({
                  recentMessage: m.message,
                  role: 'writer',
                  messageCount: 1,
                })));
              }
            } catch {
              // MTProto privacy hides forwarder profile
            }
          }
        }
      }
    } else if (job.mode === 'keyword_history') {
      const q = (job.filters.keywordQuery || '').trim();
      const searchMsgs = await client.invoke(new Api.messages.Search({
        peer: entity,
        q: q || '',
        filter: new Api.InputMessagesFilterEmpty(),
        minDate: cutoffEpoch ?? 0,
        maxDate: 0,
        offsetId: 0,
        addOffset: 0,
        limit: Math.min(100, maxLimit),
        maxId: 0,
        minId: 0,
        hash: BigInt(0) as unknown as Api.long,
      }));
      const usersMap = new Map<string, Api.User>();
      if ('users' in searchMsgs && Array.isArray(searchMsgs.users)) {
        for (const u of searchMsgs.users) {
          if (u instanceof Api.User) usersMap.set(u.id.toString(), u);
        }
      }
      if ('messages' in searchMsgs && Array.isArray(searchMsgs.messages)) {
        for (const m of searchMsgs.messages) {
          if (collected.size >= maxLimit) break;
          if (!(m instanceof Api.Message) || !(m.fromId instanceof Api.PeerUser)) continue;
          const uid = m.fromId.userId.toString();
          const u = usersMap.get(uid);
          if (!u) continue;
          const prev = collected.get(uid);
          if (prev) prev.messageCount = (prev.messageCount ?? 1) + 1;
          else collected.set(uid, mapUserRich(u, target, meta({
            recentMessage: m.message,
            role: 'writer',
            messageCount: 1,
            lastMessageDate: m.date ? new Date(m.date * 1000).toISOString() : undefined,
          })));
        }
      }
    } else if (job.mode === 'forum_topics') {
      try {
        const topicsRes = await client.invoke(new Api.channels.GetForumTopics({
          channel: entity,
          offsetDate: 0,
          offsetId: 0,
          offsetTopic: 0,
          limit: 20,
        }));
        const topicIds = topicsRes.topics
          .map((t: Api.TypeForumTopic) => ('id' in t ? Number(t.id) : 0))
          .filter((id: number) => id > 0);
        for (const tid of topicIds) {
          if (await waitWhilePaused(ctrl)) break;
          if (collected.size >= maxLimit) break;
          const msgs = await client.getMessages(entity, { limit: Math.min(50, maxLimit), replyTo: tid });
          for (const m of msgs) {
            if (cutoffEpoch && m.date && m.date < cutoffEpoch) continue;
            if (maxEpoch && m.date && m.date > maxEpoch) continue;
            if (collected.size >= maxLimit) break;
            const sender = await m.getSender().catch(() => null);
            if (sender instanceof Api.User) {
              const id = sender.id.toString();
              const prev = collected.get(id);
              if (prev) prev.messageCount = (prev.messageCount ?? 1) + 1;
              else collected.set(id, mapUserRich(sender, target, meta({
                recentMessage: m.message,
                role: 'writer',
                messageCount: 1,
                lastMessageDate: m.date ? new Date(m.date * 1000).toISOString() : undefined,
              })));
            }
          }
          await sleep(Math.max(200, delayMs));
        }
      } catch {
        // Fallback to message history if chat is not a forum
        const msgs = await client.getMessages(entity, { limit: Math.min(300, maxLimit) });
        for (const m of msgs) {
          if (cutoffEpoch && m.date && m.date < cutoffEpoch) break;
          if (maxEpoch && m.date && m.date > maxEpoch) continue;
          if (collected.size >= maxLimit) break;
          const sender = await m.getSender().catch(() => null);
          if (sender instanceof Api.User && !collected.has(sender.id.toString())) {
            collected.set(sender.id.toString(), mapUserRich(sender, target, meta({ recentMessage: m.message, role: 'writer', messageCount: 1 })));
          }
        }
      }
    } else if (job.mode === 'message_history' || job.mode === 'active_writers') {
      const scanLimit = Math.min(1000, maxLimit * 3);
      const msgs = await client.getMessages(entity, { limit: scanLimit });
      if (msgs.length >= 1000) pageCapHit = true;
      for (const m of msgs) {
        if (await waitWhilePaused(ctrl)) break;
        if (cutoffEpoch && m.date && m.date < cutoffEpoch) break;
        if (maxEpoch && m.date && m.date > maxEpoch) continue;
        const sender = await m.getSender().catch(() => null);
        if (sender instanceof Api.User) {
          const id = sender.id.toString();
          const prev = collected.get(id);
          if (prev) {
            prev.messageCount = (prev.messageCount ?? 1) + 1;
          } else if (collected.size < maxLimit) {
            collected.set(id, mapUserRich(sender, target, meta({
              recentMessage: m.message,
              role: 'writer',
              messageCount: 1,
              lastMessageDate: m.date ? new Date(m.date * 1000).toISOString() : undefined,
            })));
          }
        }
      }
    } else if (job.mode === 'alpha_numeric') {
      const prefixes = [
        'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
        'ا', 'أ', 'ب', 'ت', 'ج', 'ح', 'خ', 'د', 'ر', 'س', 'ش', 'ص', 'ع', 'ف', 'ق', 'ك', 'ل', 'م', 'ن', 'ه', 'و', 'ي',
        '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
      ];
      for (const q of prefixes) {
        if (await waitWhilePaused(ctrl)) break;
        if (collected.size >= maxLimit) break;
        const chunk = await client.getParticipants(entity, {
          limit: Math.min(200, maxLimit - collected.size),
          filter: new Api.ChannelParticipantsSearch({ q }),
        });
        for (const u of chunk) {
          if (u instanceof Api.User && !collected.has(u.id.toString())) {
            collected.set(u.id.toString(), mapUserRich(u, target, meta({ role: 'member' })));
          }
        }
        await sleep(Math.max(200, delayMs));
      }
    } else if (job.mode === 'admins_only') {
      const res = await client.invoke(new Api.channels.GetParticipants({
        channel: entity,
        filter: new Api.ChannelParticipantsAdmins(),
        offset: 0,
        limit: Math.min(200, maxLimit),
        hash: BigInt(0) as unknown as Api.long,
      }));
      if (res instanceof Api.channels.ChannelParticipants) {
        const roleByUserId = new Map<string, 'owner' | 'admin'>();
        for (const p of res.participants) {
          if (p instanceof Api.ChannelParticipantCreator) roleByUserId.set(p.userId.toString(), 'owner');
          else if (p instanceof Api.ChannelParticipantAdmin) roleByUserId.set(p.userId.toString(), 'admin');
        }
        for (const u of res.users) {
          if (u instanceof Api.User && !collected.has(u.id.toString())) {
            const role = roleByUserId.get(u.id.toString()) ?? 'admin';
            collected.set(u.id.toString(), mapUserRich(u, target, meta({ role, isAdmin: true })));
          }
        }
      }
    } else {
      // public_list, bulk_urls, common_members individual pass
      let offset = 0;
      while (collected.size < maxLimit) {
        if (await waitWhilePaused(ctrl)) break;
        const batchSize = Math.min(200, maxLimit - collected.size);
        const participants = await client.getParticipants(entity, {
          limit: batchSize,
          offset,
          filter: new Api.ChannelParticipantsSearch({ q: '' }),
        });
        if (!participants || participants.length === 0) break;
        for (const u of participants) {
          if (u instanceof Api.User && !collected.has(u.id.toString())) {
            collected.set(u.id.toString(), mapUserRich(u, target, meta({ role: 'member' })));
          }
        }
        offset += participants.length;
        if (participants.length < batchSize) break;
        if (offset >= 10000) {
          pageCapHit = true;
          break;
        }
        await sleep(Math.max(250, delayMs));
      }
    }

    } finally {
      if (job.autoLeave && joinedByRunner && entity instanceof Api.Channel) {
        try {
          await client.invoke(new Api.channels.LeaveChannel({ channel: entity }));
        } catch {
          // non-fatal
        }
      }
    }

    return Array.from(collected.values());
  });

  return { leads: result, pageCapHit };
}

export function startScrapeJobAsync(jobId: string, explicitWorkspaceId?: string): void {
  const wsId = explicitWorkspaceId || getCurrentWorkspaceId();
  if (activeControllers.has(jobId)) return;

  const initialJob = scraperRepo.getJobById(jobId, wsId);
  const ctrl: JobController = {
    paused: false,
    cancelled: false,
    liveFilters: { ...(initialJob?.filters || {}) },
  };
  activeControllers.set(jobId, ctrl);

  setTimeout(() => {
    runWithWorkspaceScope(wsId, async () => {
      const job = scraperRepo.getJobById(jobId, wsId);
      if (!job) {
        activeControllers.delete(jobId);
        return;
      }

      const settings = scraperRepo.getScraperSettings(wsId);
      const runningCount = scraperRepo.listJobs(50, wsId).filter((j) => j.status === 'running' && j.id !== jobId).length;
      if (runningCount >= settings.maxConcurrentJobs) {
        scraperRepo.updateJobProgress(jobId, {
          status: 'pending',
          errorMessage: `بانتظار توفر خانة توازي (الحد الأقصى ${settings.maxConcurrentJobs} مهام متزامنة).`,
        }, wsId);
        activeControllers.delete(jobId);
        return;
      }

      if (job.accountIds.length === 0) {
        scraperRepo.updateJobProgress(jobId, {
          status: 'failed',
          errorMessage: 'لا يوجد حساب متصل محدد لهذه المهمة. اربط حساب MTProto في مركز الحسابات أولاً.',
          finishedAt: new Date().toISOString(),
        }, wsId);
        activeControllers.delete(jobId);
        return;
      }

      const targets = job.mode === 'my_dialogs' ? ['my_dialogs'] : job.targets.map((t) => t.trim()).filter(Boolean);
      if (targets.length === 0) {
        scraperRepo.updateJobProgress(jobId, {
          status: 'failed',
          errorMessage: 'لا توجد أهداف (روابط أو معرفات مجموعات) محددة للمهمة.',
          finishedAt: new Date().toISOString(),
        }, wsId);
        activeControllers.delete(jobId);
        return;
      }

      let dbId = job.targetDbId;
      if (!job.dryRun && !dbId && job.targetDbName.trim()) {
        const created = scraperRepo.createDatabase({
          name: job.targetDbName.trim(),
          tags: job.tags,
          provenance: { jobId: job.id, mode: job.mode, targets, timeWindow: job.timeWindow, filters: job.filters },
        }, wsId);
        dbId = created.id;
        scraperRepo.updateJobProgress(jobId, { targetDbId: dbId }, wsId);
      }

      scraperRepo.updateJobProgress(jobId, {
        status: 'running',
        startedAt: new Date().toISOString(),
        errorMessage: '',
      }, wsId);

      const existingIds = new Set(listLeads().map((l) => l.userId));
      const allRaw: AudienceLead[] = [];
      const targetUserSets: Array<Set<string>> = [];
      let errorCount = 0;
      let duplicatedCount = 0;
      let excludedCount = 0;
      let pageCapHit = false;
      const errors: string[] = [];

      for (let i = 0; i < targets.length; i++) {
        if (await waitWhilePaused(ctrl)) {
          scraperRepo.updateJobProgress(jobId, {
            status: 'cancelled',
            finishedAt: new Date().toISOString(),
            currentTarget: '',
          }, wsId);
          activeControllers.delete(jobId);
          return;
        }
        const target = targets[i];
        const accId = job.accountIds[i % job.accountIds.length];
        scraperRepo.updateJobProgress(jobId, { currentTarget: target }, wsId);

        let success = false;
        let lastErr = '';
        const lockOwner = `scraper:${jobId}`;
        if (!tryAcquireAccountLock(accId, { owner: lockOwner, module: 'scraper' })) {
          const fallbackAcc = job.accountIds.find((candidate) =>
            candidate !== accId && tryAcquireAccountLock(candidate, { owner: lockOwner, module: 'scraper' })
          );
          if (!fallbackAcc) {
            growthRepo.appendAudit({
              actorAccountId: accId,
              destinationHandle: target,
              action: 'busy_lock_skip',
              outcome: 'skipped',
              detailsAr: `تخطٍ مؤقت للهدف ${target}: الحساب منشغل بعملية أخرى (account_busy_lock).`,
            });
            errorCount++;
            errors.push(`${target}: الحساب منشغل بعملية أخرى`);
            scraperRepo.updateJobProgress(jobId, { collectedCount: allRaw.length, errorCount, pageCapHit }, wsId);
            continue;
          }
          const jobFetchDelayMs =
            job.filters.fetchDelayMs !== undefined && Number.isFinite(Number(job.filters.fetchDelayMs))
              ? Math.max(100, Math.min(10000, Math.round(Number(job.filters.fetchDelayMs))))
              : settings.fetchDelayMs;
          try {
            const res = await extractFromSingleTarget({
              accountId: fallbackAcc,
              target,
              job,
              ctrl,
              delayMs: jobFetchDelayMs,
              maxLimit: job.targetLimit,
              dbId,
            });
            if (res.pageCapHit) pageCapHit = true;
            if (job.mode === 'common_members') {
              targetUserSets.push(new Set(res.leads.map((l) => l.userId)));
            }
            allRaw.push(...res.leads);
            success = true;
          } catch (err) {
            lastErr = err instanceof Error ? err.message : 'فشل سحب الهدف';
          } finally {
            releaseAccountLock(fallbackAcc, lockOwner);
          }
        } else {
          const jobFetchDelayMs =
            job.filters.fetchDelayMs !== undefined && Number.isFinite(Number(job.filters.fetchDelayMs))
              ? Math.max(100, Math.min(10000, Math.round(Number(job.filters.fetchDelayMs))))
              : settings.fetchDelayMs;
          const jobMaxRetries =
            job.filters.maxRetries !== undefined && Number.isFinite(Number(job.filters.maxRetries))
              ? Math.max(0, Math.min(10, Math.round(Number(job.filters.maxRetries))))
              : settings.maxRetries;
          try {
            for (let attempt = 0; attempt <= jobMaxRetries; attempt++) {
              try {
                const res = await extractFromSingleTarget({
                  accountId: accId,
                  target,
                  job,
                  ctrl,
                  delayMs: jobFetchDelayMs,
                  maxLimit: job.targetLimit,
                  dbId,
                });
                if (res.pageCapHit) pageCapHit = true;
                if (job.mode === 'common_members') {
                  targetUserSets.push(new Set(res.leads.map((l) => l.userId)));
                }
                allRaw.push(...res.leads);
                success = true;
                break;
              } catch (err) {
                lastErr = err instanceof Error ? err.message : 'فشل سحب الهدف';
                if (attempt < jobMaxRetries) await sleep(1000 * (attempt + 1));
              }
            }
          } finally {
            releaseAccountLock(accId, lockOwner);
          }
        }
        if (!success) {
          errorCount++;
          errors.push(`${target}: ${lastErr}`);
        }
        scraperRepo.updateJobProgress(jobId, {
          collectedCount: allRaw.length,
          errorCount,
          pageCapHit,
        }, wsId);
        const stopLimit =
          job.filters.maxErrorsStopLimit !== undefined && Number.isFinite(Number(job.filters.maxErrorsStopLimit))
            ? Math.max(1, Math.min(100, Math.round(Number(job.filters.maxErrorsStopLimit))))
            : 0;
        if (stopLimit > 0 && errorCount >= stopLimit) {
          errors.push(`توقفت المهمة تلقائياً بعد بلوغ حد الأخطاء (${stopLimit}).`);
          break;
        }
      }

      // Apply common_members intersection across all target sets
      let candidateList = allRaw;
      if (job.mode === 'common_members' && targetUserSets.length >= 2) {
        const commonIds = new Set<string>(
          Array.from(targetUserSets[0]).filter((id) => targetUserSets.every((s) => s.has(id)))
        );
        const dedupCommon = new Map<string, AudienceLead>();
        for (const l of allRaw) {
          if (commonIds.has(l.userId) && !dedupCommon.has(l.userId)) dedupCommon.set(l.userId, l);
        }
        candidateList = Array.from(dedupCommon.values());
      } else {
        const uniq = new Map<string, AudienceLead>();
        for (const l of allRaw) {
          if (uniq.has(l.userId) || existingIds.has(l.userId)) duplicatedCount++;
          if (!uniq.has(l.userId)) uniq.set(l.userId, l);
        }
        candidateList = Array.from(uniq.values());
      }

      const previewSummary = buildPreviewSummary(candidateList);
      const effectiveBatchFilter = (l: AudienceLead): boolean => {
        const perUrl = ctrl.liveFilters.perUrlFilters?.[l.sourceGroup];
        const merged = perUrl ? { ...ctrl.liveFilters, ...perUrl } : ctrl.liveFilters;
        return passesScrapeOptions(l, merged);
      };
      const filteredLeads = job.dryRun ? candidateList : candidateList.filter(effectiveBatchFilter);
      const finalLeads = sortScrapedLeads(filteredLeads, job.sortOrder || 'default');
      excludedCount = job.dryRun ? 0 : Math.max(0, candidateList.length - finalLeads.length);

      let savedExportId: string | null = null;
      if (!job.dryRun && finalLeads.length > 0) {
        upsertLeads(finalLeads);
        incrementDailyStat('scrapes', finalLeads.length);
        // C12: Automatically store export artifact for the Exports Manager
        const safeName = job.name.replace(/[^\w\u0600-\u06FF-]+/g, '_').slice(0, 40) || job.id;
        if (job.outputMode === 'separate_files') {
          const bySource = new Map<string, AudienceLead[]>();
          for (const l of finalLeads) {
            const key = l.sourceGroup || 'unknown';
            if (!bySource.has(key)) bySource.set(key, []);
            bySource.get(key)!.push(l);
          }
          for (const [src, list] of bySource.entries()) {
            const csv = buildBomCsv(list, { delimiter: ',', includeLinks: true, includePhone: true, withBom: true });
            const exp = scraperRepo.createExportRecord({
              name: `${job.name} — ${src}`,
              filename: `${safeName}-${src.replace(/[^a-zA-Z0-9_-]+/g, '_')}.csv`,
              format: 'csv',
              sourceJobId: job.id,
              sourceDbId: dbId,
              leadCount: list.length,
              contentText: csv,
            }, wsId);
            if (!savedExportId) savedExportId = exp.id;
          }
        } else if (job.outputMode === 'merge_per_type') {
          const byRole = new Map<string, AudienceLead[]>();
          for (const l of finalLeads) {
            const key = l.role || 'member';
            if (!byRole.has(key)) byRole.set(key, []);
            byRole.get(key)!.push(l);
          }
          for (const [role, list] of byRole.entries()) {
            const csv = buildBomCsv(list, { delimiter: ',', includeLinks: true, includePhone: true, withBom: true });
            const exp = scraperRepo.createExportRecord({
              name: `${job.name} — ${role}`,
              filename: `${safeName}-${role}.csv`,
              format: 'csv',
              sourceJobId: job.id,
              sourceDbId: dbId,
              leadCount: list.length,
              contentText: csv,
            }, wsId);
            if (!savedExportId) savedExportId = exp.id;
          }
        } else {
          const csv = buildBomCsv(finalLeads, { delimiter: ',', includeLinks: true, includePhone: true, withBom: true });
          const exp = scraperRepo.createExportRecord({
            name: job.name,
            filename: `${safeName}.csv`,
            format: 'csv',
            sourceJobId: job.id,
            sourceDbId: dbId,
            leadCount: finalLeads.length,
            contentText: csv,
          }, wsId);
          savedExportId = exp.id;
        }
      }

      const finalStatus: ScrapeJobRecord['status'] = ctrl.cancelled
        ? 'cancelled'
        : errorCount === targets.length
        ? 'failed'
        : errorCount > 0
        ? 'partial'
        : 'completed';

      scraperRepo.updateJobProgress(jobId, {
        status: finalStatus,
        collectedCount: finalLeads.length,
        excludedCount,
        duplicatedCount,
        errorCount,
        currentTarget: '',
        pageCapHit,
        previewSummary,
        exportId: savedExportId,
        errorMessage: errors.slice(0, 3).join(' | '),
        finishedAt: new Date().toISOString(),
      }, wsId);

      appendLogEntry(
        'System',
        job.accountIds[0] || 'scraper',
        job.dryRun
          ? `تشغيل تجريبي (${job.name}): تم فحص ${candidateList.length} سجل دون حفظ`
          : `مهمة جمع (${job.name}): ${finalStatus} — تم حفظ ${finalLeads.length} سجل`,
        finalStatus === 'failed' ? 'critical' : finalStatus === 'partial' ? 'warning' : 'success'
      );

      activeControllers.delete(jobId);
    });
  }, 50);
}

export function pauseScrapeJob(jobId: string): boolean {
  const ctrl = activeControllers.get(jobId);
  if (ctrl) ctrl.paused = true;
  scraperRepo.updateJobProgress(jobId, { status: 'paused' });
  return true;
}

export function resumeScrapeJob(jobId: string): boolean {
  const ctrl = activeControllers.get(jobId);
  if (ctrl) {
    ctrl.paused = false;
    scraperRepo.updateJobProgress(jobId, { status: 'running' });
    return true;
  }
  const job = scraperRepo.getJobById(jobId);
  if (job && (job.status === 'paused' || job.status === 'pending' || job.status === 'failed' || job.status === 'partial')) {
    startScrapeJobAsync(jobId);
    return true;
  }
  return false;
}

export function cancelScrapeJob(jobId: string): boolean {
  const ctrl = activeControllers.get(jobId);
  if (ctrl) ctrl.cancelled = true;
  scraperRepo.updateJobProgress(jobId, { status: 'cancelled', finishedAt: new Date().toISOString() });
  return true;
}

/**
 * C9 (Conflict #11): Live incremental filter edit applied to subsequent batches of a running/paused job.
 */
export function updateLiveJobFilters(jobId: string, filtersPatch: Partial<ScrapeExtractOptions>): ScrapeJobRecord | null {
  const updated = scraperRepo.updateJobFilters(jobId, filtersPatch);
  const ctrl = activeControllers.get(jobId);
  if (ctrl && updated) {
    ctrl.liveFilters = { ...updated.filters };
  }
  return updated;
}

export async function syncPublishableTargetsForAccount(accountId: string) {
  return withAccountClient(accountId, async (client, account) => {
    const dialogs = await client.getDialogs({ limit: 80 });
    const items: Array<{
      chatId: string;
      title: string;
      username: string;
      chatType: 'channel' | 'supergroup' | 'group';
      canPost: boolean;
      membersCount: number;
    }> = [];
    for (const d of dialogs) {
      if (d.entity instanceof Api.Channel) {
        const canPost = Boolean(
          d.entity.creator ||
            d.entity.adminRights?.postMessages ||
            (!d.entity.broadcast && !d.entity.defaultBannedRights?.sendMessages)
        );
        if (!canPost) continue;
        items.push({
          chatId: `-100${d.entity.id.toString()}`,
          title: d.entity.title || 'قناة/مجموعة',
          username: d.entity.username ? `@${d.entity.username}` : '',
          chatType: d.entity.broadcast ? 'channel' : 'supergroup',
          canPost,
          membersCount: typeof d.entity.participantsCount === 'number' ? d.entity.participantsCount : 0,
        });
      } else if (d.entity instanceof Api.Chat && !d.entity.deactivated && !d.entity.left) {
        items.push({
          chatId: `-${d.entity.id.toString()}`,
          title: d.entity.title || 'مجموعة',
          username: '',
          chatType: 'group',
          canPost: true,
          membersCount: typeof d.entity.participantsCount === 'number' ? d.entity.participantsCount : 0,
        });
      }
    }
    scraperRepo.upsertTargets(accountId, items);
    appendLogEntry('System', account.phone, `تم تحديث ${items.length} هدف قابل للنشر`, 'info');
    return items;
  });
}

export async function runChunkedPhoneCheckWithHistory(
  accountId: string,
  rawPhones: string[],
  sourceLabel = 'manual'
): Promise<PhoneCheckRunSummary> {
  const uniqueRaw = Array.from(new Set(rawPhones.map((p) => p.trim()).filter(Boolean))).slice(0, 500);
  const results: PhoneCheckRunSummary['results'] = [];
  const validPhones: string[] = [];

  for (const phone of uniqueRaw) {
    if (classifyPhoneSyntax(phone) === 'invalid') {
      results.push({ phone, status: 'invalid', registered: false, userId: '—', username: '', displayName: '' });
    } else {
      validPhones.push(phone);
    }
  }

  let errorCount = 0;
  if (validPhones.length > 0) {
    try {
      await withAccountClient(accountId, async (client, account) => {
        const found = new Map<string, { userId: string; username: string; displayName: string }>();
        const cleanup: Api.User[] = [];
        for (let offset = 0; offset < validPhones.length; offset += 25) {
          const slice = validPhones.slice(offset, offset + 25);
          const contacts = slice.map(
            (phone, idx) =>
              new Api.InputPhoneContact({
                clientId: (offset + idx + 1) as unknown as Api.long,
                phone: phone.startsWith('+') ? phone : `+${phone}`,
                firstName: `Chk${offset + idx + 1}`,
                lastName: '',
              })
          );
          try {
            const imported = await client.invoke(new Api.contacts.ImportContacts({ contacts }));
            for (const u of imported.users) {
              if (u instanceof Api.User) {
                cleanup.push(u);
                if (u.phone) {
                  found.set(`+${u.phone}`, {
                    userId: u.id.toString(),
                    username: u.username ? `@${u.username}` : '',
                    displayName: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || `+${u.phone}`,
                  });
                }
              }
            }
          } catch {
            errorCount += slice.length;
            for (const p of slice) {
              results.push({ phone: p, status: 'unavailable', registered: false, userId: '—', username: '', displayName: '' });
            }
            continue;
          }
          for (const p of slice) {
            const norm = (p.startsWith('+') ? p : `+${p}`).replace(/\s+/g, '');
            const hit = found.get(norm);
            results.push(
              hit
                ? { phone: p, status: 'registered', registered: true, ...hit }
                : { phone: p, status: 'unregistered', registered: false, userId: '—', username: '', displayName: '' }
            );
          }
          if (offset + 25 < validPhones.length) await sleep(800);
        }
        if (cleanup.length > 0) {
          try {
            await client.invoke(new Api.contacts.DeleteContacts({ id: cleanup.slice(0, 100) }));
          } catch {
            // ignore cleanup errors
          }
        }
        appendLogEntry('System', account.phone, `فحص موسّع لـ ${uniqueRaw.length} رقم هاتف (مسجّل: ${found.size})`, 'success');
      });
    } catch {
      errorCount += validPhones.length;
      for (const p of validPhones) {
        if (!results.some((r) => r.phone === p)) {
          results.push({ phone: p, status: 'error', registered: false, userId: '—', username: '', displayName: '' });
        }
      }
    }
  }

  const registeredCount = results.filter((r) => r.status === 'registered').length;
  const unregisteredCount = results.filter((r) => r.status === 'unregistered').length;
  const invalidCount = results.filter((r) => r.status === 'invalid').length;
  const unavailableCount = results.filter((r) => r.status === 'unavailable').length;

  return scraperRepo.recordPhoneCheckRun({
    accountId,
    sourceLabel,
    totalCount: results.length,
    registeredCount,
    unregisteredCount,
    invalidCount,
    unavailableCount,
    errorCount,
    results,
  });
}
