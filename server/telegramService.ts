import crypto from 'crypto';
import { Api, TelegramClient } from 'telegram';
import { computeCheck, computeDigest } from 'telegram/Password';
import { StringSession } from 'telegram/sessions';
import {
  accountsRepo,
  appendLogEntry,
  emitSseEvent,
  getAccountById,
  getApiKeyById,
  getAutoWarmerConfig,
  getBotTokenById,
  getFingerprintById,
  getProxyById,
  getSetting,
  getWarmingPlanByAccount,
  incrementAccountJoinCount,
  incrementDailyStat,
  setSetting,
  insertBlacklistRule,
  insertBotToken,
  insertMessage,
  listAccountContacts,
  listAccounts,
  listBotTokens,
  listLeads,
  markThreadOutbound,
  markThreadReadInDb,
  opsRepo,
  upsertAccount,
  upsertAccountContacts,
  upsertLeads,
  upsertThread,
  upsertWarmingPlan,
  type StoredAccountRow,
} from './db';
import { emitOperationalEvent } from './automationEvents';
import {
  applyForwarderTransform,
  detectOptOutKeyword,
  extractInterceptorMatches,
  matchAutoResponderRule,
} from '../src/engine/operationsLogic';
import {
  calculateTrustScore,
  convertSessionInputToGramJs,
  parseSpamBotReply,
  parseTelegramInviteHash,
} from '../src/engine/omniLogic';
import {
  computeAccountHealthAndRisk,
  evaluateFloodWaitOutcome,
  extractPhoneCountryCode,
} from '../src/engine/accountVaultLogic';
import {
  filterScrapedLeads,
  getWarmingDaySpec,
  isWarmingPlanDueForDay,
} from '../src/engine/warmingAndScraperLogic';
import { releaseAccountLock, tryAcquireAccountLock } from './accountBusyLock';
import type {
  AudienceLead,
  BatchJoinTargetResult,
  DeviceFingerprint,
  ExtractionMode,
  InviteLinkCheckResult,
  ScrapeExtractOptions,
  SessionFormat,
} from '../src/types/omni';

interface PendingLoginSession {
  client: TelegramClient;
  phone: string;
  phoneCodeHash: string;
  apiId: number;
  apiHash: string;
  apiKeyId: string;
  proxyId: string | null;
  displayName: string;
  fingerprint: DeviceFingerprint;
  createdAt: number;
}

const pendingLogins = new Map<string, PendingLoginSession>();

setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [token, sess] of pendingLogins.entries()) {
    if (sess.createdAt < cutoff) {
      sess.client.disconnect().catch(() => {});
      pendingLogins.delete(token);
    }
  }
}, 60 * 1000);

function buildProxyOption(proxyId: string | null) {
  if (!proxyId) return undefined;
  const p = getProxyById(proxyId);
  if (!p) return undefined;
  if (p.status === 'dead') {
    throw new Error(`البروكسي المربوط (${p.host}:${p.port}) ساقط حالياً — استبدله أو أعد الفحص أولاً.`);
  }
  if (p.protocol === 'SOCKS5') {
    return {
      ip: p.host,
      port: p.port,
      socksType: 5 as const,
      username: p.username,
      password: p.password,
    };
  }
  if (p.protocol === 'MTProto') {
    if (!p.secret) {
      throw new Error(`بروكسي MTProto (${p.host}:${p.port}) يتطلب مفتاح Secret للاتصال.`);
    }
    return {
      ip: p.host,
      port: p.port,
      MTProxy: true as const,
      secret: p.secret,
    };
  }
  throw new Error('بروتوكول MTProto في تيليغرام يدعم SOCKS5 أو MTProto فقط — استخدم بروكسي SOCKS5 أو MTProto.');
}

export function createClient(
  sessionString: string,
  apiId: number,
  apiHash: string,
  fp: DeviceFingerprint,
  proxyId: string | null
): TelegramClient {
  return new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 2,
    deviceModel: fp.deviceModel,
    systemVersion: fp.systemVersion,
    appVersion: fp.appVersion,
    langCode: fp.langCode,
    systemLangCode: fp.systemLangCode || fp.langCode,
    proxy: buildProxyOption(proxyId),
  });
}

export function mapTelegramErrorToAccountState(account: StoredAccountRow, err: unknown): string {
  const e = err as { errorMessage?: string; message?: string; seconds?: number };
  const code = e?.errorMessage || e?.message || 'UNKNOWN_ERROR';

  if (code.includes('FLOOD_WAIT') || typeof e?.seconds === 'number') {
    const waitSec = e?.seconds || 60;
    const modSettings = accountsRepo.getAccountsModuleSettings();
    const outcome = evaluateFloodWaitOutcome({
      waitSeconds: waitSec,
      previousEvents24h: account.floodWaitEvents24h ?? 0,
      lastFloodAtIso: account.floodWaitLastAt,
      exitThresholdHours: modSettings.floodWaitExitThresholdHours,
      pauseCount24h: modSettings.floodWaitPauseCount24h,
    });
    const nextHealth = computeAccountHealthAndRisk({
      sessionAgeDays: account.sessionAgeDays,
      has2FA: account.has2FA,
      hasAvatar: account.hasAvatar,
      hasBio: account.hasBio,
      warmingHours: account.warmingHours,
      state: outcome.nextState,
      proxyId: account.proxyId,
      residentialProxyMode: account.residentialProxyMode,
      unknownSessionsCount: account.unknownSessionsCount,
      floodWaitEvents24h: outcome.events24h,
    });
    upsertAccount({
      ...account,
      state: outcome.nextState,
      floodWaitSeconds: waitSec,
      floodWaitEvents24h: outcome.events24h,
      floodWaitLastAt: new Date().toISOString(),
      stopsCount: (account.stopsCount ?? 0) + (outcome.shouldExitOperation ? 1 : 0),
      healthScore: nextHealth.healthScore,
      riskScore: nextHealth.riskScore,
      trustScore: nextHealth.healthScore,
      spamBotSummary: outcome.reasonAr,
      lastCheckedAt: new Date().toISOString(),
    });
    if (outcome.shouldPauseAccount) {
      accountsRepo.createSecurityAlert({
        accountId: account.id,
        accountPhone: account.phone,
        alertType: 'flood_paused',
        severity: 'warning',
        title: 'إيقاف الحساب لتكرار FloodWait',
        details: outcome.reasonAr,
      });
    }
    incrementDailyStat('errors', 1);
    appendLogEntry('FloodWaitError', account.phone, outcome.reasonAr, outcome.shouldPauseAccount ? 'critical' : 'warning');
    return outcome.reasonAr;
  }

  if (code.includes('PEER_FLOOD')) {
    const until = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
    const nextTrust = Math.max(10, account.trustScore - 25);
    upsertAccount({
      ...account,
      state: 'Quarantined',
      quarantineUntilIso: until,
      trustScore: nextTrust,
      healthScore: nextTrust,
      riskScore: 100 - nextTrust,
      stopsCount: (account.stopsCount ?? 0) + 1,
      spamBotSummary: 'PeerFloodError — تم عزل الحساب تلقائياً في الحجر الصحي 72 ساعة',
      lastCheckedAt: new Date().toISOString(),
    });
    accountsRepo.createSecurityAlert({
      accountId: account.id,
      accountPhone: account.phone,
      alertType: 'temp_spam_lock',
      severity: 'critical',
      title: 'حجر تلقائي بسبب PeerFlood',
      details: 'تم نقل الحساب إلى الحجر الصحي 72 ساعة إثر رصد تقييد رسائل مزعجة.',
    });
    incrementDailyStat('errors', 1);
    appendLogEntry('PeerFloodError', account.phone, 'تقييد سبام من تيليغرام — عزل تلقائي 72 ساعة', 'critical');
    return 'تم تقييد الحساب (PeerFloodError) ونقله تلقائياً إلى الحجر الصحي 72 ساعة.';
  }

  if (code.includes('AUTH_KEY_UNREGISTERED') || code.includes('SESSION_REVOKED')) {
    upsertAccount({
      ...account,
      state: 'Session Revoked',
      healthScore: 10,
      riskScore: 90,
      trustScore: 10,
      stopsCount: (account.stopsCount ?? 0) + 1,
      spamBotSummary: 'تم إلغاء الجلسة من جهاز آخر',
      lastCheckedAt: new Date().toISOString(),
    });
    accountsRepo.createSecurityAlert({
      accountId: account.id,
      accountPhone: account.phone,
      alertType: 'session_dropped',
      severity: 'critical',
      title: 'سقوط جلسة الحساب (Session Revoked)',
      details: `انتهت صلاحية الجلسة أو تم إلغاؤها من جهاز آخر (${code}).`,
    });
    incrementDailyStat('errors', 1);
    return 'انتهت صلاحية الجلسة أو تم إلغاؤها (Session Revoked).';
  }

  if (code.includes('PHONE_NUMBER_BANNED')) {
    const modSettings = accountsRepo.getAccountsModuleSettings();
    upsertAccount({
      ...account,
      state: 'Banned',
      trustScore: 0,
      healthScore: 0,
      riskScore: 100,
      isDisabled: modSettings.autoDisableOnBan ? true : account.isDisabled,
      folderId: 4,
      spamBotSummary: 'رقم الهاتف محظور في تيليغرام',
      lastCheckedAt: new Date().toISOString(),
    });
    incrementDailyStat('errors', 1);
    return 'رقم الهاتف محظور نهائياً من تيليغرام.';
  }

  return code;
}

export async function startRealPhoneLogin(params: {
  phone: string;
  displayName: string;
  apiKeyId: string;
  proxyId: string | null;
  fingerprint: DeviceFingerprint;
  fingerprintId?: number | null;
}) {
  const savedFp = params.fingerprintId ? getFingerprintById(params.fingerprintId, true) : null;
  const resolvedFp: DeviceFingerprint = savedFp
    ? {
        deviceModel: savedFp.deviceModel,
        systemVersion: savedFp.systemVersion,
        appVersion: savedFp.appVersion,
        langCode: savedFp.langCode,
        systemLangCode: savedFp.systemLangCode,
        langPack: savedFp.langPack,
        timezone: savedFp.timezone,
      }
    : params.fingerprint;

  const apiKey = getApiKeyById(params.apiKeyId);
  const numericApiId = savedFp?.apiId ?? (apiKey ? Number(apiKey.apiId) : 0);
  const resolvedApiHash = savedFp?.apiHashPlain ?? apiKey?.apiHash ?? '';

  if (!numericApiId || !Number.isFinite(numericApiId) || !resolvedApiHash) {
    throw new Error('مفتاح API المحدد غير موجود — أضف API ID / API Hash حقيقي أولاً.');
  }

  const effectiveProxyId = params.proxyId ?? apiKey?.boundProxyId ?? null;
  const client = createClient('', numericApiId, resolvedApiHash, resolvedFp, effectiveProxyId);
  await client.connect();
  const res = await client.sendCode(
    { apiId: numericApiId, apiHash: resolvedApiHash },
    params.phone.replace(/\s+/g, '')
  );

  const loginToken = crypto.randomUUID();
  pendingLogins.set(loginToken, {
    client,
    phone: params.phone.trim(),
    phoneCodeHash: res.phoneCodeHash,
    apiId: numericApiId,
    apiHash: resolvedApiHash,
    apiKeyId: apiKey?.id ?? params.apiKeyId,
    proxyId: effectiveProxyId,
    displayName: params.displayName.trim() || params.phone.trim(),
    fingerprint: resolvedFp,
    createdAt: Date.now(),
  });

  appendLogEntry('System', params.phone.trim(), 'تم إرسال رمز التحقق الفعلي من تيليغرام', 'info');
  return { loginToken, isCodeViaApp: res.isCodeViaApp };
}

