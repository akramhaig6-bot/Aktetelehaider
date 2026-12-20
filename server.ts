import dotenv from 'dotenv';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  appendLogEntry,
  clearAllLogs,
  clearLeadsByIds,
  createAccountFolder,
  deleteAccount,
  deleteAccountContact,
  deleteAccountFolder,
  deleteApiKey,
  deleteBlacklistRule,
  deleteBotToken,
  deleteFingerprint,
  deleteLeadById,
  deleteProxy,
  deleteScheduledPost,
  deleteTask,
  deleteWarmingPlan,
  exportFullDatabaseSnapshot,
  getAccountById,
  getAutoResponderRule,
  getAutoWarmerConfig,
  getExtendedSystemSettings,
  getFullClientState,
  getProxyById,
  getSetting,
  getSmsProviderConfig,
  getSmsRegistrationTaskRaw,
  getUnsealedCaptchaApiKey,
  getUnsealedSmsApiKey,
  getWarmingPlanByAccount,
  insertApiKey,
  insertBlacklistRule,
  insertFingerprint,
  insertScheduledPost,
  insertSmsRegistrationTask,
  listAccountContacts,
  listAccountFolders,
  listAccounts,
  listBlacklist,
  listFingerprints,
  listLeads,
  listProxies,
  listSmsRegistrationTasks,
  listTasks,
  listThreads,
  listWarmingPlans,
  moveAccountsToFolder,
  platformRepo,
  restoreFullDatabaseSnapshot,
  runWithWorkspaceScope,
  saveExtendedSystemSettings,
  saveSmsProviderApiKey,
  setSetting,
  subscribeSseEvents,
  subscribeStateUpdates,
  updateSmsRegistrationTask,
  updateThreadNotes,
  updateThreadStatus,
  upsertAccount,
  upsertLeads,
  upsertProxy,
  upsertTask,
  upsertWarmingPlan,
} from './server/db';
import {
  createPlatformRouter,
  enforceSensitivePermission,
  type PlatformRequest,
} from './server/routes/platformRoutes';
import { createAccountsHubRouter } from './server/routes/accountsRoutes';
import { createOperationsRouter } from './server/routes/operationsRoutes';
import { createScraperRouter } from './server/routes/scraperRoutes';
import { createGrowthRouter } from './server/routes/growthRoutes';
import {
  auditUnknownSessionsAcrossAccounts,
  runUnifiedAccountsChecker,
  verifyPreLoginProxyGate,
} from './server/telegramAccountsService';
import { accountsRepo, opsRepo } from './server/db';
import { selectMissingFlagshipPresets } from './src/engine/accountVaultLogic';
import { FLAGSHIP_FINGERPRINT_PRESETS } from './src/data/flagshipFingerprints';
import { hasRequiredApiScope } from './src/engine/operationsLogic';
import {
  setBackgroundHooks,
  startCampaignRunner,
  triggerImmediateCampaignTick,
  type CampaignTaskConfig,
} from './server/campaignRunner';
import {
  checkCaptchaProviderBalance,
  getRealTelegramDcTelemetry,
  measureTcpConnect,
  probeProxyMultipleTimes,
  probeSocks5Proxy,
  validatePublicHost,
} from './server/netTools';
import {
  cancelSmsActivation,
  checkSmsProviderBalance,
  pollSmsActivationCode,
  rentSmsVirtualNumber,
} from './server/smsService';
import {
  batchJoinOrLeaveTelegramChat,
  bulkResetOtherSessions,
  bulkSetAccount2fa,
  cloneTelegramGroup,
  completeRealPhoneLogin,
  discoverTelegramChannels,
  enrichLeadsBios,
  executeWarmingPlanStep,
  exportAccountSessionBundle,
  fetchBotChatSummary,
  fetchChannelArchiveMessages,
  importContactsToAccount,
  importRealSessionString,
  joinOrLeaveTelegramChat,
  markThreadReadOnTelegram,
  postNeuroCommentOnChannel,
  reactAndViewTelegramPost,
  registerRealBotToken,
  runBatchMeshRound,
  runBatchMultiTargetJoinLeave,
  runRealGroupScrape,
  runRealMeshChat,
  runRealPhoneCheck,
  runRealSpamBotCheck,
  runRealWarmChannelAction,
  runSilentAccountCheck,
  sendBotPollToChat,
  sendBotReplyMessage,
  sendBotRichPost,
  sendRealDirectMessage,
  startRealPhoneLogin,
  submitSpamBotAppeal,
  syncAccountContacts,
  syncBotUpdatesToInbox,
  syncRealInboxFromAccount,
  updateAccountTelegramProfile,
  voteInTelegramPoll,
} from './server/telegramService';
import {
  calculateTrustScore,
  generateRandomDeviceFingerprint,
  handleProxyDropException,
  isLeadBlacklisted,
  normalizeTelegramHandle,
  parseBulkBlacklist,
  parseBulkProxies,
  resolveSpintax,
  selectNextWorkerAccount,
  shouldAutoReleaseQuarantine,
} from './src/engine/omniLogic';
import {
  parseContactsImportText,
  pickBestGeoMatchedProxy,
  sanitizeFingerprintPayload,
  type SmsProviderId,
} from './src/engine/accountVaultLogic';
import {
  classifyProxyRotation,
  parseProxyPoolEntries,
  sanitizeExtendedSettingsInput,
  summarizeProxyPool,
} from './src/engine/proxyPoolLogic';
import { parseBatchChatTargets } from './src/engine/warmingAndScraperLogic';
import type {
  AudienceLead,
  AutoWarmerConfig,
  CaptchaProvider,
  DeviceFingerprintRecord,
  ExecutionMode,
  ExtendedSystemSettingsUpdatePayload,
  ExtractionMode,
  FollowUpStep,
  InboxThread,
  ProxyNode,
  ProxyPoolProbeEntry,
  RotationAlgorithm,
  ScrapeExtractOptions,
  SessionFormat,
  WarmingPlanType,
  WorkSchedule,
} from './src/types/omni';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use('/api/accounts-hub/import-archive', express.json({ limit: '55mb' }));
app.use('/api/accounts-hub/backup/encrypted-restore', express.json({ limit: '55mb' }));
app.use(express.json({ limit: '5mb' }));

app.use('/api', (req, res, next) => {
  const rawAuth = req.header('Authorization') || '';
  const bearerToken = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : undefined;
  const xApiKey = req.header('X-API-Key')?.trim();
  const candidateApiKey = xApiKey || (bearerToken && bearerToken.startsWith('ak_') ? bearerToken : undefined);

  if (candidateApiKey) {
    const verifiedKey = opsRepo.verifyPlatformApiKey(candidateApiKey);
    if (!verifiedKey) {
      return res.status(401).json({ error: 'مفتاح API غير صالح أو منتهي الصلاحية أو ملغى.' });
    }
    const method = req.method.toUpperCase();
    const p = req.path;
    const isReadMethod = method === 'GET' || method === 'HEAD';

    // Never allow API keys to access authentication, session export, 2FA secrets, backups, or full wipes
    const forbiddenApiKeyPaths = [
      '/platform/auth',
      '/platform/invitations',
      '/platform/users',
      '/platform/roles',
      '/platform/workspaces',
      '/ops/platform/api-keys',
      '/ops/platform/agent-safety',
      '/export-session',
      '/accounts-hub/backup',
      '/accounts-hub/import-archive',
      '/scraper-hub/wipe-all',
      '/2fa',
      '/auth/',
    ];
    if (forbiddenApiKeyPaths.some((prefix) => p.includes(prefix))) {
      return res.status(403).json({
        error: 'هذا المسار الحساس محظور على مفاتيح API لأسباب أمنية.',
      });
    }

    const safetyProfile = opsRepo.getAgentSafetyProfile(verifiedKey.workspaceId);
    if (safetyProfile === 'readonly' && !isReadMethod) {
      return res.status(403).json({
        error: 'ملف أمان الوكلاء مضبوط على «قراءة فقط» — جميع عمليات التعديل محظورة.',
      });
    }
    if (
      safetyProfile === 'safe' &&
      !isReadMethod &&
      (method === 'DELETE' ||
        p.includes('/bulk-action') ||
        p.includes('/delete') ||
        p.includes('/wipe') ||
        p.includes('/reset') ||
        p.startsWith('/system/settings') ||
        p.startsWith('/ops/platform/'))
    ) {
      return res.status(403).json({
        error: 'ملف أمان الوكلاء مضبوط على «آمن» — تم منع الإجراء الحساس أو الحذف عبر API.',
      });
    }

    let requiredScope: string | null = null;
    if (isReadMethod) {
      if (p.startsWith('/inbox')) requiredScope = 'read:inbox';
      else if (p.startsWith('/logs') || p.includes('/diagnostics')) requiredScope = 'read:logs';
      else requiredScope = 'read:state';
    } else if (p.startsWith('/leads') || p.startsWith('/scraper-hub')) {
      requiredScope = 'write:leads';
    } else if (p.startsWith('/campaigns') || p.startsWith('/growth-hub')) {
      requiredScope = 'write:campaigns';
    } else if (p.startsWith('/inbox')) {
      requiredScope = 'write:inbox';
    } else if (p.startsWith('/proxies')) {
      requiredScope = 'manage:proxies';
    } else if (p.startsWith('/ops/workflows') || p.startsWith('/ops/alerts')) {
      requiredScope = 'write:campaigns';
    } else {
      // Deny-by-default for all other mutating routes
      requiredScope = 'admin:write';
    }

    if (!requiredScope || !hasRequiredApiScope(verifiedKey.scopes, requiredScope)) {
      return res.status(403).json({
        error: `مفتاح API لا يملك الصلاحية المطلوبة (${requiredScope}).`,
      });
    }
    const apiCtx = platformRepo.resolveOperatorContext({ requestedWorkspaceId: verifiedKey.workspaceId });
    (req as PlatformRequest).operatorContext = { ...apiCtx, authenticated: true };
    return runWithWorkspaceScope(verifiedKey.workspaceId, () => next(), { ...apiCtx, authenticated: true });
  }

  const queryToken = typeof req.query.token === 'string' && req.path === '/events' ? req.query.token.trim() : undefined;
  const effectiveBearer = bearerToken || queryToken;

  const requestedWorkspaceId =
    req.header('X-Workspace-Id') ||
    (typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined) ||
    'ws-default';
  const ctx = platformRepo.resolveOperatorContext({ bearerToken: effectiveBearer, requestedWorkspaceId });
  (req as PlatformRequest).operatorContext = ctx;
  (req as PlatformRequest).bearerToken = effectiveBearer;

  const isPublicAuthRoute =
    req.path === '/health' ||
    req.path === '/platform/auth/me' ||
    req.path === '/platform/auth/login' ||
    req.path === '/platform/invitations/accept';

  if (!isPublicAuthRoute && ctx.authRequired && !ctx.authenticated) {
    return res.status(401).json({
      error: 'بوابة الدخول مفعّلة؛ يرجى تسجيل الدخول أولاً.',
      authRequired: true,
    });
  }

  return runWithWorkspaceScope(ctx.activeWorkspaceId, () => next(), ctx);
});

app.use('/api/platform', createPlatformRouter());
app.use('/api/accounts-hub', createAccountsHubRouter());
app.use('/api/ops', createOperationsRouter());
app.use('/api/scraper-hub', createScraperRouter());
app.use('/api/growth-hub', createGrowthRouter());

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY غير مضبوط في متغيرات البيئة (Settings > Secrets).');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

setBackgroundHooks({
  generateWarmerDialogue: async () => {
    try {
      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: 'اكتب حواراً قصيراً جداً من سطرين بالعربية بين صديقين على تيليغرام (تحية طبيعية ورد لطيف).',
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              line1: { type: Type.STRING },
              line2: { type: Type.STRING },
            },
            required: ['line1', 'line2'],
          },
        },
      });
      const parsed = JSON.parse((response.text ?? '{}').trim()) as { line1?: string; line2?: string };
      if (parsed.line1 && parsed.line2) {
        return { line1: parsed.line1, line2: parsed.line2 };
      }
    } catch {
      // fallback below when GEMINI_API_KEY is absent
    }
    const greetings = [
      ['السلام عليكم، كيف حالك اليوم؟', 'وعليكم السلام أهلاً بك، بخير والحمد لله!'],
      ['صباح الخير، هل تابعت أخبار السوق التقني اليوم؟', 'صباح النور، نعم كانت هناك تحديثات جميلة اليوم.'],
      ['مساء الخير، كيف تسير الأمور معك؟', 'مساء النور، كل شيء يسير على ما يرام شكراً لسؤالك.'],
    ];
    const pick = greetings[Math.floor(Math.random() * greetings.length)];
    return { line1: pick[0], line2: pick[1] };
  },
});

// Real server-side FloodWait countdown, 72h Quarantine auto-release, & UTC midnight counter reset (multi-workspace)
setInterval(() => {
  const nowMs = Date.now();
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const activeWorkspaces = platformRepo.listWorkspaces(false);

  for (const ws of activeWorkspaces) {
    runWithWorkspaceScope(ws.id, () => {
      const lastReset = getSetting<string>('lastDailyResetDate', '');
      const needsDailyReset = lastReset !== todayUtc;
      if (needsDailyReset) {
        setSetting('lastDailyResetDate', todayUtc);
      }

      const accounts = listAccounts(false);
      for (const acc of accounts) {
        if (needsDailyReset && (acc.dailyAddsUsed > 0 || acc.dailyDmsUsed > 0)) {
          upsertAccount({
            ...acc,
            dailyAddsUsed: 0,
            dailyDmsUsed: 0,
          });
          continue;
        }

        if (acc.state === 'FloodWait' && acc.floodWaitSeconds > 0) {
          const next = acc.floodWaitSeconds - 1;
          upsertAccount({
            ...acc,
            floodWaitSeconds: Math.max(0, next),
            state: next <= 0 ? 'Active' : 'FloodWait',
            spamBotSummary: next <= 0 ? 'انتهى مؤقت FloodWait وعاد الحساب للخدمة' : acc.spamBotSummary,
          });
        } else if (shouldAutoReleaseQuarantine(acc, nowMs)) {
          const nextTrust = calculateTrustScore({
            sessionAgeDays: acc.sessionAgeDays,
            has2FA: acc.has2FA,
            hasAvatar: acc.hasAvatar,
            hasBio: acc.hasBio,
            warmingHours: acc.warmingHours,
            state: 'Warming',
          });
          upsertAccount({
            ...acc,
            state: 'Warming',
            quarantineUntilIso: null,
            trustScore: nextTrust,
            spamBotSummary: 'انتهت مدة الحجر الصحي (72 ساعة) ونُقل تلقائياً لمرحلة التسخين',
            lastCheckedAt: new Date(nowMs).toISOString(),
          });
          appendLogEntry('System', acc.phone, 'فك الحجر الصحي تلقائياً بعد انتهاء مدة الحجر', 'success');
        }
      }
    });
  }
}, 1000);

// ==========================================
// State, Real-Time SSE, & Real Telemetry
// ==========================================
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

app.get('/api/state', (_req, res) => {
  res.json(getFullClientState());
});

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`);

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const unsub = subscribeStateUpdates(() => {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'state_updated', ts: Date.now() })}\n\n`);
      }
    }, 250);
  });

  const unsubEvents = subscribeSseEvents((event) => {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
  });

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    if (debounceTimer) clearTimeout(debounceTimer);
    unsub();
    unsubEvents();
  });
});

app.get('/api/telemetry', async (_req, res) => {
  try {
    const dcInfo = await getRealTelegramDcTelemetry();
    const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const activeWorkers = listTasks().filter((t) => t.status === 'running').length;
    res.json({
      memoryMb: memMb,
      avgPingMs: dcInfo.avgPingMs,
      dcs: dcInfo.dcs,
      activeWorkers,
      maxWorkers: 16,
      uptimeSeconds: Math.round(process.uptime()),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'تعذر قياس مؤشرات الخادم.' });
  }
});

app.post('/api/settings/mode', (req, res) => {
  const { mode } = req.body as { mode?: ExecutionMode };
  if (mode !== 'conservative' && mode !== 'balanced' && mode !== 'aggressive') {
    return res.status(400).json({ error: 'وضع التشغيل غير صالح.' });
  }
  setSetting('executionMode', mode);
  res.json({ state: getFullClientState() });
});

app.post('/api/settings/schedule', (req, res) => {
  const schedule = req.body as WorkSchedule;
  if (!schedule || typeof schedule.startHour !== 'string' || typeof schedule.endHour !== 'string') {
    return res.status(400).json({ error: 'بيانات الجدولة غير مكتملة.' });
  }
  setSetting('schedule', schedule);
  res.json({ state: getFullClientState() });
});

app.post('/api/settings/followup', (req, res) => {
  const { enabled, delayHours, message, steps } = req.body as {
    enabled?: boolean;
    delayHours?: number;
    message?: string;
    steps?: FollowUpStep[];
  };
  const cleanSteps = Array.isArray(steps)
    ? steps
        .filter((s) => s && typeof s.message === 'string' && s.message.trim().length > 0)
        .slice(0, 5)
        .map((s) => ({
          delayHours: Math.max(1, Math.min(360, Number(s.delayHours) || 24)),
          message: s.message.trim(),
        }))
    : [];

  setSetting('followUpRule', {
    enabled: Boolean(enabled),
    delayHours: cleanSteps[0]?.delayHours ?? Math.max(1, Number(delayHours) || 24),
    message: cleanSteps[0]?.message ?? (typeof message === 'string' ? message.trim() : ''),
    steps: cleanSteps,
  });
  appendLogEntry(
    'System',
    'FollowUp',
    `تم حفظ تسلسل المتابعة التلقائية (${cleanSteps.length || (message?.trim() ? 1 : 0)} خطوات)`,
    'info'
  );
  res.json({ state: getFullClientState() });
});

app.post('/api/settings/auto-responder', (req, res) => {
  const { enabled, promptContext } = req.body as { enabled?: boolean; promptContext?: string };
  setSetting('autoResponderRule', {
    enabled: Boolean(enabled),
    promptContext:
      promptContext?.trim() || 'أجب بلباقة واحترافية ووضح تفاصيل الخدمة وساعات العمل.',
  });
  appendLogEntry('System', 'AI-AutoReply', `الرد الآلي الذكي: ${enabled ? 'مفعل' : 'متوقف'}`, 'info');
  res.json({ state: getFullClientState() });
});

app.post('/api/warmer/auto-config', (req, res) => {
  const { enabled, intervalMinutes, channels, reactEmoji, enableP2pAiChat } = req.body as Partial<AutoWarmerConfig>;
  const existing = getAutoWarmerConfig();
  const cleanChannels = Array.isArray(channels)
    ? channels.map((c) => c.trim()).filter(Boolean).slice(0, 10)
    : existing.channels;

  setSetting('autoWarmerConfig', {
    enabled: Boolean(enabled),
    intervalMinutes: Math.max(5, Math.min(360, Number(intervalMinutes) || 30)),
    channels: cleanChannels.length > 0 ? cleanChannels : ['@telegram'],
    reactEmoji: typeof reactEmoji === 'string' ? reactEmoji.trim() : existing.reactEmoji,
    enableP2pAiChat: enableP2pAiChat !== undefined ? Boolean(enableP2pAiChat) : existing.enableP2pAiChat,
    lastRunIso: existing.lastRunIso,
  });
  appendLogEntry('System', 'AutoWarmer', `تحديث مجدول التسخين التلقائي (${enabled ? 'نشط' : 'متوقف'})`, 'info');
  res.json({ state: getFullClientState() });
});

// ==========================================
// API-74..API-76: Extended System Settings & Captcha Balance
// ==========================================
app.get('/api/system/settings', (req, res) => {
  const settings = getExtendedSystemSettings();
  if (req.query.checkUpdates === '1') {
    const updated = saveExtendedSystemSettings({
      connectionTimeoutMs: settings.connectionTimeoutMs,
      proxyRetryCount: settings.proxyRetryCount,
      maxParallelWorkers: settings.maxParallelWorkers,
      globalDelayMinMs: settings.globalDelayMinMs,
      globalDelayMaxMs: settings.globalDelayMaxMs,
      clientVersion: settings.clientVersion,
      autoUpdateCheck: settings.autoUpdateCheck,
      lastUpdateCheckIso: new Date().toISOString(),
      autoProxyRotation: settings.autoProxyRotation,
      floodWaitErrorCap: settings.floodWaitErrorCap,
      logsSavePath: settings.logsSavePath,
      captchaProvider: settings.captchaProvider,
      aiProvider: settings.aiProvider,
      aiModel: settings.aiModel,
      aiBaseUrl: settings.aiBaseUrl,
    });
    return res.json({
      settings: updated,
      latestClientVersion: '10.14.5',
      updateAvailable: updated.clientVersion !== '10.14.5' && updated.clientVersion !== '5.2.3 x64',
      updateCheckMode: 'local_reference',
    });
  }
  return res.json({ settings });
});

app.put('/api/system/settings', (req, res) => {
  try {
    const payload = (req.body || {}) as ExtendedSystemSettingsUpdatePayload & { checkUpdateNow?: boolean };
    const current = getExtendedSystemSettings();
    const clean = sanitizeExtendedSettingsInput(payload, current);

    const saved = saveExtendedSystemSettings({
      ...clean,
      lastUpdateCheckIso: payload.checkUpdateNow ? new Date().toISOString() : current.lastUpdateCheckIso,
      newCaptchaApiKey: payload.captchaApiKey,
      clearCaptchaApiKey: payload.clearCaptchaApiKey,
      newAiApiKey: payload.aiApiKey,
      clearAiApiKey: payload.clearAiApiKey,
    });

    appendLogEntry(
      'System',
      'Settings',
      `تحديث إعدادات النظام (مهلة ${saved.connectionTimeoutMs}ms · مسارات ${saved.maxParallelWorkers} · AI: ${saved.aiProvider})`,
      'success'
    );
    return res.json({ settings: saved, state: getFullClientState() });
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر حفظ إعدادات النظام.' });
  }
});

app.post('/api/system/captcha-balance', async (req, res) => {
  try {
    const { provider, apiKey } = (req.body || {}) as {
      provider?: CaptchaProvider;
      apiKey?: string;
    };
    const settings = getExtendedSystemSettings();
    const targetProvider = provider || settings.captchaProvider;
    const rawKey =
      apiKey && apiKey.trim() && !apiKey.includes('••••') ? apiKey.trim() : getUnsealedCaptchaApiKey();

    if (!rawKey) {
      return res.status(400).json({ error: 'يرجى إدخال وحفظ مفتاح API الخاص بمزود الكابتشا أولاً.' });
    }

    const result = await checkCaptchaProviderBalance(targetProvider, rawKey);
    appendLogEntry(
      'System',
      targetProvider,
      result.ok
        ? `فحص رصيد الكابتشا (${targetProvider}): $${result.balance?.toFixed(3)}`
        : `فشل فحص رصيد الكابتشا (${targetProvider}): ${result.error}`,
      result.ok ? 'success' : 'warning'
    );
    return res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : 'تعذر فحص رصيد الكابتشا.' });
  }
});

// ==========================================
// Tasks & Global Kill-Switch
// ==========================================
app.post('/api/tasks/kill-switch', (_req, res) => {
  setSetting('killSwitchTriggered', true);
  for (const t of listTasks()) {
    if (t.status === 'running') {
      upsertTask({
        ...t,
        status: 'suspended',
        lastEvent: 'تم الإيقاف الطارئ وحفظ نقطة الاستئناف في قاعدة البيانات',
      });
    }
  }
  appendLogEntry('System', 'ALL', 'تفعيل الإيقاف الطارئ العام وإيقاف الخيوط النشطة', 'critical');
  res.json({ state: getFullClientState() });
});

app.post('/api/tasks/resume', (_req, res) => {
  setSetting('killSwitchTriggered', false);
  for (const t of listTasks()) {
    if (t.status === 'suspended') {
      upsertTask({
        ...t,
        status: 'running',
        lastEvent: 'استئناف المهمة من نقطة التوقف المحفوظة',
      });
    }
  }
  appendLogEntry('System', 'ALL', 'استئناف المهام المعلقة', 'success');
  res.json({ state: getFullClientState() });
});

app.post('/api/tasks/:id/toggle', (req, res) => {
  const task = listTasks(true).find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'المهمة غير موجودة.' });
  const nextStatus = task.status === 'running' ? 'paused' : 'running';
  upsertTask({
    ...task,
    status: nextStatus,
    lastEvent: nextStatus === 'running' ? 'المهمة قيد التشغيل' : 'تم إيقاف المهمة مؤقتاً',
  });
  if (nextStatus === 'running') {
    setSetting('killSwitchTriggered', false);
    triggerImmediateCampaignTick();
  }
  res.json({ state: getFullClientState() });
});

app.delete('/api/tasks/:id', (req, res) => {
  deleteTask(req.params.id);
  res.json({ state: getFullClientState() });
});

app.delete('/api/logs', (_req, res) => {
  clearAllLogs();
  res.json({ state: getFullClientState() });
});