export async function completeRealPhoneLogin(params: {
  loginToken: string;
  code?: string;
  password?: string;
}): Promise<{ needs2FA?: boolean; account?: StoredAccountRow }> {
  const sess = pendingLogins.get(params.loginToken);
  if (!sess) {
    throw new Error('انتهت مهلة جلسة تسجيل الدخول — يرجى إعادة إرسال الرمز.');
  }

  try {
    if (params.code && !params.password) {
      try {
        await sess.client.invoke(
          new Api.auth.SignIn({
            phoneNumber: sess.phone.replace(/\s+/g, ''),
            phoneCodeHash: sess.phoneCodeHash,
            phoneCode: params.code.trim(),
          })
        );
      } catch (err) {
        const msg = (err as { errorMessage?: string }).errorMessage || '';
        if (msg.includes('SESSION_PASSWORD_NEEDED')) {
          return { needs2FA: true };
        }
        throw err;
      }
    } else if (params.password) {
      const passwordInfo = await sess.client.invoke(new Api.account.GetPassword());
      const srp = await computeCheck(passwordInfo, params.password);
      await sess.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    } else {
      throw new Error('يرجى إدخال رمز التحقق أو كلمة مرور 2FA.');
    }

    const me = (await sess.client.getMe()) as Api.User;
    let bioText = '';
    try {
      const full = await sess.client.invoke(new Api.users.GetFullUser({ id: new Api.InputUserSelf() }));
      bioText = full.fullUser.about || '';
    } catch {
      // ignore if GetFullUser fails
    }
    const savedSession = String(sess.client.session.save() ?? '');
    const displayName =
      [me.firstName, me.lastName].filter(Boolean).join(' ') || sess.displayName || sess.phone;
    const hasAvatar = Boolean(me.photo);
    const hasBio = Boolean(bioText.trim());
    const trust = calculateTrustScore({
      sessionAgeDays: 1,
      has2FA: Boolean(params.password),
      hasAvatar,
      hasBio,
      warmingHours: 0,
      state: 'Active',
    });

    const resolvedPhone = me.phone ? `+${me.phone}` : sess.phone;
    const newAccount: StoredAccountRow = {
      id: `acc-${me.id.toString()}`,
      phone: resolvedPhone,
      displayName,
      username: me.username ? `@${me.username}` : '',
      state: 'Active',
      sessionFormat: 'StringSession',
      sessionString: savedSession,
      proxyId: sess.proxyId,
      apiKeyId: sess.apiKeyId,
      fingerprint: sess.fingerprint,
      has2FA: Boolean(params.password),
      hasAvatar,
      hasBio,
      bio: bioText || undefined,
      sessionAgeDays: 1,
      warmingHours: 0,
      trustScore: trust,
      dailyAddsUsed: 0,
      dailyAddsCap: 35,
      dailyDmsUsed: 0,
      floodWaitSeconds: 0,
      quarantineUntilIso: null,
      spamBotSummary: 'متصل بجلسة MTProto حقيقية',
      lastCheckedAt: new Date().toISOString(),
      folderId: 1,
      phoneCountryCode: extractPhoneCountryCode(resolvedPhone),
      appVersion: sess.fingerprint.appVersion,
      silentCheckStatus: 'ok',
    };

    upsertAccount(newAccount);
    await sess.client.disconnect();
    pendingLogins.delete(params.loginToken);

    appendLogEntry('System', newAccount.phone, 'تم تسجيل الدخول الفعلي وحفظ الجلسة المشفرة', 'success');
    const { sessionString: _omitted, ...publicAccount } = newAccount;
    return { account: publicAccount };
  } catch (err) {
    const message = (err as { errorMessage?: string; message?: string }).errorMessage ||
      (err instanceof Error ? err.message : 'فشل التحقق من الرمز.');
    throw new Error(message);
  }
}