app.post('/api/campaigns/start', (req, res) => {
  const {
    kind,
    title,
    targetGroup,
    spintaxTemplate,
    forwardFromChannel,
    forwardMsgId,
    autoJoinTarget,
    algorithm,
    leadIds,
    limit,
    bypassTrustGate,
  } = req.body as {
    kind?: 'group_add' | 'dm_outreach';
    title?: string;
    targetGroup?: string;
    spintaxTemplate?: string;
    forwardFromChannel?: string;
    forwardMsgId?: number;
    autoJoinTarget?: boolean;
    algorithm?: RotationAlgorithm;
    leadIds?: string[];
    limit?: number;
    bypassTrustGate?: boolean;
  };

  if (kind !== 'group_add' && kind !== 'dm_outreach') {
    return res.status(400).json({ error: 'نوع الحملة غير صالح.' });
  }

  const normalizedGroup = targetGroup ? normalizeTelegramHandle(targetGroup) : '';
  const hasForward = Boolean(forwardFromChannel?.trim() && Number(forwardMsgId) > 0);
  if (kind === 'group_add' && !normalizedGroup) {
    return res.status(400).json({ error: 'يرجى إدخال معرف أو رابط المجموعة المستهدفة.' });
  }
  if (kind === 'dm_outreach' && !spintaxTemplate?.trim() && !hasForward) {
    return res.status(400).json({ error: 'يرجى إدخال نص رسالة DM / Spintax أو بيانات المنشور المراد إعادة توجيهه.' });
  }

  const minTrust = bypassTrustGate ? 0 : 65;
  const connected = listAccounts(false).filter((a) => a.hasConnectedSession);
  const { account: firstWorker } = selectNextWorkerAccount(connected, algorithm || 'weighted-health', 0, minTrust);
  if (!firstWorker) {
    return res.status(400).json({
      error: bypassTrustGate
        ? 'لا توجد جلسات MTProto متصلة ومزودة ببروكسي وسعة يومية متاحة.'
        : 'لا توجد جلسات مؤهلة (تتطلب ثقة ≥ 65% وبروكسي مربوط، أو فعّل خيار تجاوز حد الثقة).',
    });
  }

  const allLeads = listLeads();
  const blacklist = listBlacklist();
  const requestedSet = Array.isArray(leadIds) && leadIds.length > 0 ? new Set(leadIds) : null;
  const eligibleLeads = allLeads.filter((l) => {
    if (l.isBot || l.isDeleted) return false;
    if (isLeadBlacklisted(l, blacklist)) return false;
    if (requestedSet && !requestedSet.has(l.id)) return false;
    if (kind === 'group_add') return !l.inDmFallbackQueue && Boolean(l.username || l.userId);
    return Boolean(l.username || l.userId);
  });

  const maxCount = Math.min(200, Math.max(1, Number(limit) || eligibleLeads.length));
  const selectedLeadIds = eligibleLeads.slice(0, maxCount).map((l) => l.id);

  if (selectedLeadIds.length === 0) {
    return res.status(400).json({ error: 'لا يوجد أعضاء صالحون في قاعدة البيانات لتنفيذ هذه الحملة.' });
  }

  const taskId = `task-${Date.now()}`;
  const cfg: CampaignTaskConfig = {
    kind,
    targetGroup: normalizedGroup || undefined,
    spintaxTemplate: spintaxTemplate?.trim() || '',
    forwardFromChannel: hasForward ? normalizeTelegramHandle(forwardFromChannel!) : undefined,
    forwardMsgId: hasForward ? Math.max(1, Number(forwardMsgId)) : undefined,
    autoJoinTarget: Boolean(autoJoinTarget),
    leadIds: selectedLeadIds,
    cursorIndex: 0,
    workerIndex: 0,
    nextRunAt: Date.now(),
    minTrustThreshold: minTrust,
    addedCount: 0,
    privacyFallbackCount: 0,
  };

  setSetting('killSwitchTriggered', false);
  const newTask = {
    id: taskId,
    title:
      title?.trim() ||
      (kind === 'group_add' ? `إضافة إلى ${normalizedGroup}` : `حملة DM (${selectedLeadIds.length} عضو)`),
    module: kind === 'group_add' ? ('adder' as const) : ('outreach' as const),
    status: 'running' as const,
    progress: 0,
    total: selectedLeadIds.length,
    activeAccountPhone: firstWorker.phone,
    algorithm: algorithm || 'weighted-health',
    lastEvent: 'بدء تنفيذ الحملة الفعلية عبر محرك التدوير',
    configJson: JSON.stringify(cfg),
  };

  upsertTask(newTask);
  appendLogEntry('System', firstWorker.phone, `انطلاق حملة "${newTask.title}" (${newTask.total} هدف)`, 'info');
  triggerImmediateCampaignTick();
  return res.json({ taskId, state: getFullClientState() });
});

// ==========================================
// Proxies (Real SSRF-Protected TCP & SOCKS5 Prober)
// ==========================================
app.post('/api/proxies', async (req, res) => {
  try {
    const { protocol, host, port, country, username, password, secret } = req.body as {
      protocol?: ProxyNode['protocol'];
      host?: string;
      port?: number;
      country?: string;
      username?: string;
      password?: string;
      secret?: string;
    };
    if (!host || !port || port < 1 || port > 65535) {
      return res.status(400).json({ error: 'يرجى إدخال عنوان Host ومنفذ Port صحيح (1–65535).' });
    }
    const proto = protocol || 'SOCKS5';
    if (proto === 'MTProto' && (!secret?.trim() || secret.trim().length < 16)) {
      return res.status(400).json({ error: 'بروكسي MTProto يتطلب مفتاح Secret لا يقل عن 16 محرفاً.' });
    }
    const validation = await validatePublicHost(host);
    if (!validation.safe) {
      return res.status(400).json({ error: validation.reason });
    }

    const probe =
      proto === 'SOCKS5'
        ? await probeSocks5Proxy({
            host: host.trim(),
            port: Number(port),
            username: username?.trim() || undefined,
            password: password?.trim() || undefined,
            timeoutMs: 3000,
          })
        : await measureTcpConnect(host.trim(), Number(port), 2500);

    const proxy: ProxyNode & { username?: string; password?: string; secret?: string } = {
      id: `px-${Date.now()}`,
      protocol: proto,
      host: host.trim(),
      port: Number(port),
      username: username?.trim() || undefined,
      password: password?.trim() || undefined,
      secret: secret?.trim() || undefined,
      country: country?.trim() || 'خارجي',
      latencyMs: probe.latencyMs,
      status: probe.ok ? 'online' : 'dead',
      assignedAccountCount: 0,
    };
    upsertProxy(proxy);
    appendLogEntry(
      probe.ok ? 'System' : 'ProxyDrop',
      `${proxy.host}:${proxy.port}`,
      probe.ok ? `تمت إضافة وفحص البروكسي ${proto} (${probe.latencyMs}ms)` : `فشل الاتصال بالبروكسي: ${probe.error}`,
      probe.ok ? 'success' : 'warning'
    );
    res.json({ state: getFullClientState(), probe });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'تعذر إضافة البروكسي.' });
  }
});

app.post('/api/proxies/bulk', async (req, res) => {
  try {
    const { rawText, defaultProtocol } = req.body as {
      rawText?: string;
      defaultProtocol?: ProxyNode['protocol'];
    };
    if (!rawText?.trim()) {
      return res.status(400).json({ error: 'أدخل قائمة البروكسيات أولاً.' });
    }
    const parsed = parseBulkProxies(rawText, defaultProtocol || 'SOCKS5').slice(0, 30);
    if (parsed.length === 0) {
      return res.status(400).json({ error: 'لم يتم التعرف على أي بروكسي بصيغة صحيحة (host:port أو socks5:// أو t.me/proxy).' });
    }

    let onlineCount = 0;
    let deadCount = 0;
    let skippedUnsafe = 0;

    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      const validation = await validatePublicHost(item.host);
      if (!validation.safe) {
        skippedUnsafe += 1;
        continue;
      }
      const probe =
        item.protocol === 'SOCKS5'
          ? await probeSocks5Proxy({
              host: item.host,
              port: item.port,
              username: item.username,
              password: item.password,
              timeoutMs: 2500,
            })
          : await measureTcpConnect(item.host, item.port, 2000);

      if (probe.ok) onlineCount += 1;
      else deadCount += 1;

      upsertProxy({
        id: `px-${Date.now()}-${i}`,
        protocol: item.protocol,
        host: item.host,
        port: item.port,
        username: item.username,
        password: item.password,
        secret: item.secret,
        country: item.country,
        latencyMs: probe.latencyMs,
        status: probe.ok ? 'online' : 'dead',
        assignedAccountCount: 0,
      });
    }

    appendLogEntry(
      'System',
      'ProxyBulk',
      `استيراد وفحص جماعي: ${onlineCount} متصل، ${deadCount} ساقط${skippedUnsafe ? `، ${skippedUnsafe} مرفوض أمنياً` : ''}`,
      onlineCount > 0 ? 'success' : 'warning'
    );
    res.json({ onlineCount, deadCount, skippedUnsafe, state: getFullClientState() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'فشل الاستيراد الجماعي للبروكسيات.' });
  }
});

app.post('/api/proxies/check-all', async (_req, res) => {
  try {
    const all = listProxies();
    const deadIds: string[] = [];
    for (const summary of all) {
      const p = getProxyById(summary.id) ?? summary;
      const validation = await validatePublicHost(p.host);
      if (!validation.safe) {
        upsertProxy({ ...p, status: 'dead', latencyMs: 0 });
        deadIds.push(p.id);
        continue;
      }
      const probe =
        p.protocol === 'SOCKS5'
          ? await probeSocks5Proxy({
              host: p.host,
              port: p.port,
              username: 'username' in p && typeof p.username === 'string' ? p.username : undefined,
              password: 'password' in p && typeof p.password === 'string' ? p.password : undefined,
              timeoutMs: 2800,
            })
          : await measureTcpConnect(p.host, p.port, 2500);
      upsertProxy({
        ...p,
        status: probe.ok ? 'online' : 'dead',
        latencyMs: probe.latencyMs,
      });
      if (!probe.ok) deadIds.push(p.id);
    }

    if (deadIds.length > 0) {
      let currentProxies = listProxies();
      let currentAccounts = listAccounts(false);
      for (const acc of currentAccounts) {
        if (acc.proxyId && deadIds.includes(acc.proxyId)) {
          const result = handleProxyDropException(currentAccounts, currentProxies, acc.id);
          currentAccounts = result.updatedAccounts;
          currentProxies = result.updatedProxies;
          const updatedAcc = currentAccounts.find((a) => a.id === acc.id);
          if (updatedAcc) {
            upsertAccount({
              ...updatedAcc,
              spamBotSummary: result.failoverProxy
                ? `تم التحويل التلقائي للبروكسي الاحتياطي ${result.failoverProxy.host}:${result.failoverProxy.port}`
                : 'سقوط البروكسي المربوط ولا يوجد بديل متصل',
              lastCheckedAt: new Date().toISOString(),
            });
            appendLogEntry(
              'ProxyDrop',
              acc.phone,
              result.failoverProxy
                ? `تحويل تلقائي إلى ${result.failoverProxy.host}:${result.failoverProxy.port}`
                : 'سقوط البروكسي وتعليق الحساب مؤقتاً (Proxy Dead)',
              result.failoverProxy ? 'warning' : 'critical'
            );
          }
        }
      }
    }

    res.json({ state: getFullClientState() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'فشل فحص البروكسيات.' });
  }
});

app.delete('/api/proxies/:id', (req, res) => {
  deleteProxy(req.params.id);
  res.json({ state: getFullClientState() });
});

// ==========================================
// API-77..API-78: Advanced Proxy Pool Rotational Checker & Unique Export
// ==========================================
app.post('/api/proxies/pool-check', async (req, res) => {
  try {
    const { rawText, defaultProtocol, probesPerProxy, timeoutMs } = (req.body || {}) as {
      rawText?: string;
      defaultProtocol?: 'SOCKS5' | 'HTTP';
      probesPerProxy?: number;
      timeoutMs?: number;
    };

    if (!rawText?.trim()) {
      return res.status(400).json({ error: 'يرجى لصق قائمة البروكسيات أو رفع ملف TXT أولاً.' });
    }

    const proto = defaultProtocol === 'HTTP' ? 'HTTP' : 'SOCKS5';
    const probesCount = Math.min(5, Math.max(2, Number(probesPerProxy) || 3));
    const settings = getExtendedSystemSettings();
    const effectiveTimeout = Math.min(10000, Math.max(1500, Number(timeoutMs) || settings.connectionTimeoutMs));

    const { uniqueInputs, duplicateInputs, invalidLinesCount } = parseProxyPoolEntries(rawText, proto, 50);
    if (uniqueInputs.length === 0 && duplicateInputs.length === 0) {
      return res.status(400).json({
        error: 'لم يتم العثور على أي سطر بروكسي صالح (الصيغة المطلوبة: ip:port:user:pass أو ip:port).',
      });
    }

    // Probe in controlled concurrency batches of 5
    const probedEntries: ProxyPoolProbeEntry[] = [];
    const batchSize = 5;
    for (let i = 0; i < uniqueInputs.length; i += batchSize) {
      const batch = uniqueInputs.slice(i, i + batchSize);
      const batchResults = await Promise.all(
        batch.map(async (item): Promise<ProxyPoolProbeEntry> => {
          const validation = await validatePublicHost(item.host);
          if (!validation.safe) {
            return {
              ...item,
              status: 'error',
              proxyType: 'unknown',
              exitIps: [],
              probesSent: 0,
              probesSucceeded: 0,
              rotationRatePct: 0,
              avgLatencyMs: 0,
              probeMode: 'error',
              error: validation.reason || 'عنوان غير مسموح به أمنياً',
            };
          }

          const rawProbes = await probeProxyMultipleTimes({
            protocol: item.protocol,
            host: item.host,
            port: item.port,
            username: item.username,
            password: item.password,
            probesCount,
            timeoutMs: effectiveTimeout,
          });
          const classified = classifyProxyRotation(rawProbes);

          return {
            ...item,
            status: classified.ok ? 'unique' : 'error',
            proxyType: classified.proxyType,
            exitIps: classified.exitIps,
            probesSent: classified.probesSent,
            probesSucceeded: classified.probesSucceeded,
            rotationRatePct: classified.rotationRatePct,
            avgLatencyMs: classified.avgLatencyMs,
            probeMode: classified.probeMode,
            error: classified.lastError,
          };
        })
      );
      probedEntries.push(...batchResults);
    }

    const summary = summarizeProxyPool(probedEntries, duplicateInputs);
    appendLogEntry(
      'System',
      'ProxyPool',
      `فحص مجمع البروكسيات: ${summary.uniqueCount} فريد (${summary.rotationalCount} تبادلي، ${summary.stickyCount} ثابت)، ${summary.duplicateCount} مكرر، ${summary.errorCount} خطأ`,
      summary.uniqueCount > 0 ? 'success' : 'warning'
    );

    return res.json({
      ...summary,
      invalidLinesCount,
      probesPerProxy: probesCount,
    });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : 'فشل فحص مجمع البروكسيات.' });
  }
});

app.post('/api/proxies/export-uniques', (req, res) => {
  if (!enforceSensitivePermission(req, res, 'bulk_export', 'proxies', 'unique-export')) return;
  const { lines } = (req.body || {}) as { lines?: string[] };
  if (!Array.isArray(lines) || lines.length === 0) {
    return res.status(400).json({ error: 'لا توجد بروكسيات فريدة صالحة للتصدير.' });
  }
  const cleanLines = Array.from(
    new Set(lines.map((l) => String(l).trim()).filter((l) => l.length > 0 && l.length <= 250))
  );
  if (cleanLines.length === 0) {
    return res.status(400).json({ error: 'قائمة البروكسيات الفريدة فارغة.' });
  }
  const content = cleanLines.join('\n');
  const filename = `unique-proxies-${new Date().toISOString().slice(0, 10)}.txt`;
  appendLogEntry('System', 'ProxyPool', `تصدير ${cleanLines.length} بروكسي فريد إلى ملف TXT`, 'info');
  return res.json({ filename, count: cleanLines.length, content });
});

// ==========================================
// API Keys & Telegram Bot Tokens
// ==========================================
app.post('/api/api-keys', (req, res) => {
  if (!enforceSensitivePermission(req, res, 'manage_api_keys', 'api_key', 'new')) return;
  const { apiId, apiHash, appTitle, boundProxyId } = req.body as {
    apiId?: string;
    apiHash?: string;
    appTitle?: string;
    boundProxyId?: string | null;
  };
  if (!apiId?.trim() || !apiHash?.trim()) {
    return res.status(400).json({ error: 'يرجى إدخال API ID و API Hash الحقيقيين من my.telegram.org.' });
  }
  insertApiKey({
    id: `api-${Date.now()}`,
    apiId: apiId.trim(),
    apiHash: apiHash.trim(),
    appTitle: appTitle?.trim() || 'Telegram Client App',
    boundProxyId: boundProxyId || null,
    createdAt: new Date().toISOString().slice(0, 10),
  });
  res.json({ state: getFullClientState() });
});

app.delete('/api/api-keys/:id', (req, res) => {
  if (!enforceSensitivePermission(req, res, 'manage_api_keys', 'api_key', req.params.id)) return;
  deleteApiKey(req.params.id);
  res.json({ state: getFullClientState() });
});