export async function importRealSessionString(params: {
  sessionString: string;
  apiKeyId: string;
  proxyId: string | null;
  format: SessionFormat;
  fingerprint: DeviceFingerprint;
  fingerprintId?: number | null;
}) {
  const savedFp = params.fingerprintId ? getFingerprintById(params.fingerprintId, true) : null;
  const resolvedFp: DeviceFingerprint = savedFp
    ? {
        deviceModel: savedFp.deviceModel,
        systemVersion: savedFp.systemVersion,
        appVersion: savedFp.appVersion,
        langCode: savedFp.langCode,
        systemLangCode: savedFp.systemLangCode,
        langPack: savedFp.langPack,
        timezone: savedFp.timezone,
      }
    : params.fingerprint;

  const apiKey = getApiKeyById(params.apiKeyId);
  if (!apiKey) {
    throw new Error('مفتاح API غير موجود.');
  }
  const converted = convertSessionInputToGramJs(params.sessionString, params.format);
  const numericApiId = savedFp?.apiId ?? Number(apiKey.apiId);
  const resolvedApiHash = savedFp?.apiHashPlain ?? apiKey.apiHash;
  const effectiveProxyId = params.proxyId ?? apiKey.boundProxyId ?? null;
  const client = createClient(converted.sessionString, numericApiId, resolvedApiHash, resolvedFp, effectiveProxyId);
  await client.connect();
  try {
    const me = (await client.getMe()) as Api.User;
    let bioText = '';
    try {
      const full = await client.invoke(new Api.users.GetFullUser({ id: new Api.InputUserSelf() }));
      bioText = full.fullUser.about || '';
    } catch {
      // ignore if GetFullUser fails
    }
    const savedSession = String(client.session.save() ?? converted.sessionString);
    const hasBio = Boolean(bioText.trim());
    const resolvedPhone = me.phone ? `+${me.phone}` : 'غير محدد';
    const acc: StoredAccountRow = {
      id: `acc-${me.id.toString()}`,
      phone: resolvedPhone,
      displayName: [me.firstName, me.lastName].filter(Boolean).join(' ') || me.username || 'حساب مستورد',
      username: me.username ? `@${me.username}` : '',
      state: 'Active',
      sessionFormat: converted.detectedFormat,
      sessionString: savedSession,
      proxyId: effectiveProxyId,
      apiKeyId: apiKey.id,
      fingerprint: resolvedFp,
      has2FA: true,
      hasAvatar: Boolean(me.photo),
      hasBio,
      bio: bioText || undefined,
      sessionAgeDays: 15,
      warmingHours: 4,
      trustScore: calculateTrustScore({
        sessionAgeDays: 15,
        has2FA: true,
        hasAvatar: Boolean(me.photo),
        hasBio,
        warmingHours: 4,
        state: 'Active',
      }),
      dailyAddsUsed: 0,
      dailyAddsCap: 35,
      dailyDmsUsed: 0,
      floodWaitSeconds: 0,
      quarantineUntilIso: null,
      spamBotSummary: `تم التحقق من الجلسة المستوردة (${converted.detectedFormat}) بنجاح`,
      lastCheckedAt: new Date().toISOString(),
      folderId: 1,
      phoneCountryCode: extractPhoneCountryCode(resolvedPhone),
      appVersion: resolvedFp.appVersion,
      silentCheckStatus: 'ok',
    };
    upsertAccount(acc);
    appendLogEntry('System', acc.phone, `تم تحويل واستيراد جلسة (${converted.detectedFormat} -> GramJS) بنجاح`, 'success');
    const { sessionString: _s, ...pub } = acc;
    return pub;
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export function exportAccountSessionBundle(accountId: string) {
  const acc = getAccountById(accountId, true);
  if (!acc || !acc.sessionString) {
    throw new Error('الحساب غير موجود أو لا يحتوي على جلسة متصلة.');
  }
  const apiKey = acc.apiKeyId ? getApiKeyById(acc.apiKeyId) : null;
  return {
    phone: acc.phone,
    displayName: acc.displayName,
    username: acc.username,
    format: acc.sessionFormat,
    stringSession: acc.sessionString,
    jsonBundle: {
      phone: acc.phone,
      username: acc.username,
      api_id: apiKey?.apiId || null,
      session_string: acc.sessionString,
      device_model: acc.fingerprint.deviceModel,
      system_version: acc.fingerprint.systemVersion,
      app_version: acc.fingerprint.appVersion,
      lang_code: acc.fingerprint.langCode,
    },
  };
}

export async function withAccountClient<T>(
  accountId: string,
  fn: (client: TelegramClient, account: StoredAccountRow) => Promise<T>
): Promise<T> {
  const account = getAccountById(accountId, true);
  if (!account) throw new Error('الحساب غير موجود.');
  if (!account.sessionString) {
    throw new Error('هذا الحساب لا يمتلك جلسة MTProto متصلة — قم بتسجيل الدخول أو استيراد StringSession.');
  }
  const apiKey = account.apiKeyId ? getApiKeyById(account.apiKeyId) : null;
  if (!apiKey) {
    throw new Error('لا يوجد مفتاح API مربوط بهذا الحساب.');
  }
  const client = createClient(
    account.sessionString,
    Number(apiKey.apiId),
    apiKey.apiHash,
    account.fingerprint,
    account.proxyId
  );
  await client.connect();
  try {
    return await fn(client, account);
  } catch (err) {
    const mappedMsg = mapTelegramErrorToAccountState(account, err);
    throw new Error(mappedMsg);
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export async function runRealSpamBotCheck(accountId: string) {
  return withAccountClient(accountId, async (client, account) => {
    await client.sendMessage('SpamBot', { message: '/start' });
    await new Promise((r) => setTimeout(r, 1500));
    const msgs = await client.getMessages('SpamBot', { limit: 1 });
    const replyText = msgs[0]?.message || 'لم يرد @SpamBot خلال المهلة.';
    const parsed = parseSpamBotReply(replyText);

    const nextState: StoredAccountRow['state'] =
      parsed.status === 'free'
        ? 'Active'
        : parsed.status === 'temporary'
        ? 'Quarantined'
        : parsed.status === 'permanent'
        ? 'Banned'
        : 'PeerFlood';

    const updated: StoredAccountRow = {
      ...account,
      state: nextState,
      quarantineUntilIso: parsed.releaseIso,
      trustScore: calculateTrustScore({
        sessionAgeDays: account.sessionAgeDays,
        has2FA: account.has2FA,
        hasAvatar: account.hasAvatar,
        hasBio: account.hasBio,
        warmingHours: account.warmingHours,
        state: nextState,
      }),
      spamBotSummary: replyText.slice(0, 240),
      lastCheckedAt: new Date().toISOString(),
    };
    upsertAccount(updated);
    appendLogEntry(
      'System',
      account.phone,
      `نتيجة @SpamBot (${parsed.status}): ${replyText.slice(0, 120)}`,
      parsed.status === 'free' ? 'success' : 'warning'
    );
    const { sessionString: _s, ...pub } = updated;
    return pub;
  });
}

export async function submitSpamBotAppeal(accountId: string, appealText: string) {
  return withAccountClient(accountId, async (client, account) => {
    await client.sendMessage('SpamBot', { message: '/start' });
    await new Promise((r) => setTimeout(r, 1200));
    const msgs = await client.getMessages('SpamBot', { limit: 1 });
    const latest = msgs[0];
    // Try clicking "This is a mistake" / first callback button if present, then send standard answers + appeal text
    try {
      if (latest && latest.buttons && latest.buttons.length > 0) {
        const flatButtons = latest.buttons.flat();
        const mistakeBtn =
          flatButtons.find((b) => /mistake|خطأ|appeal|complaint/i.test(b.text || '')) ?? flatButtons[flatButtons.length - 1];
        if (mistakeBtn) {
          await mistakeBtn.click({});
          await new Promise((r) => setTimeout(r, 900));
        }
      }
    } catch {
      // Fallback to direct text replies below
    }

    await client.sendMessage('SpamBot', { message: 'This is a mistake' });
    await new Promise((r) => setTimeout(r, 800));
    await client.sendMessage('SpamBot', { message: 'Yes' });
    await new Promise((r) => setTimeout(r, 800));
    await client.sendMessage('SpamBot', { message: 'No! Never did that!' });
    await new Promise((r) => setTimeout(r, 800));
    await client.sendMessage('SpamBot', {
      message: appealText.trim() || 'Hello Telegram Team, I believe my account was limited by mistake during normal communication. Please review and lift the restriction.',
    });
    await new Promise((r) => setTimeout(r, 1200));
    const reply = await client.getMessages('SpamBot', { limit: 1 });
    const finalMsg = reply[0]?.message || 'تم إرسال طلب الالتماس إلى @SpamBot.';
    upsertAccount({
      ...account,
      spamBotSummary: `تم إرسال التماس لـ @SpamBot: ${finalMsg.slice(0, 180)}`,
      lastCheckedAt: new Date().toISOString(),
    });
    appendLogEntry('System', account.phone, 'تم إرسال طلب فك حظر/التماس رسمي إلى @SpamBot', 'info');
    return { reply: finalMsg };
  });
}

export async function runRealGroupScrape(params: {
  accountId: string;
  targetGroup: string;
  mode: ExtractionMode;
  limit: number;
  options?: ScrapeExtractOptions;
}): Promise<AudienceLead[]> {
  const list = await withAccountClient(params.accountId, async (client, account) => {
    const entity = await client.getEntity(params.targetGroup.trim());
    const collected = new Map<string, AudienceLead>();
    const maxCount = Math.min(500, Math.max(10, params.limit));

    if (params.mode === 'channel_comments') {
      let discussionPeer: Api.TypeEntityLike = entity;
      try {
        if (entity instanceof Api.Channel && entity.broadcast) {
          const full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
          const linkedId = (full.fullChat as { linkedChatId?: { toString(): string } }).linkedChatId;
          if (linkedId) {
            discussionPeer = await client.getEntity(Number(`-100${linkedId.toString()}`));
          }
        }
      } catch {
        // fallback to scanning replies/messages on entity directly
      }

      const msgs = await client.getMessages(discussionPeer, { limit: Math.min(300, maxCount) });
      for (const m of msgs) {
        if (collected.size >= maxCount) break;
        const sender = await m.getSender().catch(() => null);
        if (sender instanceof Api.User && !collected.has(sender.id.toString())) {
          collected.set(sender.id.toString(), mapApiUserToLead(sender, params.targetGroup, m.message));
        }
      }
    } else if (params.mode === 'message_history') {
      const msgs = await client.getMessages(entity, { limit: maxCount });
      for (const m of msgs) {
        if (collected.size >= maxCount) break;
        const sender = await m.getSender().catch(() => null);
        if (sender instanceof Api.User && !collected.has(sender.id.toString())) {
          collected.set(sender.id.toString(), mapApiUserToLead(sender, params.targetGroup, m.message));
        }
      }
    } else if (params.mode === 'alpha_numeric') {
      const prefixes = [
        'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
        'ا', 'أ', 'ب', 'ت', 'ج', 'ح', 'خ', 'د', 'ر', 'س', 'ش', 'ص', 'ع', 'ف', 'ق', 'ك', 'ل', 'م', 'ن', 'ه', 'و', 'ي',
        '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
      ];
      for (const q of prefixes) {
        if (collected.size >= maxCount) break;
        const chunk = await client.getParticipants(entity, {
          limit: Math.min(100, maxCount - collected.size),
          filter: new Api.ChannelParticipantsSearch({ q }),
        });
        for (const u of chunk) {
          if (u instanceof Api.User && !collected.has(u.id.toString())) {
            collected.set(u.id.toString(), mapApiUserToLead(u, params.targetGroup));
          }
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    } else {
      const filter =
        params.mode === 'admins_only'
          ? new Api.ChannelParticipantsAdmins()
          : new Api.ChannelParticipantsSearch({ q: '' });

      let offset = 0;
      while (collected.size < maxCount) {
        const batchSize = Math.min(200, maxCount - collected.size);
        const participants = await client.getParticipants(entity, {
          limit: batchSize,
          offset,
          filter,
        });
        if (!participants || participants.length === 0) break;
        for (const u of participants) {
          if (u instanceof Api.User && !collected.has(u.id.toString())) {
            collected.set(
              u.id.toString(),
              mapApiUserToLead(u, params.targetGroup, undefined, params.mode === 'admins_only')
            );
          }
        }
        offset += participants.length;
        if (participants.length < batchSize) break;
        await new Promise((r) => setTimeout(r, 350));
      }
    }

    const rawList = Array.from(collected.values());
    const filteredList = params.options ? filterScrapedLeads(rawList, params.options) : rawList;
    if (filteredList.length > 0) {
      upsertLeads(filteredList);
      incrementDailyStat('scrapes', filteredList.length);
    }
    appendLogEntry(
      'System',
      account.phone,
      `تم سحب ${filteredList.length} عضو فعلي من ${params.targetGroup} (${params.mode})`,
      'success'
    );
    return filteredList;
  });

  if (params.options?.enrichBios && list.length > 0) {
    try {
      await enrichLeadsBios(
        params.accountId,
        list.slice(0, 15).map((l) => l.id)
      );
    } catch {
      // non-fatal if bio enrichment hits FloodWait
    }
  }

  return list;
}

export async function enrichLeadsBios(accountId: string, leadIds: string[]) {
  const allLeads = listLeads();
  const targets = allLeads.filter((l) => leadIds.includes(l.id) && (l.username || /^\d+$/.test(l.userId))).slice(0, 25);
  if (targets.length === 0) return { enrichedCount: 0 };

  return withAccountClient(accountId, async (client, account) => {
    const updatedLeads: AudienceLead[] = [];
    for (const lead of targets) {
      try {
        const peer = lead.username || lead.userId;
        const full = await client.invoke(new Api.users.GetFullUser({ id: peer }));
        const about = full.fullUser.about?.trim() || '';
        if (about) {
          updatedLeads.push({ ...lead, bio: about });
        }
        await new Promise((r) => setTimeout(r, 300));
      } catch {
        // skip peers without access
      }
    }
    if (updatedLeads.length > 0) {
      upsertLeads(updatedLeads);
    }
    appendLogEntry('System', account.phone, `تم إثراء النبذة الشخصية (Bio) لـ ${updatedLeads.length} عضو`, 'success');
    return { enrichedCount: updatedLeads.length };
  });
}

export async function discoverTelegramChannels(params: {
  accountId: string;
  query?: string;
  seedChannel?: string;
}) {
  return withAccountClient(params.accountId, async (client, account) => {
    const results: Array<{
      id: string;
      title: string;
      username: string;
      participantsCount: number;
      isBroadcast: boolean;
    }> = [];
    const seen = new Set<string>();

    const pushChat = (chat: Api.TypeChat) => {
      if (chat instanceof Api.Channel) {
        const id = chat.id.toString();
        if (seen.has(id)) return;
        seen.add(id);
        results.push({
          id: `-100${id}`,
          title: chat.title || 'قناة/مجموعة',
          username: chat.username ? `@${chat.username}` : '',
          participantsCount: typeof chat.participantsCount === 'number' ? chat.participantsCount : 0,
          isBroadcast: Boolean(chat.broadcast),
        });
      }
    };

    if (params.query?.trim()) {
      const searchRes = await client.invoke(
        new Api.contacts.Search({ q: params.query.trim(), limit: 30 })
      );
      for (const ch of searchRes.chats) {
        pushChat(ch);
      }
    }

    if (params.seedChannel?.trim()) {
      const entity = await client.getInputEntity(params.seedChannel.trim());
      const recs = await client.invoke(
        new Api.channels.GetChannelRecommendations({ channel: entity })
      );
      for (const ch of recs.chats) {
        pushChat(ch);
      }
    }

    appendLogEntry('System', account.phone, `تم اكتشاف ${results.length} قناة ومجموعة عبر MTProto`, 'info');
    return results;
  });
}

function mapApiUserToLead(
  u: Api.User,
  sourceGroup: string,
  recentMessage?: string,
  forceAdmin = false
): AudienceLead {
  let lastSeen: AudienceLead['lastSeen'] = 'recently';
  if (u.status instanceof Api.UserStatusOnline) lastSeen = 'online';
  else if (u.status instanceof Api.UserStatusOffline) {
    const diffHours = (Date.now() / 1000 - u.status.wasOnline) / 3600;
    if (diffHours <= 24) lastSeen = '24h';
    else if (diffHours <= 72) lastSeen = '3d';
    else if (diffHours <= 168) lastSeen = 'week';
  }

  return {
    id: `lead-${u.id.toString()}`,
    userId: u.id.toString(),
    username: u.username ? `@${u.username}` : '',
    displayName: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || u.id.toString(),
    bio: '',
    phone: u.phone ? `+${u.phone}` : undefined,
    isBot: Boolean(u.bot),
    isAdmin: forceAdmin,
    isDeleted: Boolean(u.deleted),
    hasPhoto: Boolean(u.photo),
    isPremium: Boolean(u.premium),
    lastSeen,
    sourceGroup,
    recentMessage,
    inDmFallbackQueue: false,
  };
}

export async function runRealPhoneCheck(accountId: string, phones: string[]) {
  return withAccountClient(accountId, async (client, account) => {
    const cleanPhones = phones.map((p) => p.trim()).filter(Boolean).slice(0, 100);
    const foundByPhone = new Map<string, { userId: string; username: string; displayName: string }>();
    const toCleanupUsers: Api.User[] = [];

    for (let offset = 0; offset < cleanPhones.length; offset += 25) {
      const slice = cleanPhones.slice(offset, offset + 25);
      const contacts = slice.map(
        (phone, idx) =>
          new Api.InputPhoneContact({
            clientId: (offset + idx + 1) as unknown as Api.long,
            phone,
            firstName: `Check${offset + idx + 1}`,
            lastName: '',
          })
      );
      const imported = await client.invoke(new Api.contacts.ImportContacts({ contacts }));
      for (const u of imported.users) {
        if (u instanceof Api.User) {
          toCleanupUsers.push(u);
          if (u.phone) {
            foundByPhone.set(`+${u.phone}`, {
              userId: u.id.toString(),
              username: u.username ? `@${u.username}` : 'بدون معرف',
              displayName: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || `+${u.phone}`,
            });
          }
        }
      }
      if (offset + 25 < cleanPhones.length) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }

    // Automatically remove temporary test contacts so host account stays clean
    if (toCleanupUsers.length > 0) {
      try {
        await client.invoke(
          new Api.contacts.DeleteContacts({
            id: toCleanupUsers.slice(0, 100),
          })
        );
      } catch {
        // Ignore cleanup failures
      }
    }

    appendLogEntry(
      'System',
      account.phone,
      `فحص ${cleanPhones.length} رقم هاتف (عُثر على ${foundByPhone.size} مسجل في تيليغرام + تنظيف جهات الاتصال)`,
      'success'
    );

    return cleanPhones.map((phone) => {
      const normalized = phone.startsWith('+') ? phone : `+${phone}`;
      const hit = foundByPhone.get(normalized.replace(/\s+/g, ''));
      return {
        phone,
        registered: Boolean(hit),
        userId: hit?.userId ?? '—',
        username: hit?.username ?? 'غير مسجل',
        displayName: hit?.displayName ?? '',
      };
    });
  });
}

export async function syncRealInboxFromAccount(accountId: string) {
  return withAccountClient(accountId, async (client, account) => {
    const dialogs = await client.getDialogs({ limit: 15 });
    let syncedCount = 0;
    for (const d of dialogs) {
      if (!d.isUser || !d.entity || !(d.entity instanceof Api.User) || d.entity.bot) continue;
      const peer = d.entity;
      const threadId = `th-${account.id}-${peer.id.toString()}`;
      upsertThread({
        id: threadId,
        peerId: peer.id.toString(),
        leadName: [peer.firstName, peer.lastName].filter(Boolean).join(' ') || peer.username || peer.id.toString(),
        leadUsername: peer.username ? `@${peer.username}` : '',
        accountId: account.id,
        accountPhone: account.phone,
        accountName: account.displayName,
        unreadCount: d.unreadCount || 0,
        status: d.unreadCount > 0 ? 'new' : 'replied',
      });
      const msgs = await client.getMessages(peer, { limit: 10 });
      let lastOutboundIso: string | undefined;
      for (const m of msgs.reverse()) {
        if (!m.message) continue;
        if (m.out) {
          lastOutboundIso = new Date(m.date * 1000).toISOString();
        }
        insertMessage(threadId, {
          id: `msg-${threadId}-${m.id}`,
          sender: m.out ? 'account' : 'lead',
          text: m.message,
          timestamp: new Date(m.date * 1000).toTimeString().slice(0, 5),
        });
      }
      if (lastOutboundIso) {
        markThreadOutbound(threadId, lastOutboundIso);
      }

      // Live Auto-Responder & Opt-Out Guard on latest incoming message
      const latestIncoming = [...msgs].reverse().find((m) => !m.out && m.message);
      if (latestIncoming?.message) {
        const text = latestIncoming.message;
        const optOutHit = detectOptOutKeyword(text);
        if (optOutHit) {
          const val = peer.username ? `@${peer.username}` : peer.id.toString();
          opsRepo.addSuppressionEntry({
            matchType: peer.username ? 'username' : 'userId',
            matchValue: val,
            reason: 'opt_out_keyword',
            notes: `تم التقاط عبارة إلغاء اشتراك («${optOutHit}») من وارد MTProto`,
          });
          insertBlacklistRule({
            id: `bl-opt-${Date.now()}-${peer.id.toString().slice(-4)}`,
            type: peer.username ? 'username' : 'userId',
            value: val.replace(/^@+/, ''),
            reason: `إلغاء اشتراك تلقائي (${optOutHit})`,
          });
          opsRepo.upsertCrmThreadMeta(threadId, { dealStage: 'unsubscribed', inboxState: 'done' });
          void emitOperationalEvent({
            eventType: 'inbox.opt_out',
            severity: 'info',
            category: 'compliance',
            title: `إلغاء اشتراك تلقائي: ${val}`,
            message: `التُقطت كلمة «${optOutHit}» وأُضيف المستلم لقائمة الاستبعاد وتوقف الإرسال.`,
            entityType: 'thread',
            entityId: threadId,
          });
        } else {
          const rules = opsRepo.listAutoResponderRules() as Array<Record<string, unknown>>;
          const matchedIdx = matchAutoResponderRule(
            text,
            rules.map((r) => ({
              matchMode: String(r.match_mode ?? 'contains') as 'contains' | 'exact' | 'regex' | 'any',
              pattern: String(r.pattern ?? ''),
              enabled: Boolean(r.enabled),
              priority: Number(r.priority ?? 10),
            }))
          );
          if (matchedIdx >= 0) {
            const matchedRule = rules[matchedIdx];
            opsRepo.incrementAutoResponderRuleHit(String(matchedRule.id));
            if (matchedRule.action === 'handoff_human') {
              void emitOperationalEvent({
                eventType: 'inbox.handoff_human',
                severity: 'warning',
                category: 'inbox',
                title: `تسليم محادثة لمشغل بشري`,
                message: `طابقت رسالة ${peer.username ? '@' + peer.username : peer.id.toString()} قاعدة «${matchedRule.name}».`,
                entityType: 'thread',
                entityId: threadId,
              });
            }
          }
        }
      }
      syncedCount += 1;
    }
    appendLogEntry('System', account.phone, `تمت مزامنة ${syncedCount} محادثة فعلية في صندوق الوارد الموحد`, 'success');
    return { syncedCount };
  });
}

export async function markThreadReadOnTelegram(threadId: string, accountId?: string, peerId?: string) {
  markThreadReadInDb(threadId);
  if (accountId && peerId && !accountId.startsWith('bot-')) {
    try {
      await withAccountClient(accountId, async (client) => {
        await client.markAsRead(peerId);
      });
    } catch {
      // keep local read state cleared even if remote peer fails
    }
  }
}

export async function sendRealDirectMessage(params: {
  accountId: string;
  peer: string;
  text: string;
  threadId?: string;
  leadDisplayName?: string;
  markFollowUpSent?: boolean;
  followUpStep?: number;
  forwardFromChannel?: string;
  forwardMsgId?: number;
}) {
  return withAccountClient(params.accountId, async (client, account) => {
    let sentSummary = params.text;
    if (params.forwardFromChannel && params.forwardMsgId) {
      const fromEntity = await client.getEntity(params.forwardFromChannel.trim());
      await client.forwardMessages(params.peer, {
        messages: [params.forwardMsgId],
        fromPeer: fromEntity,
      });
      sentSummary = `[إعادة توجيه من ${params.forwardFromChannel} #${params.forwardMsgId}] ${params.text || ''}`.trim();
    } else {
      await client.sendMessage(params.peer, { message: params.text });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const nowTime = now.toTimeString().slice(0, 5);
    let targetThreadId = params.threadId;
    if (!targetThreadId) {
      const cleanPeer = params.peer.replace(/^@/, '');
      targetThreadId = `th-${account.id}-${cleanPeer}`;
      upsertThread({
        id: targetThreadId,
        peerId: params.peer,
        leadName: params.leadDisplayName || params.peer,
        leadUsername: params.peer.startsWith('@') ? params.peer : '',
        accountId: account.id,
        accountPhone: account.phone,
        accountName: account.displayName,
        unreadCount: 0,
        status: 'replied',
        lastOutboundAt: nowIso,
        followUpSent: Boolean(params.markFollowUpSent),
        followUpStep: params.followUpStep ?? 0,
      });
    } else {
      markThreadOutbound(targetThreadId, nowIso, params.markFollowUpSent, params.followUpStep);
    }
    insertMessage(targetThreadId, {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sender: 'account',
      text: sentSummary,
      timestamp: nowTime,
    });
    upsertAccount({
      ...account,
      dailyDmsUsed: account.dailyDmsUsed + 1,
    });
    incrementDailyStat('dms', 1);
    return { ok: true, timestamp: nowTime, threadId: targetThreadId };
  });
}

// ==========================================
// Official Telegram Bot API
// ==========================================
async function callBotApi<T>(token: string, method: string, body?: Record<string, unknown>): Promise<T> {
  const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/${method}`;
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
  if (!res.ok || !json.ok || json.result === undefined) {
    throw new Error(json.description || `فشل استدعاء Telegram Bot API (${method})`);
  }
  return json.result;
}

export async function registerRealBotToken(token: string) {
  const clean = token.trim();
  if (!clean.includes(':')) {
    throw new Error('صيغة توكن البوت غير صالحة (يجب أن تتضمن رقم البوت والمفتاح مفصولين بنقطتين :).');
  }
  const me = await callBotApi<{ id: number; first_name: string; username: string }>(clean, 'getMe');
  const entry = {
    id: `bot-${me.id}`,
    botUsername: `@${me.username}`,
    botName: me.first_name,
    token: clean,
    maskedToken: `${clean.slice(0, 6)}••••${clean.slice(-4)}`,
    createdAt: new Date().toISOString().slice(0, 10),
  };
  insertBotToken(entry);
  appendLogEntry('System', entry.botUsername, `تم ربط البوت الرسمي ${entry.botUsername} عبر Telegram Bot API`, 'success');
  return listBotTokens();
}

export async function syncBotUpdatesToInbox(botId: string) {
  const bot = getBotTokenById(botId);
  if (!bot) throw new Error('البوت المحدد غير موجود.');
  const updates = await callBotApi<
    Array<{
      update_id: number;
      message?: {
        message_id: number;
        date: number;
        text?: string;
        chat: { id: number; type: string; first_name?: string; username?: string; title?: string };
      };
    }>
  >(bot.token, 'getUpdates');

  let count = 0;
  for (const u of updates) {
    const m = u.message;
    if (!m || !m.text) continue;
    const chatId = String(m.chat.id);
    const threadId = `th-bot-${bot.id}-${chatId}`;
    upsertThread({
      id: threadId,
      peerId: chatId,
      leadName: m.chat.first_name || m.chat.title || chatId,
      leadUsername: m.chat.username ? `@${m.chat.username}` : `ID:${chatId}`,
      accountId: bot.id,
      accountPhone: bot.botUsername,
      accountName: bot.botName,
      unreadCount: 1,
      status: 'new',
    });
    insertMessage(threadId, {
      id: `msg-bot-${m.message_id}`,
      sender: 'lead',
      text: m.text,
      timestamp: new Date(m.date * 1000).toTimeString().slice(0, 5),
    });
    count += 1;
  }
  return { syncedMessages: count };
}

export async function sendBotReplyMessage(
  botId: string,
  chatId: string,
  text: string,
  threadId?: string,
  markFollowUpSent?: boolean,
  followUpStep?: number
) {
  const bot = getBotTokenById(botId);
  if (!bot) throw new Error('البوت المحدد غير موجود.');
  await callBotApi(bot.token, 'sendMessage', { chat_id: chatId, text });
  const now = new Date();
  const ts = now.toTimeString().slice(0, 5);
  if (threadId) {
    insertMessage(threadId, {
      id: `msg-bot-out-${Date.now()}`,
      sender: 'account',
      text,
      timestamp: ts,
    });
    markThreadOutbound(threadId, now.toISOString(), markFollowUpSent, followUpStep);
  }
  incrementDailyStat('dms', 1);
  return { ok: true, timestamp: ts };
}

export async function sendBotRichPost(params: {
  botId: string;
  chatId: string;
  text: string;
  mediaUrl?: string;
  buttonText?: string;
  buttonUrl?: string;
}) {
  const bot = getBotTokenById(params.botId);
  if (!bot) throw new Error('البوت غير موجود.');

  const replyMarkup =
    params.buttonText?.trim() && params.buttonUrl?.trim()
      ? {
          inline_keyboard: [[{ text: params.buttonText.trim(), url: params.buttonUrl.trim() }]],
        }
      : undefined;

  if (params.mediaUrl?.trim()) {
    const result = await callBotApi<{ message_id: number }>(bot.token, 'sendPhoto', {
      chat_id: params.chatId.trim(),
      photo: params.mediaUrl.trim(),
      caption: params.text.trim() || undefined,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    appendLogEntry('System', bot.botUsername, `نشر منشور وسائط في ${params.chatId} (#${result.message_id})`, 'success');
    return result;
  }

  const result = await callBotApi<{ message_id: number }>(bot.token, 'sendMessage', {
    chat_id: params.chatId.trim(),
    text: params.text.trim(),
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
  appendLogEntry('System', bot.botUsername, `نشر منشور رسمي في ${params.chatId} (#${result.message_id})`, 'success');
  return result;
}

export async function sendBotPollToChat(params: {
  botId: string;
  chatId: string;
  question: string;
  options: string[];
}) {
  const bot = getBotTokenById(params.botId);
  if (!bot) throw new Error('البوت غير موجود.');
  const result = await callBotApi<{ message_id: number }>(bot.token, 'sendPoll', {
    chat_id: params.chatId.trim(),
    question: params.question.trim(),
    options: params.options.map((o) => ({ text: o.trim() })).filter((o) => o.text),
    is_anonymous: true,
  });
  appendLogEntry('System', bot.botUsername, `تم نشر استطلاع فعلي في ${params.chatId} (ID: ${result.message_id})`, 'success');
  return result;
}

export async function fetchBotChatSummary(botId: string, chatId: string) {
  const bot = getBotTokenById(botId);
  if (!bot) throw new Error('البوت غير موجود.');
  const chat = await callBotApi<{ id: number; title?: string; username?: string; description?: string }>(
    bot.token,
    'getChat',
    { chat_id: chatId.trim() }
  );
  const memberCount = await callBotApi<number>(bot.token, 'getChatMemberCount', { chat_id: chatId.trim() });
  return { ...chat, memberCount };
}

export function getConnectedAccountsCount(): number {
  return listAccounts(true).filter((a) => Boolean(a.sessionString)).length;
}

export async function updateAccountTelegramProfile(params: {
  accountId: string;
  firstName?: string;
  lastName?: string;
  bio?: string;
  username?: string;
}) {
  return withAccountClient(params.accountId, async (client, account) => {
    const cleanBio = params.bio !== undefined ? params.bio.trim() : account.bio ?? '';
    await client.invoke(
      new Api.account.UpdateProfile({
        firstName: params.firstName?.trim() || undefined,
        lastName: params.lastName !== undefined ? params.lastName.trim() : undefined,
        about: params.bio !== undefined ? cleanBio : undefined,
      })
    );

    let nextUsername = account.username;
    if (params.username !== undefined) {
      const cleanU = params.username.trim().replace(/^@/, '');
      if (cleanU && `@${cleanU}` !== account.username) {
        await client.invoke(new Api.account.UpdateUsername({ username: cleanU }));
        nextUsername = `@${cleanU}`;
      }
    }

    const hasBio = Boolean(cleanBio);
    const displayName =
      [params.firstName?.trim(), params.lastName?.trim()].filter(Boolean).join(' ') || account.displayName;
    const trustScore = calculateTrustScore({
      sessionAgeDays: account.sessionAgeDays,
      has2FA: account.has2FA,
      hasAvatar: account.hasAvatar,
      hasBio,
      warmingHours: account.warmingHours,
      state: account.state,
    });
    const updated: StoredAccountRow = {
      ...account,
      displayName,
      username: nextUsername,
      hasBio,
      bio: cleanBio || undefined,
      trustScore,
      lastCheckedAt: new Date().toISOString(),
    };
    upsertAccount(updated);
    appendLogEntry('System', account.phone, 'تم تحديث الملف الشخصي والمعرّف فعلياً على تيليغرام', 'success');
    const { sessionString: _s, ...pub } = updated;
    return pub;
  });
}

export async function runRealWarmChannelAction(params: {
  accountId: string;
  channels: string[];
  reactEmoji?: string;
}) {
  return withAccountClient(params.accountId, async (client, account) => {
    let readPosts = 0;
    let reactedCount = 0;
    const cleanChannels = params.channels.map((c) => c.trim()).filter(Boolean).slice(0, 5);

    for (const ch of cleanChannels) {
      const entity = await client.getEntity(ch);
      const msgs = await client.getMessages(entity, { limit: 3 });
      readPosts += msgs.length;
      if (msgs.length > 0) {
        await client.markAsRead(entity).catch(() => {});
        if (params.reactEmoji) {
          try {
            await client.invoke(
              new Api.messages.SendReaction({
                peer: entity,
                msgId: msgs[0].id,
                reaction: [new Api.ReactionEmoji({ emoticon: params.reactEmoji })],
              })
            );
            reactedCount += 1;
          } catch {
            // Skip gracefully if channel reactions are disabled
          }
        }
      }
    }

    const nextHours = account.warmingHours + 1;
    const nextTrust = calculateTrustScore({
      sessionAgeDays: account.sessionAgeDays,
      has2FA: account.has2FA,
      hasAvatar: account.hasAvatar,
      hasBio: account.hasBio,
      warmingHours: nextHours,
      state: account.state,
    });
    const updated: StoredAccountRow = {
      ...account,
      warmingHours: nextHours,
      trustScore: nextTrust,
      state: nextTrust >= 65 && account.state === 'Warming' ? 'Active' : account.state,
      lastCheckedAt: new Date().toISOString(),
    };
    upsertAccount(updated);
    appendLogEntry(
      'System',
      account.phone,
      `جولة تسخين فعلية: قراءة ${readPosts} منشور وتفاعل ${reactedCount} في ${cleanChannels.join(', ')}`,
      'success'
    );
    const { sessionString: _s, ...pub } = updated;
    return { account: pub, readPosts, reactedCount };
  });
}

export async function runRealMeshChat(params: {
  fromAccountId: string;
  toAccountId: string;
  message: string;
  twoWayReplyText?: string;
}) {
  const targetAccount = getAccountById(params.toAccountId, false);
  if (!targetAccount) throw new Error('الحساب المستقبل غير موجود.');
  const peer = targetAccount.username || targetAccount.phone;
  if (!peer) throw new Error('الحساب المستقبل لا يمتلك يوزر أو رقم هاتف للمراسلة.');

  const fromRes = await withAccountClient(params.fromAccountId, async (client, fromAcc) => {
    try {
      await client.invoke(
        new Api.messages.SetTyping({
          peer,
          action: new Api.SendMessageTypingAction(),
        })
      );
      await new Promise((r) => setTimeout(r, 900));
    } catch {
      // Typing indicator is optional
    }
    await client.sendMessage(peer, { message: params.message.trim() });
    const nextHours = fromAcc.warmingHours + 1;
    const nextTrust = calculateTrustScore({
      sessionAgeDays: fromAcc.sessionAgeDays,
      has2FA: fromAcc.has2FA,
      hasAvatar: fromAcc.hasAvatar,
      hasBio: fromAcc.hasBio,
      warmingHours: nextHours,
      state: fromAcc.state,
    });
    upsertAccount({
      ...fromAcc,
      warmingHours: nextHours,
      trustScore: nextTrust,
      lastCheckedAt: new Date().toISOString(),
    });
    appendLogEntry(
      'System',
      fromAcc.phone,
      `محادثة بينية حقيقية إلى ${targetAccount.displayName} (${peer})`,
      'success'
    );
    return { fromName: fromAcc.displayName, fromPeer: fromAcc.username || fromAcc.phone };
  });

  let replied = false;
  if (params.twoWayReplyText?.trim() && fromRes.fromPeer) {
    try {
      await new Promise((r) => setTimeout(r, 1200));
      await withAccountClient(params.toAccountId, async (replyClient, toAcc) => {
        await replyClient.sendMessage(fromRes.fromPeer, { message: params.twoWayReplyText!.trim() });
        const nextH = toAcc.warmingHours + 1;
        upsertAccount({
          ...toAcc,
          warmingHours: nextH,
          trustScore: calculateTrustScore({
            sessionAgeDays: toAcc.sessionAgeDays,
            has2FA: toAcc.has2FA,
            hasAvatar: toAcc.hasAvatar,
            hasBio: toAcc.hasBio,
            warmingHours: nextH,
            state: toAcc.state,
          }),
          lastCheckedAt: new Date().toISOString(),
        });
        replied = true;
      });
    } catch {
      // non-fatal if reply fails
    }
  }

  return { ok: true, from: fromRes.fromName, to: targetAccount.displayName, twoWayReplied: replied };
}

export async function fetchChannelArchiveMessages(params: {
  accountId: string;
  targetGroup: string;
  limit: number;
}) {
  return withAccountClient(params.accountId, async (client, account) => {
    const entity = await client.getEntity(params.targetGroup.trim());
    const maxCount = Math.min(100, Math.max(5, params.limit));
    const msgs = await client.getMessages(entity, { limit: maxCount });
    const items = msgs.map((m) => ({
      id: m.id,
      dateIso: new Date(m.date * 1000).toISOString(),
      text: m.message || '',
      views: typeof m.views === 'number' ? m.views : 0,
      hasMedia: Boolean(m.media),
    }));
    appendLogEntry(
      'System',
      account.phone,
      `أرشفة ${items.length} منشور فعلي من ${params.targetGroup}`,
      'success'
    );
    return items;
  });
}

export async function inviteSingleLeadToGroup(params: {
  accountId: string;
  targetGroup: string;
  lead: AudienceLead;
  dmFallbackOnPrivacy?: boolean;
  isBasicGroup?: boolean;
  phoneMode?: boolean;
}): Promise<{
  status: 'added' | 'privacy_restricted' | 'skipped' | 'soft_fail';
  errorCode?: string;
  message: string;
  memberCountAfter?: number;
}> {
  const peerTarget = params.lead.username || params.lead.userId || params.lead.phone;
  if (!peerTarget) {
    throw new Error('USERNAME_INVALID: العضو لا يمتلك معرفاً قابلاً للإضافة.');
  }

  return withAccountClient(params.accountId, async (client, account) => {
    const channel = await client.getEntity(params.targetGroup.trim());
    let userEntity: Api.TypeInputPeer;

    if (params.phoneMode && params.lead.phone && !params.lead.username && !params.lead.userId) {
      const imported = await client.invoke(
        new Api.contacts.ImportContacts({
          contacts: [
            new Api.InputPhoneContact({
              clientId: BigInt(Date.now()) as unknown as import('big-integer').BigInteger,
              phone: params.lead.phone,
              firstName: params.lead.displayName || 'عضو',
              lastName: '',
            }),
          ],
        })
      );
      const users = (imported as { users?: Api.TypeUser[] }).users ?? [];
      if (users.length === 0) {
        return {
          status: 'skipped',
          errorCode: 'PhoneNotOccupiedError',
          message: 'رقم الهاتف غير مسجل على تيليغرام (PhoneNotOccupied).',
        };
      }
      userEntity = await client.getInputEntity(users[0]);
    } else {
      userEntity = await client.getInputEntity(peerTarget);
    }

    try {
      let res: unknown;
      if (params.isBasicGroup) {
        const chatId = (channel as { id?: import('big-integer').BigInteger }).id;
        res = await client.invoke(
          new Api.messages.AddChatUser({
            chatId: chatId!,
            userId: userEntity as unknown as Api.TypeInputUser,
            fwdLimit: 10,
          })
        );
      } else {
        res = await client.invoke(
          new Api.channels.InviteToChannel({
            channel,
            users: [userEntity as unknown as Api.TypeInputUser],
          })
        );
      }

      const missingInvitees = (res as { missingInvitees?: unknown[] })?.missingInvitees ?? [];
      if (Array.isArray(missingInvitees) && missingInvitees.length > 0) {
        return {
          status: 'soft_fail',
          errorCode: 'SoftFailError',
          message: 'فشل ناعم: قُبل الطلب لكن لم يُضَف العضو (missingInvitees).',
        };
      }

      upsertAccount({
        ...account,
        dailyAddsUsed: account.dailyAddsUsed + 1,
        lastCheckedAt: new Date().toISOString(),
      });
      incrementDailyStat('adds', 1);
      appendLogEntry(
        'System',
        account.phone,
        `تمت إضافة ${params.lead.displayName} (${peerTarget}) إلى ${params.targetGroup}`,
        'success'
      );
      return { status: 'added', message: 'تمت الإضافة بنجاح' };
    } catch (err) {
      const code = ((err as { errorMessage?: string; message?: string }).errorMessage || '').toUpperCase();
      if (code.includes('USER_PRIVACY_RESTRICTED') && params.dmFallbackOnPrivacy !== false) {
        upsertLeads([{ ...params.lead, inDmFallbackQueue: true }]);
        appendLogEntry(
          'UserPrivacyRestrictedError',
          account.phone,
          `خصوصية مقيدة للعضو ${params.lead.displayName} — نُقل إلى طابور DM Fallback`,
          'info'
        );
        return {
          status: 'privacy_restricted',
          errorCode: 'UserPrivacyRestrictedError',
          message: 'تقييد خصوصية — نُقل إلى طابور DM Fallback',
        };
      }
      throw err;
    }
  });
}

export async function joinOrLeaveTelegramChat(params: {
  accountId: string;
  targetGroup: string;
  action: 'join' | 'leave';
}) {
  return withAccountClient(params.accountId, async (client, account) => {
    const inviteHash = parseTelegramInviteHash(params.targetGroup);
    if (params.action === 'join' && inviteHash) {
      await client.invoke(new Api.messages.ImportChatInvite({ hash: inviteHash }));
      incrementAccountJoinCount(account.id, 1);
      appendLogEntry('System', account.phone, `انضمام عبر رابط دعوة خاص إلى ${params.targetGroup}`, 'success');
      return { ok: true };
    }

    const entity = await client.getEntity(params.targetGroup.trim());
    if (params.action === 'join') {
      await client.invoke(new Api.channels.JoinChannel({ channel: entity }));
      incrementAccountJoinCount(account.id, 1);
      appendLogEntry('System', account.phone, `انضمام فعلي إلى ${params.targetGroup}`, 'success');
    } else {
      await client.invoke(new Api.channels.LeaveChannel({ channel: entity }));
      appendLogEntry('System', account.phone, `مغادرة فعلية من ${params.targetGroup}`, 'info');
    }
    return { ok: true };
  });
}

export async function batchJoinOrLeaveTelegramChat(params: {
  accountIds: string[];
  targetGroup: string;
  action: 'join' | 'leave';
}) {
  let successCount = 0;
  const errors: string[] = [];
  for (const accId of params.accountIds.slice(0, 20)) {
    try {
      await joinOrLeaveTelegramChat({ accountId: accId, targetGroup: params.targetGroup, action: params.action });
      successCount += 1;
      await new Promise((r) => setTimeout(r, 900));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'فشل');
    }
  }
  return { successCount, errors };
}

export async function cloneTelegramGroup(params: {
  accountId: string;
  sourceGroup: string;
  newTitle: string;
  historyLimit: number;
  includeMedia?: boolean;
}) {
  return withAccountClient(params.accountId, async (client, account) => {
    const srcEntity = await client.getEntity(params.sourceGroup.trim());
    let srcAbout = `مجموعة منشأة من ${params.sourceGroup}`;
    try {
      const full = await client.invoke(new Api.channels.GetFullChannel({ channel: srcEntity }));
      if (full.fullChat.about) srcAbout = full.fullChat.about;
    } catch {
      // fallback if source is not a channel/supergroup
    }

    const srcMsgs = await client.getMessages(srcEntity, {
      limit: Math.min(30, Math.max(1, params.historyLimit)),
    });

    const created = await client.invoke(
      new Api.channels.CreateChannel({
        title: params.newTitle.trim(),
        about: srcAbout,
        megagroup: true,
      })
    );
    const createdUpdates = created as unknown as { chats?: Api.TypeChat[] };
    const newChat = createdUpdates.chats?.[0];
    if (!newChat) {
      throw new Error('تم إنشاء الطلب لكن تعذر قراءة معرف المجموعة الجديدة.');
    }

    let copied = 0;
    for (const msg of srcMsgs.reverse()) {
      const hasText = Boolean(msg.message?.trim());
      if (params.includeMedia && msg.media) {
        try {
          const buf = await client.downloadMedia(msg, {});
          if (buf && Buffer.isBuffer(buf) && buf.length > 0) {
            await client.sendFile(newChat, { file: buf, caption: msg.message || '' });
            copied += 1;
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
        } catch {
          // fallback to text only if media download fails
        }
      }
      if (!hasText) continue;
      await client.sendMessage(newChat, { message: msg.message });
      copied += 1;
      await new Promise((r) => setTimeout(r, 450));
    }

    appendLogEntry(
      'System',
      account.phone,
      `استنساخ المجموعة "${params.newTitle}" (الوصف + ${copied} منشور) من ${params.sourceGroup}`,
      'success'
    );
    return { title: params.newTitle, copiedMessages: copied, aboutCopied: srcAbout };
  });
}

export async function reactAndViewTelegramPost(params: {
  accountIds: string[];
  channel: string;
  msgId: number;
  emoji?: string;
}) {
  let viewedCount = 0;
  let reactedCount = 0;
  const errors: string[] = [];

  for (const accId of params.accountIds.slice(0, 15)) {
    try {
      await withAccountClient(accId, async (client) => {
        const entity = await client.getEntity(params.channel.trim());
        await client.invoke(
          new Api.messages.GetMessagesViews({
            peer: entity,
            id: [params.msgId],
            increment: true,
          })
        );
        viewedCount += 1;
        if (params.emoji?.trim()) {
          await client.invoke(
            new Api.messages.SendReaction({
              peer: entity,
              msgId: params.msgId,
              reaction: [new Api.ReactionEmoji({ emoticon: params.emoji.trim() })],
            })
          );
          reactedCount += 1;
        }
      });
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'خطأ غير متوقع');
    }
  }

  appendLogEntry(
    'System',
    params.channel,
    `تنفيذ تعزيز فعلي للمنشور #${params.msgId}: ${viewedCount} مشاهدة و ${reactedCount} تفاعل`,
    viewedCount > 0 ? 'success' : 'warning'
  );
  return { viewedCount, reactedCount, errors };
}

export async function voteInTelegramPoll(params: {
  accountIds: string[];
  channel: string;
  msgId: number;
  optionIndex: number;
}) {
  let votedCount = 0;
  const errors: string[] = [];

  for (const accId of params.accountIds.slice(0, 15)) {
    try {
      await withAccountClient(accId, async (client) => {
        const entity = await client.getEntity(params.channel.trim());
        const msgs = await client.getMessages(entity, { ids: [params.msgId] });
        const pollMsg = msgs[0];
        const media = pollMsg?.media;
        if (!(media instanceof Api.MessageMediaPoll)) {
          throw new Error('الرسالة المحددة لا تحتوي على استطلاع تصويت (Poll).');
        }
        const answer = media.poll.answers[params.optionIndex];
        if (!answer) {
          throw new Error(`فهرس الخيار (${params.optionIndex + 1}) غير موجود في الاستطلاع.`);
        }
        await client.invoke(
          new Api.messages.SendVote({
            peer: entity,
            msgId: params.msgId,
            options: [answer.option],
          })
        );
        votedCount += 1;
      });
      await new Promise((r) => setTimeout(r, 700));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'تعذر التصويت');
    }
  }

  appendLogEntry(
    'System',
    params.channel,
    `تصويت فعلي على استطلاع #${params.msgId} (الخيار ${params.optionIndex + 1}): ${votedCount} صوت`,
    votedCount > 0 ? 'success' : 'warning'
  );
  return { votedCount, errors };
}

export async function postNeuroCommentOnChannel(params: {
  accountId: string;
  channel: string;
  msgId?: number;
  buildComment: (postText: string) => Promise<string>;
}) {
  return withAccountClient(params.accountId, async (client, account) => {
    const entity = await client.getEntity(params.channel.trim());
    let targetPostId = params.msgId;
    let postText = '';

    if (!targetPostId) {
      const latest = await client.getMessages(entity, { limit: 1 });
      if (!latest[0]) throw new Error('لم يتم العثور على منشورات في القناة المحددة.');
      targetPostId = latest[0].id;
      postText = latest[0].message || '';
    } else {
      const fetched = await client.getMessages(entity, { ids: [targetPostId] });
      postText = fetched[0]?.message || '';
    }

    const discussion = await client.invoke(
      new Api.messages.GetDiscussionMessage({
        peer: entity,
        msgId: targetPostId,
      })
    );
    const discussionMsg = discussion.messages[0];
    if (!discussionMsg || !discussion.chats[0]) {
      throw new Error('هذه القناة لا تمتلك مجموعة تعليقات/نقاش مربوطة لهذا المنشور.');
    }

    const commentText = await params.buildComment(postText);
    await client.sendMessage(discussion.chats[0], {
      message: commentText,
      replyTo: discussionMsg.id,
    });
    incrementDailyStat('dms', 1);
    appendLogEntry(
      'System',
      account.phone,
      `تعليق عصبي (Neurocomment) على منشور #${targetPostId} في ${params.channel}`,
      'success'
    );
    return { postId: targetPostId, commentText };
  });
}

// ==========================================
// Phase 2: Silent Check, Bulk 2FA, Reset Sessions, & Contacts
// ==========================================
export async function runSilentAccountCheck(accountId: string) {
  const account = getAccountById(accountId, true);
  if (!account) throw new Error('الحساب غير موجود.');
  if (!account.sessionString || !account.apiKeyId) {
    upsertAccount({
      ...account,
      silentCheckStatus: 'no_session',
      lastCheckedAt: new Date().toISOString(),
    });
    return { accountId, status: 'no_session' as const };
  }
  const apiKey = getApiKeyById(account.apiKeyId);
  if (!apiKey) {
    upsertAccount({
      ...account,
      silentCheckStatus: 'no_api_key',
      lastCheckedAt: new Date().toISOString(),
    });
    return { accountId, status: 'no_api_key' as const };
  }

  const client = createClient(
    account.sessionString,
    Number(apiKey.apiId),
    apiKey.apiHash,
    account.fingerprint,
    account.proxyId
  );

  try {
    await client.connect();
    const me = (await client.getMe()) as Api.User;
    const isRestricted = Boolean(me.restricted);
    const nextState = isRestricted ? ('Quarantined' as const) : ('Active' as const);
    upsertAccount({
      ...account,
      displayName: [me.firstName, me.lastName].filter(Boolean).join(' ') || account.displayName,
      username: me.username ? `@${me.username}` : account.username,
      state: nextState,
      silentCheckStatus: isRestricted ? 'restricted' : 'ok',
      folderId: isRestricted ? 3 : account.folderId ?? 1,
      lastCheckedAt: new Date().toISOString(),
    });
    return { accountId, status: isRestricted ? ('restricted' as const) : ('ok' as const) };
  } catch (err) {
    const code = ((err as { errorMessage?: string; message?: string })?.errorMessage ||
      (err instanceof Error ? err.message : 'UNKNOWN')).toUpperCase();
    if (code.includes('PHONE_NUMBER_BANNED') || code.includes('USER_DEACTIVATED_BAN')) {
      upsertAccount({
        ...account,
        state: 'Banned',
        silentCheckStatus: 'banned',
        folderId: 4,
        trustScore: 0,
        lastCheckedAt: new Date().toISOString(),
      });
      return { accountId, status: 'banned' as const };
    }
    if (code.includes('AUTH_KEY_UNREGISTERED') || code.includes('SESSION_REVOKED') || code.includes('USER_DEACTIVATED')) {
      upsertAccount({
        ...account,
        state: 'Session Revoked',
        silentCheckStatus: 'revoked',
        folderId: 5,
        lastCheckedAt: new Date().toISOString(),
      });
      return { accountId, status: 'revoked' as const };
    }
    upsertAccount({
      ...account,
      silentCheckStatus: 'network_error',
      lastCheckedAt: new Date().toISOString(),
    });
    return { accountId, status: 'network_error' as const, error: code };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export async function bulkSetAccount2fa(params: {
  accountIds: string[];
  newPassword: string;
  currentPassword?: string;
  hint?: string;
  recoveryEmail?: string;
  delaySec?: number;
}) {
  let updatedCount = 0;
  const errors: string[] = [];
  const results: Array<{
    accountId: string;
    phone: string;
    status: 'ok' | 'error';
    error?: string;
    healthBefore?: number;
    healthAfter?: number;
    warmingGuarded?: boolean;
  }> = [];

  const list = params.accountIds.slice(0, 50);
  const delayMs = Math.max(0, Math.min(30, Number(params.delaySec) || 0)) * 1000;
  const cleanEmail = params.recoveryEmail?.trim() || undefined;

  for (let i = 0; i < list.length; i += 1) {
    const accId = list[i];
    const baseAcc = getAccountById(accId, false);
    const phone = baseAcc?.phone || accId;
    emitSseEvent('bulk_2fa_progress', {
      index: i + 1,
      total: list.length,
      accountId: accId,
      phone,
      status: 'running',
    });

    try {
      await withAccountClient(accId, async (client, account) => {
        const pwdInfo = await client.invoke(new Api.account.GetPassword());
        const storedPwd = accountsRepo.getStoredAccount2faPassword(account.id);
        const activeCurrent = params.currentPassword || storedPwd;
        const currentCheck =
          pwdInfo.hasPassword && activeCurrent
            ? await computeCheck(pwdInfo, activeCurrent)
            : new Api.InputCheckPasswordEmpty();

        const algo = pwdInfo.newAlgo;
        if (!(algo instanceof Api.PasswordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow)) {
          throw new Error('خوارزمية تشفير كلمة المرور غير مدعومة لهذا الحساب.');
        }

        const newHash = await computeDigest(algo, params.newPassword);
        await client.invoke(
          new Api.account.UpdatePasswordSettings({
            password: currentCheck,
            newSettings: new Api.account.PasswordInputSettings({
              newAlgo: algo,
              newPasswordHash: newHash,
              hint: params.hint || '',
              email: cleanEmail,
            }),
          })
        );

        accountsRepo.setStoredAccount2faPassword(account.id, params.newPassword);
        const healthBefore = account.healthScore ?? account.trustScore;
        const nextHealth = computeAccountHealthAndRisk({
          sessionAgeDays: account.sessionAgeDays,
          has2FA: true,
          hasAvatar: account.hasAvatar,
          hasBio: account.hasBio,
          warmingHours: account.warmingHours,
          state: account.state, // Conflict #4: never auto-promote Warming -> Active on 2FA bump
          proxyId: account.proxyId,
          residentialProxyMode: account.residentialProxyMode,
          unknownSessionsCount: account.unknownSessionsCount,
          floodWaitEvents24h: account.floodWaitEvents24h,
        });
        const warmingGuarded = account.state === 'Warming' || account.warmingHours < 4;
        const nowIso = new Date().toISOString();
        upsertAccount({
          ...account,
          has2FA: true,
          twoFaUpdatedAt: nowIso,
          hasRecoveryEmail: Boolean(cleanEmail) || account.hasRecoveryEmail,
          recoveryEmailHint: cleanEmail
            ? cleanEmail.replace(/(^.).*(@.*$)/, '$1***$2')
            : account.recoveryEmailHint,
          trustScore: nextHealth.healthScore,
          healthScore: nextHealth.healthScore,
          riskScore: nextHealth.riskScore,
          lastCheckedAt: nowIso,
        });
        appendLogEntry(
          'System',
          account.phone,
          warmingGuarded
            ? 'تفعيل 2FA وحفظه مشفراً (مع إبقاء الحساب ضمن حماية التسخين وعدم ترقيته تلقائياً)'
            : 'تم تفعيل/تحديث كلمة مرور التحقق بخطوتين (2FA) وحفظها مشفرة في الخزينة',
          'success'
        );
        updatedCount += 1;
        results.push({
          accountId: account.id,
          phone: account.phone,
          status: 'ok',
          healthBefore,
          healthAfter: nextHealth.healthScore,
          warmingGuarded,
        });
        emitSseEvent('bulk_2fa_progress', {
          index: i + 1,
          total: list.length,
          accountId: account.id,
          phone: account.phone,
          status: 'ok',
          healthBefore,
          healthAfter: nextHealth.healthScore,
          warmingGuarded,
        });
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'فشل تعيين 2FA';
      errors.push(`${phone}: ${msg}`);
      results.push({ accountId: accId, phone, status: 'error', error: msg });
      emitSseEvent('bulk_2fa_progress', {
        index: i + 1,
        total: list.length,
        accountId: accId,
        phone,
        status: 'error',
        error: msg,
      });
    }

    if (delayMs > 0 && i < list.length - 1) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  return { updatedCount, total: list.length, errors, results };
}

export async function bulkResetOtherSessions(accountIds: string[], delaySec = 0) {
  let resetCount = 0;
  const errors: string[] = [];
  const list = accountIds.slice(0, 50);
  const delayMs = Math.max(0, Math.min(30, Number(delaySec) || 0)) * 1000;

  for (let i = 0; i < list.length; i += 1) {
    const accId = list[i];
    try {
      await withAccountClient(accId, async (client, account) => {
        // Api.auth.ResetAuthorizations always terminates OTHER sessions only, keeping current session intact.
        await client.invoke(new Api.auth.ResetAuthorizations());
        upsertAccount({ ...account, unknownSessionsCount: 0 });
        appendLogEntry('System', account.phone, 'تم تسجيل الخروج من كافة الأجهزة والجلسات الأخرى (مع حفظ الجلسة الحالية)', 'success');
        resetCount += 1;
        emitSseEvent('bulk_sessions_progress', {
          index: i + 1,
          total: list.length,
          accountId: account.id,
          phone: account.phone,
          status: 'ok',
        });
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'فشل إنهاء الجلسات الأخرى';
      errors.push(msg);
      emitSseEvent('bulk_sessions_progress', {
        index: i + 1,
        total: list.length,
        accountId: accId,
        status: 'error',
        error: msg,
      });
    }
    if (delayMs > 0 && i < list.length - 1) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  return { resetCount, total: list.length, errors };
}

export async function syncAccountContacts(accountId: string) {
  return withAccountClient(accountId, async (client, account) => {
    const res = await client.invoke(new Api.contacts.GetContacts({ hash: 0 as unknown as Api.long }));
    const importedList: Array<{ phone: string; firstName: string; lastName: string; isMutual: boolean }> = [];
    if (res instanceof Api.contacts.Contacts) {
      for (const u of res.users) {
        if (u instanceof Api.User && u.phone) {
          importedList.push({
            phone: u.phone.startsWith('+') ? u.phone : `+${u.phone}`,
            firstName: u.firstName || '',
            lastName: u.lastName || '',
            isMutual: Boolean(u.mutualContact),
          });
        }
      }
    }
    const savedCount = upsertAccountContacts(account.id, importedList);
    appendLogEntry('System', account.phone, `مزامنة ${savedCount} جهة اتصال من الحساب`, 'info');
    return { savedCount, contacts: listAccountContacts(account.id) };
  });
}

export async function importContactsToAccount(
  accountId: string,
  entries: Array<{ phone: string; firstName: string; lastName: string }>
) {
  return withAccountClient(accountId, async (client, account) => {
    const slice = entries.slice(0, 50);
    const inputContacts = slice.map(
      (entry, idx) =>
        new Api.InputPhoneContact({
          clientId: (idx + 1) as unknown as Api.long,
          phone: entry.phone,
          firstName: entry.firstName || 'Contact',
          lastName: entry.lastName || '',
        })
    );
    const result = await client.invoke(new Api.contacts.ImportContacts({ contacts: inputContacts }));
    const mutualPhones = new Set<string>();
    for (const u of result.users) {
      if (u instanceof Api.User && u.phone && u.mutualContact) {
        mutualPhones.add(u.phone.startsWith('+') ? u.phone : `+${u.phone}`);
      }
    }
    upsertAccountContacts(
      account.id,
      slice.map((e) => ({
        phone: e.phone,
        firstName: e.firstName,
        lastName: e.lastName,
        isMutual: mutualPhones.has(e.phone),
      }))
    );
    appendLogEntry('System', account.phone, `استيراد ${slice.length} جهة اتصال إلى دفتر الحساب`, 'success');
    return {
      importedCount: result.imported.length,
      totalSubmitted: slice.length,
      contacts: listAccountContacts(account.id),
    };
  });
}

// ==========================================
// Phase 3: Gradual Warming Plan Execution, Mesh Round & Multi-Target Batch Joiner
// ==========================================
export async function executeWarmingPlanStep(accountId: string, forceRun = false) {
  const plan = getWarmingPlanByAccount(accountId);
  if (!plan) {
    throw new Error('لا توجد خطة تسخين مفعّلة لهذا الحساب.');
  }
  if (plan.isCompleted) {
    throw new Error('اكتملت خطة التسخين المتدرجة لهذا الحساب بالفعل.');
  }
  const cooldownHrs = Math.max(1, Math.min(168, Number(plan.cooldownHours ?? 23)));
  if (!forceRun && !isWarmingPlanDueForDay(plan.lastExecutedAt, Date.now(), cooldownHrs)) {
    throw new Error(`تم تنفيذ خطوة اليوم مسبقاً خلال آخر ${cooldownHrs} ساعة.`);
  }

  const account = getAccountById(accountId, false);
  if (!account) {
    throw new Error('الحساب غير موجود.');
  }

  const daySpec = getWarmingDaySpec(plan);
  const autoCfg = getAutoWarmerConfig();
  const safeChannels =
    Array.isArray(autoCfg.channels) && autoCfg.channels.length > 0
      ? autoCfg.channels
      : ['@telegram', '@durov'];

  let executedLiveMtproto = false;
  let readPosts = 0;
  let reactedCount = 0;
  let meshExecuted = 0;

  if (account.hasConnectedSession) {
    const channelSubset = safeChannels.slice(0, Math.min(safeChannels.length, Math.max(1, daySpec.channelReads)));
    const warmRes = await runRealWarmChannelAction({
      accountId: account.id,
      channels: channelSubset,
      reactEmoji: daySpec.reactions > 0 ? autoCfg.reactEmoji || '👍' : undefined,
    });
    executedLiveMtproto = true;
    readPosts = warmRes.readPosts;
    reactedCount = warmRes.reactedCount;

    if (daySpec.meshChats > 0) {
      const peer = listAccounts(false).find(
        (a) => a.id !== account.id && a.hasConnectedSession && (a.state === 'Active' || a.state === 'Warming')
      );
      if (peer) {
        try {
          await runRealMeshChat({
            fromAccountId: account.id,
            toAccountId: peer.id,
            message: 'السلام عليكم، كيف حالك اليوم؟',
            twoWayReplyText: 'وعليكم السلام، كل شيء ممتاز!',
          });
          meshExecuted = 1;
        } catch {
          // non-fatal if mesh chat peer unavailable
        }
      }
    }
  } else {
    const nextHours = account.warmingHours + 1;
    const nextTrust = calculateTrustScore({
      sessionAgeDays: account.sessionAgeDays,
      has2FA: account.has2FA,
      hasAvatar: account.hasAvatar,
      hasBio: account.hasBio,
      warmingHours: nextHours,
      state: account.state,
    });
    upsertAccount({
      ...account,
      warmingHours: nextHours,
      trustScore: nextTrust,
      state: nextTrust >= 65 && account.state === 'Warming' ? 'Active' : account.state,
      lastCheckedAt: new Date().toISOString(),
    });
  }

  const finished = plan.currentDay >= plan.totalDays;
  const nextDay = finished ? plan.totalDays : plan.currentDay + 1;
  const updatedPlan = upsertWarmingPlan(accountId, plan.planType, {
    currentDay: nextDay,
    lastExecutedAt: new Date().toISOString(),
    isCompleted: finished,
  });

  if (finished) {
    const latestAcc = getAccountById(accountId, false);
    if (latestAcc && latestAcc.state === 'Warming' && latestAcc.trustScore >= 65) {
      upsertAccount({ ...latestAcc, state: 'Active', lastCheckedAt: new Date().toISOString() });
    }
  }

  appendLogEntry(
    'System',
    account.phone,
    `خطة التسخين (${plan.planType}) — يوم ${plan.currentDay}/${plan.totalDays}${
      executedLiveMtproto ? `: قراءة ${readPosts}، تفاعل ${reactedCount}، ربط بيني ${meshExecuted}` : ' (تحديث سجل)'
    }`,
    'success'
  );

  return {
    plan: updatedPlan,
    executedDay: plan.currentDay,
    executedLiveMtproto,
    readPosts,
    reactedCount,
    meshExecuted,
  };
}

export async function runBatchMeshRound(params: {
  accountIds: string[];
  rounds?: number;
  openingMessage?: string;
  replyMessage?: string;
}) {
  const uniqueIds = Array.from(new Set(params.accountIds.map(String))).slice(0, 20);
  const connected = listAccounts(false).filter((a) => uniqueIds.includes(a.id) && a.hasConnectedSession);
  if (connected.length < 2) {
    throw new Error('يجب تحديد حسابين متصلين على الأقل لتشغيل جولة الربط البيني.');
  }

  const totalRounds = Math.min(3, Math.max(1, Number(params.rounds) || 1));
  const opening = params.openingMessage?.trim() || 'السلام عليكم، كيف الأمور اليوم؟';
  const reply = params.replyMessage?.trim() || 'وعليكم السلام، كل شيء ممتاز ولله الحمد!';

  let executedPairs = 0;
  const errors: string[] = [];

  for (let r = 0; r < totalRounds; r++) {
    for (let i = 0; i < connected.length; i++) {
      const fromAcc = connected[i];
      const toAcc = connected[(i + 1 + r) % connected.length];
      if (!toAcc || fromAcc.id === toAcc.id) continue;
      try {
        await runRealMeshChat({
          fromAccountId: fromAcc.id,
          toAccountId: toAcc.id,
          message: opening,
          twoWayReplyText: reply,
        });
        executedPairs += 1;
        await new Promise((resolve) => setTimeout(resolve, 750));
      } catch (err) {
        errors.push(`${fromAcc.phone} -> ${toAcc.phone}: ${err instanceof Error ? err.message : 'فشل'}`);
      }
    }
  }

  return { executedPairs, errors };
}

export async function checkInviteLinksForAccount(params: {
  accountId: string;
  targets: string[];
}): Promise<InviteLinkCheckResult[]> {
  const cleanTargets = params.targets.map((t) => t.trim()).filter(Boolean).slice(0, 30);
  const results: InviteLinkCheckResult[] = [];
  if (cleanTargets.length === 0) return results;

  await withAccountClient(params.accountId, async (client) => {
    for (const target of cleanTargets) {
      const hash = parseTelegramInviteHash(target);
      if (hash) {
        try {
          const check = await client.invoke(new Api.messages.CheckChatInvite({ hash }));
          if (check instanceof Api.ChatInviteAlready) {
            const chat = check.chat as { title?: string; participantsCount?: number; broadcast?: boolean };
            results.push({
              target,
              isPrivateInvite: true,
              status: 'already_joined',
              title: chat.title || '',
              participantsCount: typeof chat.participantsCount === 'number' ? chat.participantsCount : undefined,
              isBroadcast: Boolean(chat.broadcast),
            });
          } else if (check instanceof Api.ChatInvite) {
            results.push({
              target,
              isPrivateInvite: true,
              status: check.requestNeeded ? 'request_needed' : 'valid',
              title: check.title || '',
              participantsCount: typeof check.participantsCount === 'number' ? check.participantsCount : undefined,
              isBroadcast: Boolean(check.broadcast),
            });
          } else if (check instanceof Api.ChatInvitePeek) {
            const chat = check.chat as { title?: string; participantsCount?: number; broadcast?: boolean };
            results.push({
              target,
              isPrivateInvite: true,
              status: 'valid',
              title: chat.title || '',
              participantsCount: typeof chat.participantsCount === 'number' ? chat.participantsCount : undefined,
              isBroadcast: Boolean(chat.broadcast),
            });
          } else {
            results.push({ target, isPrivateInvite: true, status: 'valid' });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const upper = msg.toUpperCase();
          if (upper.includes('EXPIRED')) {
            results.push({ target, isPrivateInvite: true, status: 'expired', error: 'رابط الدعوة منتهي الصلاحية' });
          } else if (upper.includes('INVALID')) {
            results.push({ target, isPrivateInvite: true, status: 'invalid', error: 'رابط الدعوة غير صالح' });
          } else {
            results.push({ target, isPrivateInvite: true, status: 'error', error: msg });
          }
        }
      } else {
        try {
          const ent = await client.getEntity(target);
          if (ent instanceof Api.Channel) {
            results.push({
              target,
              isPrivateInvite: false,
              status: ent.left === false ? 'already_joined' : 'valid',
              title: ent.title || target,
              participantsCount: typeof ent.participantsCount === 'number' ? ent.participantsCount : undefined,
              isBroadcast: Boolean(ent.broadcast),
            });
          } else if (ent instanceof Api.Chat) {
            results.push({
              target,
              isPrivateInvite: false,
              status: ent.left ? 'valid' : 'already_joined',
              title: ent.title || target,
              participantsCount: typeof ent.participantsCount === 'number' ? ent.participantsCount : undefined,
              isBroadcast: false,
            });
          } else {
            results.push({ target, isPrivateInvite: false, status: 'invalid', error: 'الهدف ليس قناة أو مجموعة' });
          }
        } catch (err) {
          results.push({
            target,
            isPrivateInvite: false,
            status: 'error',
            error: err instanceof Error ? err.message : 'تعذر العثور على الهدف',
          });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  });

  return results;
}

export async function runBatchMultiTargetJoinLeave(params: {
  accountIds: string[];
  targets: string[];
  action: 'join' | 'leave';
  delayMs?: number;
  maxDelayMs?: number;
  maxTargets?: number;
}) {
  const cleanIds = Array.from(new Set(params.accountIds.map(String))).slice(0, 50);
  const targetCap = Math.max(1, Math.min(100, Math.round(Number(params.maxTargets ?? 25))));
  const cleanTargets = params.targets.slice(0, targetCap);
  const minStaggerMs = Math.min(30000, Math.max(400, Number(params.delayMs) || 900));
  const maxStaggerMs = Math.min(30000, Math.max(minStaggerMs, Number(params.maxDelayMs) || minStaggerMs));

  const results: BatchJoinTargetResult[] = [];
  let successCount = 0;
  let failCount = 0;
  const lockOwner = `batch-join:${Date.now()}`;

  for (const target of cleanTargets) {
    for (const accId of cleanIds) {
      const acc = getAccountById(accId, false);
      const accPhone = acc?.phone || accId;

      if (params.action === 'join' && acc) {
        const used = acc.dailyJoinsUsed ?? 0;
        const cap = acc.dailyJoinsCap ?? 15;
        if (used >= cap) {
          results.push({
            target,
            accountId: accId,
            accountPhone: accPhone,
            ok: false,
            error: `تم بلوغ سقف الانضمام اليومي (${used}/${cap})`,
          });
          failCount += 1;
          continue;
        }
      }

      if (!tryAcquireAccountLock(accId, { owner: lockOwner, module: 'scraper' })) {
        results.push({
          target,
          accountId: accId,
          accountPhone: accPhone,
          ok: false,
          error: 'الحساب منشغل بعملية أخرى (account_busy_lock)',
        });
        failCount += 1;
        continue;
      }

      try {
        await joinOrLeaveTelegramChat({ accountId: accId, targetGroup: target, action: params.action });
        results.push({ target, accountId: accId, accountPhone: accPhone, ok: true });
        successCount += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'فشل التنفيذ';
        results.push({ target, accountId: accId, accountPhone: accPhone, ok: false, error: msg });
        failCount += 1;
      } finally {
        releaseAccountLock(accId, lockOwner);
      }
      const waitMs =
        maxStaggerMs > minStaggerMs
          ? Math.round(minStaggerMs + Math.random() * (maxStaggerMs - minStaggerMs))
          : minStaggerMs;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  return { successCount, failCount, results };
}

/**
 * Live MTProto pass executing enabled Forwarder Links & Interceptor Rules.
 */
export async function executeLiveForwarderAndInterceptorPass(params: {
  accountId: string;
  messagesPerSource?: number;
  kind?: 'forwarders' | 'interceptors' | 'both';
  deduplicate?: boolean;
}) {
  const limit = Math.max(1, Math.min(10, Number(params.messagesPerSource ?? 3)));
  const mode = params.kind ?? 'both';
  const useDedup = Boolean(params.deduplicate);
  let forwarded = 0;
  let intercepted = 0;
  const details: string[] = [];
  const errors: string[] = [];

  let cursorMap: Record<string, number> = {};
  if (useDedup) {
    const raw = getSetting<Record<string, number> | string>('forwarder_last_msg_ids', {});
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      cursorMap = { ...raw };
    } else if (typeof raw === 'string' && raw.trim()) {
      try {
        cursorMap = JSON.parse(raw) as Record<string, number>;
      } catch {
        cursorMap = {};
      }
    }
  }
  let cursorDirty = false;

  await withAccountClient(params.accountId, async (client, account) => {
    if (mode === 'forwarders' || mode === 'both') {
      const links = (opsRepo.listForwarderLinks() as Array<Record<string, unknown>>).filter((f) => Boolean(f.enabled));
      for (const link of links.slice(0, 10)) {
        const sourcePeer = String(link.source_peer ?? '').trim();
        const targetPeer = String(link.target_peer ?? '').trim();
        const linkKey = `fwd:${String(link.id ?? sourcePeer)}:${targetPeer}`;
        const lastSeenId = Number(cursorMap[linkKey] ?? 0);
        if (!sourcePeer || !targetPeer) continue;
        try {
          const msgs = await client.getMessages(sourcePeer, { limit });
          let maxMsgId = lastSeenId;
          for (const m of msgs.reverse()) {
            const msgId = Number(m.id ?? 0);
            if (useDedup && msgId > 0 && msgId <= lastSeenId) continue;
            if (msgId > maxMsgId) maxMsgId = msgId;
            const rawText = m.message || '';
            if (!rawText.trim()) continue;
            const transformed = applyForwarderTransform(rawText, {
              stripLinks: link.mode === 'copy' || link.mode === 'rewrite',
              findReplace: link.replace_text
                ? String(link.replace_text)
                    .split('\n')
                    .map((line) => {
                      const [find, replace] = line.split('=>');
                      return { find: (find ?? '').trim(), replace: (replace ?? '').trim() };
                    })
                    .filter((p) => p.find.length > 0)
                : [],
            });
            if (!transformed.allowed || !transformed.text.trim()) continue;
            await client.sendMessage(targetPeer, { message: transformed.text.slice(0, 4000) });
            forwarded += 1;
            details.push(`نُسخ من ${sourcePeer} → ${targetPeer}`);
          }
          if (useDedup && maxMsgId > lastSeenId) {
            cursorMap[linkKey] = maxMsgId;
            cursorDirty = true;
          }
        } catch (err) {
          errors.push(`Forwarder ${sourcePeer}: ${err instanceof Error ? err.message : 'فشل'}`);
        }
      }
    }

    if (mode === 'interceptors' || mode === 'both') {
      const rules = (opsRepo.listInterceptorRules() as Array<Record<string, unknown>>).filter((r) => Boolean(r.enabled));
      for (const rule of rules.slice(0, 10)) {
        const sourcePeer = String(rule.source_peer ?? '').trim();
        const targetPeer = String(rule.target_peer ?? '').trim();
        const action = String(rule.action ?? 'notify');
        const ruleKey = `int:${String(rule.id ?? sourcePeer)}:${targetPeer}`;
        const lastSeenId = Number(cursorMap[ruleKey] ?? 0);
        if (!sourcePeer) continue;
        try {
          const msgs = await client.getMessages(sourcePeer, { limit });
          let maxMsgId = lastSeenId;
          for (const m of msgs.reverse()) {
            const msgId = Number(m.id ?? 0);
            if (useDedup && msgId > 0 && msgId <= lastSeenId) continue;
            if (msgId > maxMsgId) maxMsgId = msgId;
            const rawText = m.message || '';
            if (!extractInterceptorMatches(rawText, String(rule.keywords_csv ?? ''), String(rule.exclude_csv ?? ''))) {
              continue;
            }
            if ((action === 'forward' || action === 'copy') && targetPeer) {
              await client.sendMessage(targetPeer, { message: rawText.slice(0, 4000) });
            } else if (action === 'notify') {
              void emitOperationalEvent({
                eventType: 'interceptor.matched',
                severity: 'info',
                category: 'publishing',
                title: `اعتراض رسالة من ${sourcePeer}`,
                message: rawText.slice(0, 220),
              });
            }
            intercepted += 1;
            details.push(`اعتراض من ${sourcePeer} (${action})`);
          }
          if (useDedup && maxMsgId > lastSeenId) {
            cursorMap[ruleKey] = maxMsgId;
            cursorDirty = true;
          }
        } catch (err) {
          errors.push(`Interceptor ${sourcePeer}: ${err instanceof Error ? err.message : 'فشل'}`);
        }
      }
    }
    appendLogEntry(
      'System',
      account.phone,
      `تنفيذ جولة الإعادة والاعتراض الحية: ${forwarded} منسوخ، ${intercepted} معترض.`,
      errors.length > 0 ? 'warning' : 'success'
    );
  });

  if (useDedup && cursorDirty) {
    setSetting('forwarder_last_msg_ids', cursorMap);
  }

  return { forwarded, intercepted, details, errors };
}

/**
 * Real Telegram Bot API join-request approval / decline.
 */
export async function decideTelegramBotJoinRequest(params: {
  botId: string;
  chatId: string;
  userId: string;
  approve: boolean;
}) {
  const bot = getBotTokenById(params.botId);
  if (!bot) throw new Error('البوت المحدد غير موجود.');
  const method = params.approve ? 'approveChatJoinRequest' : 'declineChatJoinRequest';
  await callBotApi<boolean>(bot.token, method, {
    chat_id: params.chatId,
    user_id: Number(params.userId),
  });
  return { ok: true, method };
}

/**
 * Real batch creation of Telegram Groups / Supergroups / Channels via MTProto.
 */
export async function batchCreateTelegramChats(params: {
  accountId: string;
  chatType: 'supergroup' | 'channel';
  titles: string[];
  about?: string;
  delaySec?: number;
}) {
  const cleanTitles = params.titles.map((t) => t.trim()).filter(Boolean).slice(0, 10);
  if (cleanTitles.length === 0) throw new Error('أدخل اسماً واحداً على الأقل للإنشاء.');
  const delayMs = Math.max(1000, Math.min(30000, Number(params.delaySec ?? 4) * 1000));
  const created: Array<{ title: string; chatId: string; handle: string; ok: boolean; error?: string }> = [];

  await withAccountClient(params.accountId, async (client, account) => {
    for (const title of cleanTitles) {
      try {
        const res = await client.invoke(
          new Api.channels.CreateChannel({
            title,
            about: params.about?.trim() || '',
            megagroup: params.chatType === 'supergroup',
            broadcast: params.chatType === 'channel',
          })
        );
        const chats = (res as { chats?: Array<{ id?: { toString(): string }; username?: string }> }).chats ?? [];
        const first = chats[0];
        const chatId = first?.id ? first.id.toString() : '';
        const handle = first?.username ? `@${first.username}` : '';
        opsRepo.upsertDestination({
          title,
          handle,
          chatType: params.chatType,
          memberCount: 1,
          ownerAccountId: account.id,
          notes: 'أُنشئت عبر منشئ الدفعات (MTProto)',
        });
        created.push({ title, chatId, handle, ok: true });
      } catch (err) {
        created.push({
          title,
          chatId: '',
          handle: '',
          ok: false,
          error: err instanceof Error ? err.message : 'تعذر الإنشاء',
        });
      }
      if (cleanTitles.length > 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    appendLogEntry(
      'System',
      account.phone,
      `منشئ الدفعات: أُنشئت ${created.filter((c) => c.ok).length}/${cleanTitles.length} ${params.chatType === 'channel' ? 'قناة' : 'مجموعة فائقة'}.`,
      created.some((c) => !c.ok) ? 'warning' : 'success'
    );
  });

  return {
    created,
    succeeded: created.filter((c) => c.ok).length,
    failed: created.filter((c) => !c.ok).length,
  };
}

// ============================================================================
// Growth & Invite Real MTProto Helpers
// ============================================================================

export async function createTelegramInviteLinkLive(params: {
  accountId: string;
  targetGroup: string;
  title?: string;
  requestNeeded?: boolean;
  usageLimit?: number;
  expireDateUnix?: number;
}): Promise<{ link: string; title?: string; requestNeeded: boolean; usageLimit: number; expireDate?: number }> {
  return withAccountClient(params.accountId, async (client, account) => {
    const peer = await client.getInputEntity(params.targetGroup.trim());
    const out = await client.invoke(
      new Api.messages.ExportChatInvite({
        peer,
        title: params.title?.trim() || undefined,
        requestNeeded: params.requestNeeded ? true : undefined,
        usageLimit: !params.requestNeeded && params.usageLimit && params.usageLimit > 0 ? Math.min(99999, Math.round(params.usageLimit)) : undefined,
        expireDate: params.expireDateUnix && params.expireDateUnix > 0 ? Math.round(params.expireDateUnix) : undefined,
      })
    );
    const inv = out as { link?: string; title?: string; requestNeeded?: boolean; usageLimit?: number; expireDate?: number };
    if (!inv?.link) throw new Error('لم يُرجِع تيليغرام رابط دعوة صالحاً.');
    appendLogEntry('System', account.phone, `إنشاء رابط دعوة حي لـ ${params.targetGroup}: ${inv.title || inv.link}`, 'success');
    return {
      link: inv.link,
      title: inv.title,
      requestNeeded: Boolean(inv.requestNeeded),
      usageLimit: Number(inv.usageLimit ?? 0),
      expireDate: inv.expireDate,
    };
  });
}

export async function editOrRevokeTelegramInviteLinkLive(params: {
  accountId: string;
  targetGroup: string;
  linkUrl: string;
  revoked?: boolean;
  title?: string;
  usageLimit?: number;
  expireDateUnix?: number;
  requestNeeded?: boolean;
}): Promise<{ ok: boolean; link?: string }> {
  return withAccountClient(params.accountId, async (client, account) => {
    const peer = await client.getInputEntity(params.targetGroup.trim());
    const out = await client.invoke(
      new Api.messages.EditExportedChatInvite({
        peer,
        link: params.linkUrl.trim(),
        revoked: params.revoked ? true : undefined,
        title: params.title?.trim() || undefined,
        usageLimit: params.usageLimit && params.usageLimit > 0 ? Math.min(99999, Math.round(params.usageLimit)) : undefined,
        expireDate: params.expireDateUnix && params.expireDateUnix > 0 ? Math.round(params.expireDateUnix) : undefined,
        requestNeeded: params.requestNeeded === undefined ? undefined : params.requestNeeded,
      })
    );
    const inv = (out as { invite?: { link?: string } })?.invite;
    appendLogEntry(
      'System',
      account.phone,
      `${params.revoked ? 'إلغاء' : 'تعديل'} رابط دعوة على ${params.targetGroup}`,
      'info'
    );
    return { ok: true, link: inv?.link ?? params.linkUrl };
  });
}

export async function inspectDestinationLive(params: {
  accountId: string;
  targetGroup: string;
}): Promise<{
  title: string;
  chatType: 'basic_group' | 'supergroup' | 'channel';
  memberCount: number;
  canAddMembers: boolean;
  canPost: boolean;
  postsCount: number;
}> {
  return withAccountClient(params.accountId, async (client) => {
    const entity = await client.getEntity(params.targetGroup.trim());
    const className = (entity as { className?: string }).className ?? '';
    const isChannelObj = className === 'Channel';
    if (isChannelObj) {
      const ch = entity as {
        title?: string;
        megagroup?: boolean;
        broadcast?: boolean;
        creator?: boolean;
        adminRights?: { inviteUsers?: boolean; postMessages?: boolean };
        defaultBannedRights?: { inviteUsers?: boolean; sendMessages?: boolean };
      };
      let memberCount = 0;
      let postsCount = 0;
      try {
        const full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
        const fullChat = (full as { fullChat?: { participantsCount?: number } }).fullChat;
        memberCount = Number(fullChat?.participantsCount ?? 0);
      } catch {
        // fallback if restricted
      }
      try {
        const msgs = await client.getMessages(entity, { limit: 1 });
        postsCount = Number((msgs as { total?: number }).total ?? msgs.length ?? 0);
      } catch {
        postsCount = 0;
      }
      const canAddMembers = Boolean(ch.creator || ch.adminRights?.inviteUsers || (!ch.broadcast && !ch.defaultBannedRights?.inviteUsers));
      const canPost = Boolean(ch.creator || ch.adminRights?.postMessages || (!ch.broadcast && !ch.defaultBannedRights?.sendMessages));
      return {
        title: ch.title ?? params.targetGroup,
        chatType: ch.megagroup ? 'supergroup' : 'channel',
        memberCount,
        canAddMembers,
        canPost,
        postsCount,
      };
    }

    const basic = entity as { title?: string; participantsCount?: number };
    return {
      title: basic.title ?? params.targetGroup,
      chatType: 'basic_group',
      memberCount: Number(basic.participantsCount ?? 0),
      canAddMembers: true,
      canPost: true,
      postsCount: 0,
    };
  });
}

export async function cleanJoinServiceMessagesLive(params: {
  accountId: string;
  targetGroup: string;
  scanLimit?: number;
}): Promise<{ scanned: number; deleted: number }> {
  return withAccountClient(params.accountId, async (client, account) => {
    const entity = await client.getEntity(params.targetGroup.trim());
    const limit = Math.max(10, Math.min(200, Number(params.scanLimit ?? 80)));
    const msgs = await client.getMessages(entity, { limit });
    const serviceIds: number[] = [];
    for (const m of msgs) {
      const actionClass = ((m as { action?: { className?: string } }).action?.className ?? '');
      if (
        actionClass === 'MessageActionChatAddUser' ||
        actionClass === 'MessageActionChatJoinedByLink' ||
        actionClass === 'MessageActionChatJoinedByRequest' ||
        actionClass === 'MessageActionChatDeleteUser'
      ) {
        serviceIds.push(m.id);
      }
    }
    let deleted = 0;
    if (serviceIds.length > 0) {
      const isChannel = (entity as { className?: string }).className === 'Channel';
      if (isChannel) {
        await client.invoke(new Api.channels.DeleteMessages({ channel: entity, id: serviceIds }));
      } else {
        await client.invoke(new Api.messages.DeleteMessages({ id: serviceIds, revoke: true }));
      }
      deleted = serviceIds.length;
    }
    appendLogEntry('System', account.phone, `تنظيف رسائل الخدمة في ${params.targetGroup}: حُذف ${deleted}/${msgs.length}`, 'success');
    return { scanned: msgs.length, deleted };
  });
}