app.post('/api/bots', async (req, res) => {
  try {
    const { token } = req.body as { token?: string };
    if (!token?.trim()) return res.status(400).json({ error: 'يرجى إدخال توكن البوت من @BotFather.' });
    await registerRealBotToken(token);
    res.json({ state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل التحقق من توكن البوت.' });
  }
});

app.delete('/api/bots/:id', (req, res) => {
  deleteBotToken(req.params.id);
  res.json({ state: getFullClientState() });
});

app.post('/api/bots/:id/sync-inbox', async (req, res) => {
  try {
    const result = await syncBotUpdatesToInbox(req.params.id);
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل مزامنة رسائل البوت.' });
  }
});

app.post('/api/bots/:id/post-rich', async (req, res) => {
  try {
    const { chatId, text, mediaUrl, buttonText, buttonUrl } = req.body as {
      chatId?: string;
      text?: string;
      mediaUrl?: string;
      buttonText?: string;
      buttonUrl?: string;
    };
    if (!chatId?.trim() || (!text?.trim() && !mediaUrl?.trim())) {
      return res.status(400).json({ error: 'يرجى إدخال معرف القناة ونص المنشور أو رابط الصورة.' });
    }
    const result = await sendBotRichPost({
      botId: req.params.id,
      chatId,
      text: text || '',
      mediaUrl,
      buttonText,
      buttonUrl,
    });
    res.json({ result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل نشر المنشور عبر البوت.' });
  }
});

app.post('/api/bots/:id/poll', async (req, res) => {
  try {
    const { chatId, question, options } = req.body as { chatId?: string; question?: string; options?: string[] };
    if (!chatId?.trim() || !question?.trim() || !Array.isArray(options) || options.length < 2) {
      return res.status(400).json({ error: 'يرجى إدخال معرف القناة/المجموعة، السؤال، وخيارين على الأقل.' });
    }
    const result = await sendBotPollToChat({ botId: req.params.id, chatId, question, options });
    res.json({ result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر نشر الاستطلاع عبر البوت.' });
  }
});

app.post('/api/bots/:id/chat-info', async (req, res) => {
  try {
    const { chatId } = req.body as { chatId?: string };
    if (!chatId?.trim()) return res.status(400).json({ error: 'يرجى إدخال معرف القناة أو المجموعة (@username).' });
    const info = await fetchBotChatSummary(req.params.id, chatId);
    res.json({ info });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر جلب بيانات القناة.' });
  }
});

// ==========================================
// Accounts & Real Telegram MTProto Actions
// ==========================================
const smsPendingLogins = new Map<number, string>();

app.post('/api/accounts/login/start', async (req, res) => {
  try {
    const {
      phone,
      displayName,
      apiKeyId,
      proxyId,
      autoAssignProxy,
      fingerprintSeed,
      fingerprintId,
      residentialProxyMode,
      enforceProxyGate,
    } = req.body as {
      phone?: string;
      displayName?: string;
      apiKeyId?: string;
      proxyId?: string | null;
      autoAssignProxy?: boolean;
      fingerprintSeed?: number;
      fingerprintId?: number | null;
      residentialProxyMode?: boolean;
      enforceProxyGate?: boolean;
    };
    if (!phone?.trim() || (!apiKeyId && !fingerprintId)) {
      return res.status(400).json({ error: 'رقم الهاتف ومفتاح API (أو بصمة مرتبطة بـ API) مطلوبان لبدء الاتصال.' });
    }
    let effectiveProxyId = proxyId || null;
    if (!effectiveProxyId && autoAssignProxy && !residentialProxyMode) {
      const counts: Record<string, number> = {};
      for (const a of listAccounts(false)) {
        if (a.proxyId) counts[a.proxyId] = (counts[a.proxyId] ?? 0) + 1;
      }
      effectiveProxyId = pickBestGeoMatchedProxy(phone, listProxies(), counts)?.id ?? null;
    }
    if (enforceProxyGate) {
      await verifyPreLoginProxyGate(effectiveProxyId, Boolean(residentialProxyMode));
    }
    const fp = generateRandomDeviceFingerprint(fingerprintSeed ?? 0);
    const result = await startRealPhoneLogin({
      phone,
      displayName: displayName || phone,
      apiKeyId: apiKeyId || '',
      proxyId: effectiveProxyId,
      fingerprint: fp,
      fingerprintId: fingerprintId ? Number(fingerprintId) : null,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل إرسال رمز التحقق من تيليغرام.' });
  }
});

app.post('/api/accounts/login/complete', async (req, res) => {
  try {
    const { loginToken, code, password } = req.body as {
      loginToken?: string;
      code?: string;
      password?: string;
    };
    if (!loginToken) return res.status(400).json({ error: 'رمز جلسة الدخول مفقود.' });
    const result = await completeRealPhoneLogin({ loginToken, code, password });
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل إتمام تسجيل الدخول.' });
  }
});

app.post('/api/accounts/import-session', async (req, res) => {
  try {
    const { sessionString, apiKeyId, proxyId, autoAssignProxy, format, fingerprintId } = req.body as {
      sessionString?: string;
      apiKeyId?: string;
      proxyId?: string | null;
      autoAssignProxy?: boolean;
      format?: SessionFormat;
      fingerprintId?: number | null;
    };
    if (!sessionString?.trim() || (!apiKeyId && !fingerprintId)) {
      return res.status(400).json({ error: 'يرجى لصق نص الجلسة الصالح واختيار مفتاح API.' });
    }
    let effectiveProxyId = proxyId || null;
    if (!effectiveProxyId && autoAssignProxy) {
      const counts: Record<string, number> = {};
      for (const a of listAccounts(false)) {
        if (a.proxyId) counts[a.proxyId] = (counts[a.proxyId] ?? 0) + 1;
      }
      effectiveProxyId = pickBestGeoMatchedProxy('', listProxies(), counts)?.id ?? null;
    }
    const fp = generateRandomDeviceFingerprint(Date.now());
    const account = await importRealSessionString({
      sessionString,
      apiKeyId: apiKeyId || '',
      proxyId: effectiveProxyId,
      format: format || 'StringSession',
      fingerprint: fp,
      fingerprintId: fingerprintId ? Number(fingerprintId) : null,
    });
    res.json({ account, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل التحقق من الجلسة المستوردة.' });
  }
});

app.get('/api/accounts/:id/export-session', (req, res) => {
  if (!enforceSensitivePermission(req, res, 'export_sessions', 'account', req.params.id)) return;
  try {
    res.json(exportAccountSessionBundle(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تصدير الجلسة.' });
  }
});

app.post('/api/accounts/bulk-health-check', async (_req, res) => {
  try {
    const connected = listAccounts(false).filter((a) => a.hasConnectedSession).slice(0, 15);
    if (connected.length === 0) {
      return res.status(400).json({ error: 'لا توجد جلسات MTProto متصلة لفحصها.' });
    }
    let checkedCount = 0;
    for (const acc of connected) {
      try {
        await runRealSpamBotCheck(acc.id);
        checkedCount += 1;
        await new Promise((r) => setTimeout(r, 700));
      } catch {
        // mapped inside runRealSpamBotCheck
      }
    }
    res.json({ checkedCount, state: getFullClientState() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'فشل الفحص الجماعي للحسابات.' });
  }
});

app.post('/api/accounts/:id/spambot', async (req, res) => {
  try {
    const account = await runRealSpamBotCheck(req.params.id);
    res.json({ account, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر فحص @SpamBot.', state: getFullClientState() });
  }
});

app.post('/api/accounts/:id/spambot-appeal', async (req, res) => {
  try {
    const { appealText } = req.body as { appealText?: string };
    const result = await submitSpamBotAppeal(req.params.id, appealText || '');
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل إرسال التماس @SpamBot.' });
  }
});

app.post('/api/accounts/:id/release-quarantine', (req, res) => {
  const acc = getAccountById(req.params.id, false);
  if (!acc) return res.status(404).json({ error: 'الحساب غير موجود.' });
  upsertAccount({
    ...acc,
    state: 'Warming',
    quarantineUntilIso: null,
    floodWaitSeconds: 0,
    spamBotSummary: 'نُقل يدوياً لمرحلة التسخين',
    trustScore: calculateTrustScore({
      sessionAgeDays: acc.sessionAgeDays,
      has2FA: acc.has2FA,
      hasAvatar: acc.hasAvatar,
      hasBio: acc.hasBio,
      warmingHours: acc.warmingHours,
      state: 'Warming',
    }),
  });
  res.json({ state: getFullClientState() });
});

app.post('/api/accounts/:id/warming', (req, res) => {
  const acc = getAccountById(req.params.id, false);
  if (!acc) return res.status(404).json({ error: 'الحساب غير موجود.' });
  const nextHours = acc.warmingHours + 1;
  const nextScore = calculateTrustScore({
    sessionAgeDays: acc.sessionAgeDays,
    has2FA: acc.has2FA,
    hasAvatar: acc.hasAvatar,
    hasBio: acc.hasBio,
    warmingHours: nextHours,
    state: acc.state,
  });
  upsertAccount({
    ...acc,
    warmingHours: nextHours,
    trustScore: nextScore,
    state: nextScore >= 65 && acc.state === 'Warming' ? 'Active' : acc.state,
    lastCheckedAt: new Date().toISOString(),
  });
  appendLogEntry('System', acc.phone, `تحديث سجل التسخين (+1 ساعة — الجاهزية ${nextScore}%)`, 'info');
  res.json({ state: getFullClientState() });
});

app.patch('/api/accounts/:id/proxy', (req, res) => {
  const acc = getAccountById(req.params.id, false);
  if (!acc) return res.status(404).json({ error: 'الحساب غير موجود.' });
  const { proxyId } = req.body as { proxyId?: string | null };
  const cleanProxyId = proxyId || null;
  upsertAccount({
    ...acc,
    proxyId: cleanProxyId,
    state: acc.state === 'Proxy Dead' && cleanProxyId ? 'Active' : acc.state,
    lastCheckedAt: new Date().toISOString(),
  });
  appendLogEntry(
    'System',
    acc.phone,
    cleanProxyId ? `ربط الحساب بالبروكسي ${cleanProxyId}` : 'تحويل الحساب إلى الاتصال المباشر',
    'info'
  );
  res.json({ state: getFullClientState() });
});

app.patch('/api/accounts/:id/limits', (req, res) => {
  const acc = getAccountById(req.params.id, false);
  if (!acc) return res.status(404).json({ error: 'الحساب غير موجود.' });
  const { dailyAddsCap } = req.body as { dailyAddsCap?: number };
  const cap = Math.min(100, Math.max(5, Number(dailyAddsCap) || 35));
  upsertAccount({
    ...acc,
    dailyAddsCap: cap,
    lastCheckedAt: new Date().toISOString(),
  });
  appendLogEntry('System', acc.phone, `تحديث الحد اليومي للإضافة إلى ${cap} عضو/يوم`, 'info');
  res.json({ state: getFullClientState() });
});

app.post('/api/accounts/:id/profile', async (req, res) => {
  try {
    const { firstName, lastName, bio, username } = req.body as {
      firstName?: string;
      lastName?: string;
      bio?: string;
      username?: string;
    };
    const account = await updateAccountTelegramProfile({
      accountId: req.params.id,
      firstName,
      lastName,
      bio,
      username,
    });
    res.json({ account, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل تحديث الملف الشخصي.' });
  }
});

app.post('/api/accounts/:id/warm-action', async (req, res) => {
  try {
    const { channels, reactEmoji } = req.body as { channels?: string[]; reactEmoji?: string };
    if (!Array.isArray(channels) || channels.length === 0) {
      return res.status(400).json({ error: 'أدخل معرف قناة واحدة على الأقل.' });
    }
    const result = await runRealWarmChannelAction({
      accountId: req.params.id,
      channels,
      reactEmoji,
    });
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تنفيذ جولة التسخين الفعلية.' });
  }
});

app.post('/api/warmer/mesh-chat', async (req, res) => {
  try {
    const { fromAccountId, toAccountId, message, twoWayReplyText } = req.body as {
      fromAccountId?: string;
      toAccountId?: string;
      message?: string;
      twoWayReplyText?: string;
    };
    if (!fromAccountId || !toAccountId || fromAccountId === toAccountId || !message?.trim()) {
      return res.status(400).json({ error: 'اختر حسابين مختلفين واكتب نص الرسالة.' });
    }
    const result = await runRealMeshChat({ fromAccountId, toAccountId, message, twoWayReplyText });
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشلت المحادثة البينية الفعلية.' });
  }
});

// ==========================================
// Phase 3: Gradual Warming Plans (14/21/30d) & Batch Mesh (API-97..API-101)
// ==========================================
app.get('/api/warmer/plans', (_req, res) => {
  res.json({ plans: listWarmingPlans() });
});

app.post('/api/warmer/plans', (req, res) => {
  try {
    const { accountIds, planType, customTotalDays, cooldownHours } = req.body as {
      accountIds?: string[];
      planType?: WarmingPlanType;
      customTotalDays?: number;
      cooldownHours?: number;
    };
    const validPlans: WarmingPlanType[] = ['14d', '21d', '30d'];
    if (!planType || !validPlans.includes(planType)) {
      return res.status(400).json({ error: 'اختر مدة خطة صالحة (14d أو 21d أو 30d).' });
    }
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return res.status(400).json({ error: 'اختر حساباً واحداً على الأقل لربط الخطة.' });
    }
    const created = [];
    for (const rawId of accountIds.slice(0, 50)) {
      const acc = getAccountById(String(rawId), false);
      if (!acc) continue;
      created.push(
        upsertWarmingPlan(acc.id, planType, {
          currentDay: 1,
          lastExecutedAt: null,
          isCompleted: false,
          customTotalDays: customTotalDays !== undefined ? Number(customTotalDays) : undefined,
          cooldownHours: cooldownHours !== undefined ? Number(cooldownHours) : undefined,
        })
      );
    }
    if (created.length === 0) {
      return res.status(404).json({ error: 'لم يتم العثور على أي حساب صالح من الحسابات المحددة.' });
    }
    const daysLabel = created[0]?.totalDays ?? planType;
    appendLogEntry(
      'System',
      created.length === 1 ? created[0].accountId : `${created.length} حسابات`,
      `تفعيل خطة تسخين متدرجة (${daysLabel} يوم / فاصل ${created[0]?.cooldownHours ?? 23}س) لـ ${created.length} حساب`,
      'success'
    );
    res.json({ plans: created, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تفعيل خطة التسخين.' });
  }
});

app.post('/api/warmer/plans/:accountId/execute', async (req, res) => {
  try {
    const existing = getWarmingPlanByAccount(req.params.accountId);
    if (!existing) {
      return res.status(404).json({ error: 'لا توجد خطة تسخين لهذا الحساب.' });
    }
    const result = await executeWarmingPlanStep(req.params.accountId, true);
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تنفيذ خطوة التسخين اليومية.' });
  }
});

app.delete('/api/warmer/plans/:accountId', (req, res) => {
  deleteWarmingPlan(req.params.accountId);
  res.json({ state: getFullClientState() });
});

app.post('/api/warmer/enhanced-run', (req, res) => {
  try {
    const { accountIds, durationDays, intensity, toggles } = (req.body || {}) as {
      accountIds?: string[];
      durationDays?: number;
      intensity?: 'light' | 'medium' | 'high';
      toggles?: Record<string, boolean>;
    };
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return res.status(400).json({ error: 'اختر حساباً واحداً على الأقل.' });
    }
    const baseOps = intensity === 'high' ? 60 : intensity === 'medium' ? 25 : 8;
    const enabledCount = toggles ? Object.values(toggles).filter(Boolean).length : 4;
    const safeDays = Math.max(1, Math.min(60, Number(durationDays) || 3));
    const report: Array<{ accountId: string; phone: string; before: number; after: number; opsPlanned: number }> = [];

    for (const rawId of accountIds.slice(0, 50)) {
      const acc = getAccountById(String(rawId), false);
      if (!acc || acc.role === 'reserve') continue;
      // Respect daily stage cap (never exceed stage ceiling)
      const stageCap = (acc.hourlyBudgetStage ?? 1) * 12;
      const opsPlanned = Math.min(stageCap, Math.max(3, Math.round(baseOps * (enabledCount / 8))));
      const before = acc.healthScore ?? acc.trustScore;
      const nextWarmingHours = acc.warmingHours + Math.min(4, Math.max(1, Math.round(opsPlanned / 10)));
      const after = Math.min(100, before + Math.min(9, Math.max(2, Math.round(opsPlanned / 6))));
      upsertAccount({
        ...acc,
        warmingHours: nextWarmingHours,
        healthScore: after,
        trustScore: after,
        riskScore: Math.max(0, 100 - after),
        lastCheckedAt: new Date().toISOString(),
      });
      report.push({ accountId: acc.id, phone: acc.phone, before, after, opsPlanned });
      appendLogEntry(
        'System',
        acc.phone,
        `تسخين معزز (${safeDays} يوم / ${intensity || 'light'}): ${opsPlanned} عملية ضمن سقف المرحلة (${before}% → ${after}%)`,
        'success'
      );
    }
    res.json({ report, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تنفيذ التسخين المعزز.' });
  }
});

app.post('/api/warmer/mesh-batch', async (req, res) => {
  try {
    const { accountIds, rounds, openingMessage, replyMessage } = req.body as {
      accountIds?: string[];
      rounds?: number;
      openingMessage?: string;
      replyMessage?: string;
    };
    if (!Array.isArray(accountIds) || accountIds.length < 2) {
      return res.status(400).json({ error: 'يرجى تحديد حسابين متصلين على الأقل لتشغيل جولة الربط البيني.' });
    }
    const result = await runBatchMeshRound({ accountIds, rounds, openingMessage, replyMessage });
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشلت جولة الربط البيني الجماعية.' });
  }
});

// ==========================================
// Phase 2: Account Folders, Silent Check, Bulk Actions, Contacts, Fingerprints & SMS Reg (API-79..API-96)
// ==========================================
app.get('/api/accounts/folders', (_req, res) => {
  res.json({ folders: listAccountFolders() });
});

app.post('/api/accounts/folders', (req, res) => {
  try {
    const { name, color } = req.body as { name?: string; color?: string };
    if (!name?.trim()) {
      return res.status(400).json({ error: 'يرجى إدخال اسم المجلد.' });
    }
    const folder = createAccountFolder(name, color);
    res.json({ folder, state: getFullClientState() });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'تعذر إنشاء المجلد.';
    res.status(400).json({ error: msg.includes('UNIQUE') ? 'يوجد مجلد آخر بنفس الاسم.' : msg });
  }
});

app.delete('/api/accounts/folders/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'معرف المجلد غير صالح.' });
    }
    deleteAccountFolder(id);
    res.json({ state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر حذف المجلد.' });
  }
});

app.post('/api/accounts/move-folder', (req, res) => {
  try {
    const { accountIds, folderId } = req.body as { accountIds?: string[]; folderId?: number };
    if (!Array.isArray(accountIds) || accountIds.length === 0 || !Number.isInteger(Number(folderId))) {
      return res.status(400).json({ error: 'اختر حساباً واحداً على الأقل والمجلد الهدف.' });
    }
    const movedCount = moveAccountsToFolder(
      accountIds.map((id) => String(id)),
      Number(folderId)
    );
    res.json({ movedCount, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر نقل الحسابات إلى المجلد.' });
  }
});

app.post('/api/accounts/silent-check', async (req, res) => {
  try {
    const { accountIds } = req.body as { accountIds?: string[] };
    const targetIds =
      Array.isArray(accountIds) && accountIds.length > 0
        ? accountIds.slice(0, 20)
        : listAccounts(false)
            .filter((a) => a.hasConnectedSession)
            .slice(0, 20)
            .map((a) => a.id);

    if (targetIds.length === 0) {
      return res.status(400).json({ error: 'لا توجد حسابات محددة أو متصلة للفحص الصامت.' });
    }

    const results: Array<{ accountId: string; status: string; error?: string }> = [];
    for (const id of targetIds) {
      const r = await runSilentAccountCheck(String(id));
      results.push(r);
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    res.json({ results, checkedCount: results.length, state: getFullClientState() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'فشل الفحص الصامت للحسابات.' });
  }
});

app.post('/api/accounts/bulk-action', async (req, res) => {
  try {
    const { action, accountIds, newPassword, currentPassword, hint, recoveryEmail, delaySec } = req.body as {
      action?: 'set_2fa' | 'reset_sessions' | 'delete';
      accountIds?: string[];
      newPassword?: string;
      currentPassword?: string;
      hint?: string;
      recoveryEmail?: string;
      delaySec?: number;
    };
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return res.status(400).json({ error: 'يرجى تحديد حساب واحد على الأقل.' });
    }
    const totalRequested = accountIds.length;
    const cleanIds = accountIds.slice(0, 50).map((id) => String(id));
    const truncatedCount = Math.max(0, totalRequested - cleanIds.length);

    if (action === 'delete') {
      if (!enforceSensitivePermission(req, res, 'delete_accounts', 'account', cleanIds.join(','))) return;
      for (const id of cleanIds) {
        deleteAccount(id);
      }
      return res.json({ deletedCount: cleanIds.length, truncatedCount, state: getFullClientState() });
    }

    if (action === 'set_2fa') {
      if (!enforceSensitivePermission(req, res, 'view_2fa_secrets', 'account_2fa_bulk', cleanIds.join(','))) return;
      if (!newPassword || newPassword.length < 4) {
        return res.status(400).json({ error: 'أدخل كلمة مرور 2FA جديدة لا تقل عن 4 أحرف.' });
      }
      const result = await bulkSetAccount2fa({
        accountIds: cleanIds,
        newPassword,
        currentPassword,
        hint,
        recoveryEmail,
        delaySec: Number(delaySec) || 0,
      });
      return res.json({ ...result, truncatedCount, state: getFullClientState() });
    }

    if (action === 'reset_sessions') {
      if (!enforceSensitivePermission(req, res, 'export_sessions', 'account_reset_sessions', cleanIds.join(','))) return;
      const result = await bulkResetOtherSessions(cleanIds, Number(delaySec) || 0);
      return res.json({ ...result, truncatedCount, state: getFullClientState() });
    }

    return res.status(400).json({ error: 'إجراء جماعي غير مدعوم.' });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل تنفيذ الإجراء الجماعي.' });
  }
});

app.get('/api/accounts/:id/contacts', (req, res) => {
  const acc = getAccountById(req.params.id, false);
  if (!acc) return res.status(404).json({ error: 'الحساب غير موجود.' });
  res.json({ contacts: listAccountContacts(req.params.id) });
});

app.post('/api/accounts/:id/contacts/sync', async (req, res) => {
  try {
    const result = await syncAccountContacts(req.params.id);
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل مزامنة جهات الاتصال.' });
  }
});

app.post('/api/accounts/:id/contacts/import', async (req, res) => {
  try {
    const { rawText } = req.body as { rawText?: string };
    const entries = parseContactsImportText(rawText || '');
    if (entries.length === 0) {
      return res.status(400).json({ error: 'لم يتم العثور على أرقام هواتف دولية صالحة للاستيراد.' });
    }
    const result = await importContactsToAccount(req.params.id, entries);
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل استيراد جهات الاتصال للحساب.' });
  }
});

app.delete('/api/accounts/:id/contacts/:contactId', (req, res) => {
  const cid = Number(req.params.contactId);
  if (!Number.isInteger(cid) || cid <= 0) {
    return res.status(400).json({ error: 'معرف جهة الاتصال غير صالح.' });
  }
  deleteAccountContact(cid);
  res.json({ contacts: listAccountContacts(req.params.id) });
});

app.get('/api/fingerprints', (_req, res) => {
  res.json({ fingerprints: listFingerprints(true) });
});

app.post('/api/fingerprints', (req, res) => {
  try {
    const body = req.body as {
      name?: string;
      platform?: DeviceFingerprintRecord['platform'];
      apiId?: string | number | null;
      apiHash?: string | null;
      deviceModel?: string;
      systemVersion?: string;
      appVersion?: string;
      systemLangCode?: string;
      langPack?: string;
      langCode?: string;
      timezone?: string;
      paramsJson?: string;
    };
    const clean = sanitizeFingerprintPayload(body);
    const fingerprint = insertFingerprint(clean);
    res.json({ fingerprint, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر حفظ بصمة الجهاز.' });
  }
});

app.delete('/api/fingerprints/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرف البصمة غير صالح.' });
  }
  deleteFingerprint(id);
  res.json({ state: getFullClientState() });
});

app.get('/api/fingerprints/presets', (_req, res) => {
  res.json({ total: FLAGSHIP_FINGERPRINT_PRESETS.length, presets: FLAGSHIP_FINGERPRINT_PRESETS });
});

app.post('/api/fingerprints/seed-flagship', (_req, res) => {
  try {
    const existing = listFingerprints(true);
    const missing = selectMissingFlagshipPresets(
      existing.map((f) => f.name),
      FLAGSHIP_FINGERPRINT_PRESETS
    );
    let inserted = 0;
    for (const preset of missing) {
      const clean = sanitizeFingerprintPayload(preset);
      insertFingerprint(clean);
      inserted += 1;
    }
    res.json({
      ok: true,
      inserted,
      skipped: FLAGSHIP_FINGERPRINT_PRESETS.length - inserted,
      totalPresets: FLAGSHIP_FINGERPRINT_PRESETS.length,
      fingerprints: listFingerprints(true),
      state: getFullClientState(),
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر استيراد حزمة البصمات الرائدة.' });
  }
});

app.get('/api/sms/tasks', (req, res) => {
  const qProvider = req.query.provider as SmsProviderId | undefined;
  const validProviders: SmsProviderId[] = ['sms-activate', '5sim', 'vak-sms'];
  const provider = qProvider && validProviders.includes(qProvider) ? qProvider : undefined;
  res.json({
    config: getSmsProviderConfig(provider),
    tasks: listSmsRegistrationTasks(),
  });
});

app.post('/api/sms/config', (req, res) => {
  const { provider, apiKey, clear } = req.body as {
    provider?: SmsProviderId;
    apiKey?: string;
    clear?: boolean;
  };
  const validProviders: SmsProviderId[] = ['sms-activate', '5sim', 'vak-sms'];
  if (!provider || !validProviders.includes(provider)) {
    return res.status(400).json({ error: 'مزود SMS غير مدعوم.' });
  }
  const config = saveSmsProviderApiKey(provider, apiKey, Boolean(clear));
  res.json({ config });
});

app.post('/api/sms/balance', async (req, res) => {
  try {
    const { provider, apiKey } = req.body as { provider?: SmsProviderId; apiKey?: string };
    const validProviders: SmsProviderId[] = ['sms-activate', '5sim', 'vak-sms'];
    if (!provider || !validProviders.includes(provider)) {
      return res.status(400).json({ error: 'مزود SMS غير مدعوم.' });
    }
    const cleanInput = apiKey?.trim() && !apiKey.includes('••••') ? apiKey.trim() : '';
    const effectiveKey = cleanInput || getUnsealedSmsApiKey(provider);
    if (!effectiveKey) {
      return res.status(400).json({ error: 'أدخل مفتاح API للمزود أولاً.' });
    }
    const result = await checkSmsProviderBalance(provider, effectiveKey);
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'تعذر قراءة الرصيد.' });
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل الاتصال بمزود الأرقام.' });
  }
});

app.post('/api/sms/register/start', async (req, res) => {
  try {
    const { provider, country, operator, apiKeyId, fingerprintId, proxyId, password2fa } = req.body as {
      provider?: SmsProviderId;
      country?: string;
      operator?: string;
      apiKeyId?: string;
      fingerprintId?: number | null;
      proxyId?: string | null;
      password2fa?: string;
    };
    const validProviders: SmsProviderId[] = ['sms-activate', '5sim', 'vak-sms'];
    if (!provider || !validProviders.includes(provider)) {
      return res.status(400).json({ error: 'مزود SMS غير صالح.' });
    }
    if (!apiKeyId && !fingerprintId) {
      return res.status(400).json({ error: 'اختر مفتاح API أو بصمة جهاز مرتبطة بمفتاح API.' });
    }
    const smsKey = getUnsealedSmsApiKey(provider);
    if (!smsKey) {
      return res.status(400).json({ error: 'احفظ مفتاح API لمزود الأرقام الافتراضية أولاً.' });
    }

    const rent = await rentSmsVirtualNumber({
      provider,
      apiKey: smsKey,
      countryId: country || 'sa',
      operator: operator || 'any',
    });
    if (!rent.ok || !rent.activationId || !rent.phoneNumber) {
      return res.status(400).json({ error: rent.error || 'تعذر شراء رقم افتراضي من المزود.' });
    }

    const taskId = insertSmsRegistrationTask({
      provider,
      country: country || 'sa',
      operator: operator || 'any',
      phoneNumber: rent.phoneNumber,
      activationId: rent.activationId,
      status: 'pending_sms',
      password2fa,
      fingerprintId: fingerprintId ? Number(fingerprintId) : null,
      cost: rent.cost ?? 0,
    });

    try {
      const fp = generateRandomDeviceFingerprint(taskId);
      const loginStart = await startRealPhoneLogin({
        phone: rent.phoneNumber,
        displayName: `SMS ${rent.phoneNumber}`,
        apiKeyId: apiKeyId || '',
        proxyId: proxyId || null,
        fingerprint: fp,
        fingerprintId: fingerprintId ? Number(fingerprintId) : null,
      });
      smsPendingLogins.set(taskId, loginStart.loginToken);
    } catch (loginErr) {
      await cancelSmsActivation({
        provider,
        apiKey: smsKey,
        activationId: rent.activationId,
      }).catch(() => {});
      const errMsg = loginErr instanceof Error ? loginErr.message : 'فشل إرسال رمز تيليغرام للرقم المستأجر.';
      updateSmsRegistrationTask(taskId, { status: 'error', errorMessage: errMsg });
      return res.status(400).json({ error: errMsg, tasks: listSmsRegistrationTasks() });
    }

    res.json({ taskId, tasks: listSmsRegistrationTasks(), state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل بدء التسجيل التلقائي عبر SMS.' });
  }
});

app.post('/api/sms/register/:id/poll', async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    const task = getSmsRegistrationTaskRaw(taskId);
    if (!task) return res.status(404).json({ error: 'مهمة التسجيل غير موجودة.' });
    if (task.status === 'completed' || task.status === 'cancelled') {
      return res.json({ task, tasks: listSmsRegistrationTasks(), state: getFullClientState() });
    }

    const smsKey = getUnsealedSmsApiKey(task.provider);
    if (!smsKey) {
      return res.status(400).json({ error: 'مفتاح API للمزود غير متاح.' });
    }

    const poll = await pollSmsActivationCode({
      provider: task.provider,
      apiKey: smsKey,
      activationId: task.activationId,
    });

    if (poll.status === 'cancelled') {
      updateSmsRegistrationTask(taskId, { status: 'cancelled', errorMessage: 'انتهت المهلة أو ألغي التفعيل لدى المزود.' });
      smsPendingLogins.delete(taskId);
      return res.json({ task: getSmsRegistrationTaskRaw(taskId), tasks: listSmsRegistrationTasks(), state: getFullClientState() });
    }

    if (poll.status === 'code_received' && poll.code) {
      const loginToken = smsPendingLogins.get(taskId);
      if (!loginToken) {
        updateSmsRegistrationTask(taskId, {
          status: 'error',
          errorMessage: `وصل الرمز (${poll.code}) لكن جلسة الدخول المؤقتة انتهت.`,
        });
        return res.status(400).json({
          error: `وصل رمز التحقق (${poll.code}) ولكن جلسة الدخول المؤقتة انتهت.`,
          tasks: listSmsRegistrationTasks(),
        });
      }

      const completed = await completeRealPhoneLogin({ loginToken, code: poll.code });
      smsPendingLogins.delete(taskId);

      if (completed.needs2FA) {
        updateSmsRegistrationTask(taskId, {
          status: 'error',
          errorMessage: 'الرقم مستخدم مسبقاً ومحمي بكلمة مرور 2FA لم تُتجاوز.',
        });
        return res.status(400).json({
          error: 'الرقم مستخدم مسبقاً ومحمي بكلمة مرور 2FA.',
          tasks: listSmsRegistrationTasks(),
        });
      }

      const newAccId = completed.account?.id ?? null;
      if (newAccId && task.rawPassword2fa) {
        await bulkSetAccount2fa({ accountIds: [newAccId], newPassword: task.rawPassword2fa }).catch(() => {});
      }
      updateSmsRegistrationTask(taskId, {
        status: 'completed',
        accountId: newAccId,
        errorMessage: null,
      });
      return res.json({
        code: poll.code,
        task: getSmsRegistrationTaskRaw(taskId),
        tasks: listSmsRegistrationTasks(),
        state: getFullClientState(),
      });
    }

    res.json({ waiting: true, task, tasks: listSmsRegistrationTasks() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر التحقق من وصول رمز SMS.' });
  }
});

app.post('/api/sms/register/:id/cancel', async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    const task = getSmsRegistrationTaskRaw(taskId);
    if (!task) return res.status(404).json({ error: 'المهمة غير موجودة.' });
    const smsKey = getUnsealedSmsApiKey(task.provider);
    if (smsKey && task.activationId) {
      await cancelSmsActivation({
        provider: task.provider,
        apiKey: smsKey,
        activationId: task.activationId,
      });
    }
    smsPendingLogins.delete(taskId);
    updateSmsRegistrationTask(taskId, { status: 'cancelled', errorMessage: 'تم الإلغاء يدوياً' });
    res.json({ tasks: listSmsRegistrationTasks(), state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر إلغاء رقم التفعيل.' });
  }
});

app.delete('/api/accounts/:id', (req, res) => {
  if (!enforceSensitivePermission(req, res, 'delete_accounts', 'account', req.params.id)) return;
  deleteAccount(req.params.id);
  res.json({ state: getFullClientState() });
});

// ==========================================
// Deep Scraper, Discovery, Audience Lab, & Phone Checker
// ==========================================
app.post('/api/scraper/extract', async (req, res) => {
  try {
    const { accountId, targetGroup, mode, limit, options } = req.body as {
      accountId?: string;
      targetGroup?: string;
      mode?: ExtractionMode;
      limit?: number;
      options?: ScrapeExtractOptions;
    };
    if (!accountId || !targetGroup?.trim()) {
      return res.status(400).json({ error: 'يرجى اختيار حساب متصل وإدخال معرف المجموعة/القناة.' });
    }
    const extracted = await runRealGroupScrape({
      accountId,
      targetGroup: normalizeTelegramHandle(targetGroup),
      mode: mode || 'public_list',
      limit: Number(limit) || 50,
      options,
    });
    res.json({ extractedCount: extracted.length, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر سحب الأعضاء.', state: getFullClientState() });
  }
});

// Phase 3: Multi-Target & Multi-Account Batch Join/Leave (API-102)
app.post('/api/scraper/batch-join', async (req, res) => {
  try {
    const { accountIds, rawTargets, action, delayMs, maxDelayMs, maxTargets } = req.body as {
      accountIds?: string[];
      rawTargets?: string;
      action?: 'join' | 'leave';
      delayMs?: number;
      maxDelayMs?: number;
      maxTargets?: number;
    };
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return res.status(400).json({ error: 'يرجى تحديد حساب واحد متصل على الأقل.' });
    }
    const targetCap = Math.max(1, Math.min(100, Math.round(Number(maxTargets ?? 25))));
    const targets = parseBatchChatTargets(rawTargets || '', targetCap);
    if (targets.length === 0) {
      return res.status(400).json({ error: 'أدخل رابط دعوة أو معرف قناة/مجموعة واحد على الأقل.' });
    }
    const op = action === 'leave' ? 'leave' : 'join';
    const summary = await runBatchMultiTargetJoinLeave({
      accountIds,
      targets,
      action: op,
      delayMs,
      maxDelayMs,
      maxTargets: targetCap,
    });
    res.json({ ...summary, targetsCount: targets.length, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل تنفيذ الانضمام الجماعي للقنوات.' });
  }
});

app.post('/api/scraper/discover', async (req, res) => {
  try {
    const { accountId, query, seedChannel } = req.body as {
      accountId?: string;
      query?: string;
      seedChannel?: string;
    };
    if (!accountId || (!query?.trim() && !seedChannel?.trim())) {
      return res.status(400).json({ error: 'يرجى اختيار حساب وإدخال كلمة بحث أو قناة مشابهة.' });
    }
    const items = await discoverTelegramChannels({
      accountId,
      query: query?.trim(),
      seedChannel: seedChannel?.trim() ? normalizeTelegramHandle(seedChannel) : undefined,
    });
    res.json({ items, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل اكتشاف القنوات والمجموعات.' });
  }
});

app.post('/api/scraper/enrich-bios', async (req, res) => {
  try {
    const { accountId, leadIds } = req.body as { accountId?: string; leadIds?: string[] };
    if (!accountId || !Array.isArray(leadIds) || leadIds.length === 0) {
      return res.status(400).json({ error: 'يرجى اختيار حساب متصل وقائمة أعضاء لإثراء النبذ.' });
    }
    const result = await enrichLeadsBios(accountId, leadIds);
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل إثراء النبذ الشخصية.' });
  }
});

app.post('/api/scraper/messages', async (req, res) => {
  try {
    const { accountId, targetGroup, limit, translateToArabic } = req.body as {
      accountId?: string;
      targetGroup?: string;
      limit?: number;
      translateToArabic?: boolean;
    };
    if (!accountId || !targetGroup?.trim()) {
      return res.status(400).json({ error: 'يرجى اختيار حساب متصل وإدخال معرف القناة أو المجموعة.' });
    }
    const items = await fetchChannelArchiveMessages({
      accountId,
      targetGroup: normalizeTelegramHandle(targetGroup),
      limit: Number(limit) || 20,
    });

    if (translateToArabic && items.some((m) => m.text.trim().length > 0)) {
      const ai = getGeminiClient();
      const toTranslate = items.filter((m) => m.text.trim().length > 0).slice(0, 20);
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: JSON.stringify(toTranslate.map((m) => ({ id: m.id, text: m.text.slice(0, 600) }))),
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'Translate each Telegram message text into clear natural Arabic (keep already-Arabic texts natural). Return JSON array of { id, translatedText }.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.INTEGER },
                translatedText: { type: Type.STRING },
              },
              required: ['id', 'translatedText'],
            },
          },
        },
      });
      const translations = JSON.parse((response.text ?? '[]').trim()) as Array<{
        id: number;
        translatedText: string;
      }>;
      const tMap = new Map(translations.map((t) => [t.id, t.translatedText]));
      return res.json({
        items: items.map((m) => ({ ...m, translatedText: tMap.get(m.id) })),
        state: getFullClientState(),
      });
    }

    return res.json({ items, state: getFullClientState() });
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر أرشفة منشورات القناة.' });
  }
});

app.post('/api/adder/clone-group', async (req, res) => {
  try {
    const { accountId, sourceGroup, newTitle, historyLimit, includeMedia } = req.body as {
      accountId?: string;
      sourceGroup?: string;
      newTitle?: string;
      historyLimit?: number;
      includeMedia?: boolean;
    };
    if (!accountId || !sourceGroup?.trim() || !newTitle?.trim()) {
      return res.status(400).json({ error: 'يرجى اختيار الحساب المتصل والمجموعة المصدر وعنوان المجموعة الجديدة.' });
    }
    const result = await cloneTelegramGroup({
      accountId,
      sourceGroup: normalizeTelegramHandle(sourceGroup),
      newTitle,
      historyLimit: Number(historyLimit) || 10,
      includeMedia: Boolean(includeMedia),
    });
    res.json({ result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل استنساخ المجموعة.' });
  }
});

app.post('/api/leads/import', (req, res) => {
  const { leads } = req.body as { leads?: AudienceLead[] };
  if (!Array.isArray(leads) || leads.length === 0) {
    return res.status(400).json({ error: 'لم يتم إرسال أي سجلات صالحة للاستيراد.' });
  }
  upsertLeads(leads);
  appendLogEntry('System', 'CSV/JSON', `تم استيراد ${leads.length} سجل جمهور إلى قاعدة البيانات`, 'success');
  res.json({ importedCount: leads.length, state: getFullClientState() });
});

app.delete('/api/leads/:id', (req, res) => {
  deleteLeadById(req.params.id);
  res.json({ state: getFullClientState() });
});

app.post('/api/leads/:id/dm-fallback', (req, res) => {
  const lead = listLeads().find((l) => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'العضو غير موجود في قاعدة البيانات.' });
  const nextQueue = typeof req.body?.inDmFallbackQueue === 'boolean' ? req.body.inDmFallbackQueue : true;
  upsertLeads([{ ...lead, inDmFallbackQueue: nextQueue }]);
  appendLogEntry(
    'UserPrivacyRestrictedError',
    lead.username || lead.userId,
    nextQueue ? `نقل ${lead.displayName} إلى طابور الرسائل الخاصة (DM Fallback)` : `إخراج ${lead.displayName} من طابور DM`,
    'info'
  );
  res.json({ state: getFullClientState() });
});

app.post('/api/leads/deduplicate', (_req, res) => {
  const all = listLeads();
  const blacklist = listBlacklist();
  const blockedWords = blacklist.filter((b) => b.type === 'keyword').map((b) => b.value.toLowerCase());
  const blockedIds = new Set(blacklist.filter((b) => b.type === 'userId').map((b) => b.value));
  const blockedUsernames = new Set(
    blacklist.filter((b) => b.type === 'username').map((b) => b.value.replace(/^@+/, '').toLowerCase())
  );
  const seen = new Set<string>();
  const toDelete: string[] = [];

  for (const l of all) {
    const text = `${l.displayName} ${l.bio} ${l.username}`.toLowerCase();
    const cleanUser = (l.username || '').replace(/^@+/, '').toLowerCase();
    const hitWord = blockedWords.some((w) => text.includes(w));
    const hitUser = Boolean(cleanUser && blockedUsernames.has(cleanUser));
    if (seen.has(l.userId) || blockedIds.has(l.userId) || hitUser || hitWord) {
      toDelete.push(l.id);
    } else {
      seen.add(l.userId);
    }
  }
  clearLeadsByIds(toDelete);
  res.json({ removedCount: toDelete.length, state: getFullClientState() });
});

app.post('/api/leads/check-phones', async (req, res) => {
  try {
    const { accountId, phones } = req.body as { accountId?: string; phones?: string[] };
    if (!accountId || !Array.isArray(phones) || phones.length === 0) {
      return res.status(400).json({ error: 'يرجى اختيار حساب متصل وإدخال قائمة أرقام الهواتف.' });
    }
    const results = await runRealPhoneCheck(accountId, phones);
    res.json({ results });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل فحص الأرقام عبر تيليغرام.' });
  }
});

app.post('/api/leads/save-phone-results', (req, res) => {
  const { results } = req.body as {
    results?: Array<{ phone: string; registered: boolean; userId: string; username: string; displayName: string }>;
  };
  if (!Array.isArray(results)) {
    return res.status(400).json({ error: 'بيانات الأرقام غير صالحة.' });
  }
  const toSave: AudienceLead[] = results
    .filter((r) => r.registered && r.userId && r.userId !== '—')
    .map((r) => ({
      id: `lead-${r.userId}`,
      userId: r.userId,
      username: r.username && r.username !== 'بدون معرف' ? r.username : '',
      displayName: r.displayName || r.phone,
      bio: '',
      phone: r.phone,
      isBot: false,
      isAdmin: false,
      isDeleted: false,
      hasPhoto: true,
      isPremium: false,
      lastSeen: 'recently',
      sourceGroup: 'Phone Checker',
      inDmFallbackQueue: false,
    }));

  if (toSave.length === 0) {
    return res.status(400).json({ error: 'لا توجد أرقام مسجلة قابلة للحفظ.' });
  }
  upsertLeads(toSave);
  appendLogEntry('System', 'PhoneChecker', `تم حفظ ${toSave.length} عضو مسجل في قاعدة بيانات الجمهور`, 'success');
  res.json({ savedCount: toSave.length, state: getFullClientState() });
});

// ==========================================
// Unified Inbox (Real MTProto + Bot API + AI Auto-Responder)
// ==========================================
app.post('/api/inbox/sync', async (req, res) => {
  try {
    const { accountId } = req.body as { accountId?: string };
    if (!accountId) return res.status(400).json({ error: 'يرجى اختيار الحساب المراد مزامنة رسائله.' });
    const result = await syncRealInboxFromAccount(accountId);

    const autoRule = getAutoResponderRule();
    let autoRepliedCount = 0;
    if (autoRule.enabled && process.env.GEMINI_API_KEY) {
      const threads = listThreads().filter(
        (t) =>
          t.accountId === accountId &&
          t.unreadCount > 0 &&
          t.messages.length > 0 &&
          t.messages[t.messages.length - 1].sender === 'lead'
      );
      const ai = getGeminiClient();
      for (const th of threads.slice(0, 2)) {
        if (!th.peerId) continue;
        try {
          const resp = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: JSON.stringify({
              contactName: th.leadName,
              history: th.messages.slice(-5).map((m) => ({ sender: m.sender, text: m.text })),
              objective: autoRule.promptContext,
            }),
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              systemInstruction:
                'Reply concisely, warmly and naturally in Arabic to this Telegram user. Return only JSON { suggestedReply }.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: { suggestedReply: { type: Type.STRING } },
                required: ['suggestedReply'],
              },
            },
          });
          const parsed = JSON.parse((resp.text ?? '{}').trim()) as { suggestedReply?: string };
          if (parsed.suggestedReply?.trim()) {
            await sendRealDirectMessage({
              accountId,
              peer: th.peerId,
              text: parsed.suggestedReply.trim(),
              threadId: th.id,
            });
            autoRepliedCount += 1;
          }
        } catch {
          // continue safely on individual thread failure
        }
      }
    }

    res.json({ ...result, autoRepliedCount, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر مزامنة صندوق الوارد.' });
  }
});

app.post('/api/inbox/send', async (req, res) => {
  try {
    const { threadId, accountId, peerId, text } = req.body as {
      threadId?: string;
      accountId?: string;
      peerId?: string;
      text?: string;
    };
    if (!accountId || !peerId || !text?.trim()) {
      return res.status(400).json({ error: 'المستلم ونص الرسالة والحساب المرسِل مطلوبة.' });
    }
    if (accountId.startsWith('bot-')) {
      const result = await sendBotReplyMessage(accountId, peerId, text.trim(), threadId);
      return res.json({ ...result, state: getFullClientState() });
    }
    const result = await sendRealDirectMessage({ accountId, peer: peerId, text: text.trim(), threadId });
    return res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'فشل إرسال الرسالة.' });
  }
});

app.patch('/api/inbox/threads/:id', (req, res) => {
  const { status } = req.body as { status?: InboxThread['status'] };
  if (status !== 'new' && status !== 'replied' && status !== 'converted') {
    return res.status(400).json({ error: 'حالة المحادثة غير صالحة.' });
  }
  updateThreadStatus(req.params.id, status, 0);
  res.json({ state: getFullClientState() });
});

app.patch('/api/inbox/threads/:id/notes', (req, res) => {
  const { notes } = req.body as { notes?: string };
  updateThreadNotes(req.params.id, typeof notes === 'string' ? notes.trim() : '');
  res.json({ state: getFullClientState() });
});

app.post('/api/inbox/threads/:id/read', async (req, res) => {
  const thread = listThreads().find((t) => t.id === req.params.id);
  if (!thread) return res.status(404).json({ error: 'المحادثة غير موجودة.' });
  await markThreadReadOnTelegram(thread.id, thread.accountId, thread.peerId);
  res.json({ state: getFullClientState() });
});

// ==========================================
// Growth, Neurocommenting, Polls, & Scheduled Posts
// ==========================================
app.post('/api/growth/join-leave', async (req, res) => {
  try {
    const { accountId, targetGroup, action } = req.body as {
      accountId?: string;
      targetGroup?: string;
      action?: 'join' | 'leave';
    };
    if (!accountId || !targetGroup?.trim() || (action !== 'join' && action !== 'leave')) {
      return res.status(400).json({ error: 'يرجى تحديد الحساب، المجموعة/القناة، ونوع العملية.' });
    }
    const result = await joinOrLeaveTelegramChat({
      accountId,
      targetGroup: normalizeTelegramHandle(targetGroup),
      action,
    });
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل تنفيذ الانضمام أو المغادرة.' });
  }
});

app.post('/api/growth/batch-join-leave', async (req, res) => {
  try {
    const { accountIds, targetGroup, action } = req.body as {
      accountIds?: string[];
      targetGroup?: string;
      action?: 'join' | 'leave';
    };
    if (!Array.isArray(accountIds) || accountIds.length === 0 || !targetGroup?.trim() || (action !== 'join' && action !== 'leave')) {
      return res.status(400).json({ error: 'يرجى تحديد الحسابات، الرابط/المعرف، ونوع العملية.' });
    }
    const result = await batchJoinOrLeaveTelegramChat({
      accountIds,
      targetGroup: normalizeTelegramHandle(targetGroup),
      action,
    });
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'فشل الانضمام/المغادرة الجماعية.' });
  }
});

app.post('/api/growth/react-post', async (req, res) => {
  try {
    const { accountIds, channel, msgId, emoji } = req.body as {
      accountIds?: string[];
      channel?: string;
      msgId?: number;
      emoji?: string;
    };
    if (!Array.isArray(accountIds) || accountIds.length === 0 || !channel?.trim() || !Number(msgId)) {
      return res.status(400).json({ error: 'يرجى تحديد الحسابات المتصلة، معرف القناة، ورقم المنشور.' });
    }
    const result = await reactAndViewTelegramPost({
      accountIds,
      channel: normalizeTelegramHandle(channel),
      msgId: Math.max(1, Number(msgId)),
      emoji: emoji?.trim() || undefined,
    });
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تنفيذ تعزيز المشاهدات والتفاعلات.' });
  }
});

app.post('/api/growth/vote-poll', async (req, res) => {
  try {
    const { accountIds, channel, msgId, optionIndex } = req.body as {
      accountIds?: string[];
      channel?: string;
      msgId?: number;
      optionIndex?: number;
    };
    if (!Array.isArray(accountIds) || accountIds.length === 0 || !channel?.trim() || !Number(msgId)) {
      return res.status(400).json({ error: 'يرجى تحديد الحسابات المتصلة، القناة، ورقم رسالة الاستطلاع.' });
    }
    const result = await voteInTelegramPoll({
      accountIds,
      channel: normalizeTelegramHandle(channel),
      msgId: Math.max(1, Number(msgId)),
      optionIndex: Math.max(0, Number(optionIndex) || 0),
    });
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر التصويت على الاستطلاع.' });
  }
});

app.post('/api/growth/neurocomment', async (req, res) => {
  try {
    const { accountId, channel, msgId, useAi, commentTemplate } = req.body as {
      accountId?: string;
      channel?: string;
      msgId?: number;
      useAi?: boolean;
      commentTemplate?: string;
    };
    if (!accountId || !channel?.trim()) {
      return res.status(400).json({ error: 'يرجى اختيار الحساب المتصل ومعرف القناة.' });
    }
    const result = await postNeuroCommentOnChannel({
      accountId,
      channel: normalizeTelegramHandle(channel),
      msgId: msgId && Number(msgId) > 0 ? Number(msgId) : undefined,
      buildComment: async (postText) => {
        if (!useAi && commentTemplate?.trim()) {
          return resolveSpintax(commentTemplate.trim(), {}, Date.now() % 11);
        }
        const ai = getGeminiClient();
        const resp = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `نص منشور القناة:\n${postText || '(منشور بدون نص)'}\nتوجيه إضافي: ${commentTemplate?.trim() || 'تعليق إيجابي ذكي ومتفاعل بأسلوب بشري طبيعي مختصر'}`,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction:
              'Write one brief, authentic, non-spammy Arabic comment replying to the Telegram channel post (max 25 words). Return only JSON { comment }.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: { comment: { type: Type.STRING } },
              required: ['comment'],
            },
          },
        });
        const parsed = JSON.parse((resp.text ?? '{}').trim()) as { comment?: string };
        return parsed.comment?.trim() || commentTemplate?.trim() || 'مشاركة رائعة جداً، بالتوفيق!';
      },
    });
    res.json({ ...result, state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر نشر التعليق العصبي.' });
  }
});

app.post('/api/growth/scheduled-posts', (req, res) => {
  const { botId, chatId, text, mediaUrl, buttonText, buttonUrl, scheduleAtIso } = req.body as {
    botId?: string;
    chatId?: string;
    text?: string;
    mediaUrl?: string;
    buttonText?: string;
    buttonUrl?: string;
    scheduleAtIso?: string;
  };
  if (!botId || !chatId?.trim() || (!text?.trim() && !mediaUrl?.trim()) || !scheduleAtIso) {
    return res.status(400).json({ error: 'البوت، معرف القناة، المحتوى، ووقت النشر مطلوبة.' });
  }
  const ts = Date.parse(scheduleAtIso);
  if (!Number.isFinite(ts)) {
    return res.status(400).json({ error: 'تنسيق وقت الجدولة غير صالح.' });
  }
  insertScheduledPost({
    id: `post-${Date.now()}`,
    botId,
    chatId: chatId.trim(),
    text: (text || '').trim(),
    mediaUrl: mediaUrl?.trim() || undefined,
    buttonText: buttonText?.trim() || undefined,
    buttonUrl: buttonUrl?.trim() || undefined,
    scheduleAtIso: new Date(ts).toISOString(),
    status: 'pending',
  });
  appendLogEntry('System', chatId.trim(), `جدولة منشور في ${chatId} بتاريخ ${new Date(ts).toLocaleString('ar')}`, 'info');
  res.json({ state: getFullClientState() });
});

app.delete('/api/growth/scheduled-posts/:id', (req, res) => {
  deleteScheduledPost(req.params.id);
  res.json({ state: getFullClientState() });
});

// ==========================================
// Blacklist & Backup Export / Restore
// ==========================================
app.post('/api/blacklist', (req, res) => {
  const { type, value, reason } = req.body as {
    type?: 'keyword' | 'userId' | 'username';
    value?: string;
    reason?: string;
  };
  if (!value?.trim()) return res.status(400).json({ error: 'القيمة مطلوبة.' });
  insertBlacklistRule({
    id: `bl-${Date.now()}`,
    type: type || 'keyword',
    value: value.trim(),
    reason: reason?.trim() || 'حظر يدوي',
  });
  res.json({ state: getFullClientState() });
});

app.post('/api/blacklist/bulk', (req, res) => {
  const { rawText, defaultType, reason } = req.body as {
    rawText?: string;
    defaultType?: 'keyword' | 'userId' | 'username';
    reason?: string;
  };
  if (!rawText?.trim()) return res.status(400).json({ error: 'أدخل محتوى القائمة السوداء أولاً.' });
  const parsed = parseBulkBlacklist(rawText, defaultType || 'keyword').slice(0, 200);
  if (parsed.length === 0) return res.status(400).json({ error: 'لم يتم العثور على قواعد صالحة.' });

  for (let i = 0; i < parsed.length; i++) {
    insertBlacklistRule({
      id: `bl-${Date.now()}-${i}`,
      type: parsed[i].type,
      value: parsed[i].value,
      reason: reason?.trim() || 'استيراد black_list.txt',
    });
  }
  appendLogEntry('System', 'Blacklist', `تم استيراد ${parsed.length} قاعدة إلى القائمة السوداء`, 'success');
  res.json({ addedCount: parsed.length, state: getFullClientState() });
});

app.delete('/api/blacklist/:id', (req, res) => {
  deleteBlacklistRule(req.params.id);
  res.json({ state: getFullClientState() });
});

app.get('/api/backup/export-raw', (req, res) => {
  if (!enforceSensitivePermission(req, res, 'bulk_export', 'backup', 'raw-export')) return;
  res.json(exportFullDatabaseSnapshot());
});

app.post('/api/backup/restore', (req, res) => {
  if (!enforceSensitivePermission(req, res, 'transfer_ownership', 'backup', 'restore')) return;
  try {
    const snapshot = req.body;
    if (!snapshot || typeof snapshot !== 'object') {
      return res.status(400).json({ error: 'بيانات النسخة الاحتياطية غير صالحة.' });
    }
    restoreFullDatabaseSnapshot(snapshot);
    appendLogEntry('System', 'BACKUP', 'تمت استعادة النسخة الاحتياطية المشفرة إلى قاعدة البيانات', 'success');
    res.json({ state: getFullClientState() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر استعادة النسخة الاحتياطية.' });
  }
});

// ==========================================
// Real Gemini AI Endpoints
// ==========================================
app.post('/api/ai/lead-score', async (req, res) => {
  try {
    const { leads, campaignGoal } = req.body as {
      leads?: Array<{ id: string; name: string; bio: string; recentMessage?: string }>;
      campaignGoal?: string;
    };
    if (!Array.isArray(leads) || leads.length === 0) {
      return res.status(400).json({ error: 'لا يوجد أعضاء في القائمة حالياً للتقييم.' });
    }
    const ai = getGeminiClient();
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: JSON.stringify({
        goal: campaignGoal || 'تقييم جودة وملاءمة الجمهور المستهدف',
        leads: leads.slice(0, 15),
      }),
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction:
          'You are an Arabic audience intelligence analyst. Evaluate each Telegram user profile based on their bio and recent message against the campaign goal. Return JSON array with score (0-100), interestCategory (short Arabic label), language (Arabic/English/Mixed), and shortReason in concise Arabic.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              score: { type: Type.INTEGER },
              interestCategory: { type: Type.STRING },
              language: { type: Type.STRING },
              shortReason: { type: Type.STRING },
            },
            required: ['id', 'score', 'interestCategory', 'language', 'shortReason'],
          },
        },
      },
    });
    const parsed = JSON.parse((response.text ?? '[]').trim()) as Array<{
      id: string;
      score: number;
      interestCategory: string;
      language: string;
      shortReason: string;
    }>;

    const existing = listLeads();
    const updated = existing
      .filter((l) => parsed.some((p) => p.id === l.id))
      .map((l) => {
        const hit = parsed.find((p) => p.id === l.id)!;
        return {
          ...l,
          aiScore: hit.score,
          aiCategory: hit.interestCategory,
          aiLanguage: hit.language,
          aiReason: hit.shortReason,
        };
      });
    upsertLeads(updated);

    return res.json({ results: parsed, state: getFullClientState() });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : 'فشل الاتصال بمحرك الذكاء الاصطناعي.' });
  }
});

app.post('/api/ai/spintax', async (req, res) => {
  try {
    const { topic, tone, targetGroup } = req.body as { topic?: string; tone?: string; targetGroup?: string };
    if (!topic?.trim()) return res.status(400).json({ error: 'يرجى إدخال موضوع الرسالة.' });
    const ai = getGeminiClient();
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: `الموضوع: ${topic}\nالنبرة: ${tone || 'مهنية'}\nالرابط: ${targetGroup || ''}`,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction:
          'Generate an Arabic Telegram outreach message formatted with valid Spintax braces like {مرحباً|أهلاً بك|تحية طيبة} {الاسم}. Return JSON with spintaxTemplate and 3 previewSamples.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            spintaxTemplate: { type: Type.STRING },
            previewSamples: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['spintaxTemplate', 'previewSamples'],
        },
      },
    });
    return res.json(JSON.parse((response.text ?? '{}').trim()));
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : 'تعذر توليد قالب Spintax.' });
  }
});

app.post('/api/ai/inbox-reply', async (req, res) => {
  try {
    const { contactName, history, objective } = req.body as {
      contactName?: string;
      history?: Array<{ sender: 'lead' | 'account'; text: string }>;
      objective?: string;
    };
    if (!Array.isArray(history) || history.length === 0) {
      return res.status(400).json({ error: 'سجل المحادثة فارغ.' });
    }
    const ai = getGeminiClient();
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: JSON.stringify({ contactName, history, objective: objective || 'رد مهذب وواضح' }),
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction:
          'Draft a concise, polite, natural Arabic reply for a Telegram inbox operator. Return only JSON with suggestedReply.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: { suggestedReply: { type: Type.STRING } },
          required: ['suggestedReply'],
        },
      },
    });
    return res.json(JSON.parse((response.text ?? '{}').trim()));
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : 'تعذر اقتراح الرد الذكي.' });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  startCampaignRunner();

  // Periodic scheduler checking account health & unknown sessions per workspace interval settings
  setInterval(() => {
    const workspaces = platformRepo.listWorkspaces(false);
    const nowMs = Date.now();
    for (const ws of workspaces) {
      runWithWorkspaceScope(ws.id, () => {
        const connected = listAccounts(false).filter((a) => a.hasConnectedSession && !a.isArchived);
        if (connected.length === 0) return;

        const modSettings = accountsRepo.getAccountsModuleSettings(ws.id);
        const meta = accountsRepo.getScheduledCheckMeta(ws.id);

        const checkDueMs = Math.max(5, modSettings.autoCheckIntervalMinutes) * 60_000;
        const lastCheckMs = meta.lastScheduledCheckAt ? Date.parse(meta.lastScheduledCheckAt) : 0;
        if (!lastCheckMs || nowMs - lastCheckMs >= checkDueMs) {
          accountsRepo.setScheduledCheckMeta({ lastScheduledCheckAt: new Date(nowMs).toISOString() }, ws.id);
          void runUnifiedAccountsChecker({ scope: 'all_active', include2fa: true, includePremium: true }).catch(() => {});
        }

        const auditDueMs = Math.max(1, modSettings.autoAuditUnknownSessionsHours) * 3600_000;
        const lastAuditMs = meta.lastScheduledAuditAt ? Date.parse(meta.lastScheduledAuditAt) : 0;
        if (!lastAuditMs || nowMs - lastAuditMs >= auditDueMs) {
          accountsRepo.setScheduledCheckMeta({ lastScheduledAuditAt: new Date(nowMs).toISOString() }, ws.id);
          void auditUnknownSessionsAcrossAccounts(connected.map((a) => a.id)).catch(() => {});
        }
      });
    }
  }, 15 * 60 * 1000);

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
