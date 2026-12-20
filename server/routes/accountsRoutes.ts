import crypto from 'crypto';
import { Router } from 'express';
import { GoogleGenAI, Type } from '@google/genai';
import {
  accountsRepo,
  appendLogEntry,
  emitSseEvent,
  getAccountById,
  getFullClientState,
  listAccounts,
  listLogs,
  listProxies,
  platformRepo,
  updateAccountCustomWindowJson,
  upsertAccount,
} from '../db';
import { cancelJanitor, getJanitorStatus, pauseJanitor, startAccountJanitor } from '../accountJanitor';
import { enforceSensitivePermission, type PlatformRequest } from './platformRoutes';
import {
  auditUnknownSessionsAcrossAccounts,
  autoDistributeHealthyProxies,
  checkTelegramLinksBatch,
  deleteAccountProfilePhoto,
  exportEncryptedAccountsBackup,
  exportSessionsZipArchive,
  exportStringSessionsText,
  fetchAccountCardDetails,
  importAccountsArchive,
  listAccountProfilePhotos,
  manageAccountWarmingLink,
  pollQrCodeLogin,
  replaceDeadProxyForAccount,
  restoreEncryptedAccountsBackup,
  rollbackAccountProfile,
  runBatchAccountImport,
  runBulkOperations,
  runBulkTelegramActions,
  runUnifiedAccountsChecker,
  scheduleReAuthSession,
  startQrCodeLogin,
  terminateOtherSessionsOrHash,
  updateAccount2faAction,
  updateAccountFullProfile,
  updateAccountPrivacyRules,
  uploadAccountProfilePhotos,
  verifyPreLoginProxyGate,
} from '../telegramAccountsService';
import { convertSessionInputToGramJs, sanitizeCsvCell } from '../../src/engine/omniLogic';
import { computeAccountsAnalyticsSummary } from '../../src/engine/accountVaultLogic';
import { runRealPhoneCheck } from '../telegramService';
import type {
  AccountPrivacySettings,
  AccountProfileTemplate,
  AccountRole,
  AccountSectionSensitiveKey,
  AccountsModuleSettings,
  RoleEligibilityMatrix,
  SessionFormat,
  WarmingPlanType,
} from '../../src/types/omni';

const FALLBACK_NAMES_MALE = [
  ['سعد', 'القحطاني'],
  ['خالد', 'العتيبي'],
  ['فيصل', 'الدوسري'],
  ['طارق', 'المنصور'],
  ['عمر', 'الشمري'],
];
const FALLBACK_NAMES_FEMALE = [
  ['نورة', 'السبيعي'],
  ['سارة', 'الحربي'],
  ['ريم', 'الزهراني'],
  ['لمى', 'الغامدي'],
  ['دانة', 'الرشيد'],
];
const FALLBACK_BIOS = [
  'مهتم بالتقنية والتجارة الإلكترونية وريادة الأعمال',
  'استشارات رقمية وتطوير حلول الأعمال الحديثة',
  'شغوف بالتسويق الرقمي وصناعة المحتوى المفيد',
  'متابع لأسواق التقنية والابتكار في الشرق الأوسط',
];

export function createAccountsHubRouter(): Router {
  const router = Router();

  // QR Code Login
  router.post('/qr/start', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        apiKeyId?: string;
        proxyId?: string | null;
        autoAssignProxy?: boolean;
        fingerprintId?: number | null;
        residentialProxyMode?: boolean;
        poolId?: string | null;
        role?: AccountRole;
        tags?: string[];
      };
      const result = await startQrCodeLogin(body);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر توليد رمز QR.' });
    }
  });

  router.post('/qr/poll', async (req, res) => {
    try {
      const { qrSessionId, password } = (req.body || {}) as { qrSessionId?: string; password?: string };
      if (!qrSessionId) return res.status(400).json({ error: 'معرف جلسة QR مفقود.' });
      const result = await pollQrCodeLogin({ qrSessionId, password });
      res.json({
        ...result,
        state: result.status === 'authorized' ? getFullClientState() : undefined,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل التحقق من حالة QR.' });
    }
  });

  // Pre-Login Proxy Gate Check
  router.post('/proxy-gate-check', async (req, res) => {
    try {
      const { proxyId, residentialProxyMode } = (req.body || {}) as {
        proxyId?: string | null;
        residentialProxyMode?: boolean;
      };
      await verifyPreLoginProxyGate(proxyId || null, Boolean(residentialProxyMode));
      res.json({ ok: true, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل فحص البروكسي.' });
    }
  });

  // Batch Multi-Account Import
  router.post('/batch-import', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        rawPayload?: string;
        apiKeyId?: string;
        fingerprintId?: number | null;
        proxyId?: string | null;
        autoAssignProxies?: boolean;
        residentialProxyMode?: boolean;
        poolId?: string | null;
        folderId?: number;
        tags?: string[];
        role?: AccountRole;
        autoWarm?: boolean;
        validateViaTelegram?: boolean;
      };
      if (!body.rawPayload?.trim()) {
        return res.status(400).json({ error: 'يرجى إدخال أو رفع بيانات الحسابات أولاً.' });
      }
      const report = await runBatchAccountImport({
        rawPayload: body.rawPayload,
        apiKeyId: body.apiKeyId,
        fingerprintId: body.fingerprintId,
        proxyId: body.proxyId,
        autoAssignProxies: body.autoAssignProxies,
        residentialProxyMode: body.residentialProxyMode,
        poolId: body.poolId,
        folderId: body.folderId,
        tags: body.tags,
        role: body.role,
        autoWarm: body.autoWarm,
        validateViaTelegram: body.validateViaTelegram,
      });
      res.json({ report, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر الاستيراد الجماعي.' });
    }
  });

  // Detailed 8-Tab Account Card
  router.get('/accounts/:id/card-details', async (req, res) => {
    try {
      const details = await fetchAccountCardDetails(req.params.id);
      res.json(details);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'تعذر جلب تفاصيل البطاقة.' });
    }
  });

  // 2FA Vault Reveal (Strict RBAC + Audit)
  router.get('/accounts/:id/2fa-secret', (req, res) => {
    if (!enforceSensitivePermission(req, res, 'view_2fa_secrets', 'account_2fa', req.params.id)) return;
    const acc = getAccountById(req.params.id, false);
    if (!acc) return res.status(404).json({ error: 'الحساب غير موجود.' });
    const password = accountsRepo.getStoredAccount2faPassword(acc.id);
    if (!password) {
      return res.status(404).json({ error: 'لا توجد كلمة مرور 2FA مخزنة في الخزينة لهذا الحساب.' });
    }
    res.json({ accountId: acc.id, phone: acc.phone, password });
  });

  // 2FA Set / Change / Remove / Recovery Email
  router.post('/accounts/:id/2fa', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        mode?: 'set' | 'change' | 'remove' | 'recovery_email';
        currentPassword?: string;
        newPassword?: string;
        hint?: string;
        recoveryEmail?: string;
      };
      const result = await updateAccount2faAction({
        accountId: req.params.id,
        mode: body.mode || 'set',
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
        hint: body.hint,
        recoveryEmail: body.recoveryEmail,
      });
      res.json({ ...result, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل تحديث إعدادات 2FA.' });
    }
  });

  // Active Sessions Terminate & Re-Auth
  router.post('/accounts/:id/sessions/terminate-others', async (req, res) => {
    try {
      const { sessionHash } = (req.body || {}) as { sessionHash?: string };
      const result = await terminateOtherSessionsOrHash(req.params.id, sessionHash);
      res.json({ ...result, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر إنهاء الجلسة.' });
    }
  });

  router.post('/accounts/:id/reauth', async (req, res) => {
    try {
      const { delayMinutes } = (req.body || {}) as { delayMinutes?: number };
      const result = await scheduleReAuthSession(req.params.id, Number(delayMinutes) || 12);
      res.json({ ...result, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر بدء إعادة التوثيق.' });
    }
  });

  // Unknown Sessions Audit + Alert Resolution
  router.post('/audit-unknown-sessions', async (req, res) => {
    try {
      const { accountIds, delayMs } = (req.body || {}) as { accountIds?: string[]; delayMs?: number };
      const result = await auditUnknownSessionsAcrossAccounts(accountIds, delayMs);
      res.json({ ...result, state: getFullClientState() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'فشل تدقيق الجلسات المجهولة.' });
    }
  });

  router.post('/alerts/:id/resolve', async (req, res) => {
    try {
      const { action, accountId, sessionHash } = (req.body || {}) as {
        action?: 'confirm' | 'terminate' | 'dismiss';
        accountId?: string;
        sessionHash?: string | null;
      };
      if (action === 'terminate' && accountId) {
        await terminateOtherSessionsOrHash(accountId, sessionHash || undefined);
        accountsRepo.resolveSecurityAlert(req.params.id, 'terminated');
      } else if (action === 'confirm') {
        if (accountId) {
          const acc = getAccountById(accountId, false);
          if (acc) upsertAccount({ ...acc, unknownSessionsCount: 0 });
        }
        accountsRepo.resolveSecurityAlert(req.params.id, 'confirmed');
      } else {
        accountsRepo.resolveSecurityAlert(req.params.id, 'dismissed');
      }
      res.json({ ok: true, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر معالجة التنبيه.' });
    }
  });

  // Privacy Single & Bulk
  router.post('/accounts/:id/privacy', async (req, res) => {
    try {
      const privacy = (req.body || {}) as Partial<AccountPrivacySettings>;
      const updated = await updateAccountPrivacyRules(req.params.id, privacy);
      res.json({ privacy: updated, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تحديث الخصوصية.' });
    }
  });

  router.post('/bulk-privacy', async (req, res) => {
    try {
      const { accountIds, privacy } = (req.body || {}) as {
        accountIds?: string[];
        privacy?: Partial<AccountPrivacySettings>;
      };
      if (!Array.isArray(accountIds) || accountIds.length === 0) {
        return res.status(400).json({ error: 'اختر حساباً واحداً على الأقل.' });
      }
      const results: Array<{ accountId: string; ok: boolean; error?: string }> = [];
      for (const id of accountIds.slice(0, 30)) {
        try {
          await updateAccountPrivacyRules(id, privacy || {});
          results.push({ accountId: id, ok: true });
        } catch (err) {
          results.push({ accountId: id, ok: false, error: err instanceof Error ? err.message : 'خطأ' });
        }
      }
      res.json({ results, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل تحديث الخصوصية الجماعي.' });
    }
  });

  // Profile Studio Full Single & Bulk + AI Generator + Templates
  router.post('/accounts/:id/profile-full', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        firstName?: string;
        lastName?: string;
        username?: string;
        bio?: string;
        birthdate?: string | null;
        personalChannel?: string | null;
        avatarBase64?: string | null;
        removeAllAvatars?: boolean;
      };
      const account = await updateAccountFullProfile({ accountId: req.params.id, ...body });
      res.json({ account, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تحديث الملف الشخصي.' });
    }
  });

  router.post('/bulk-profile', async (req, res) => {
    try {
      const { accountIds, firstName, lastName, bio, birthdate, personalChannel, useRandomFromTemplates } =
        (req.body || {}) as {
          accountIds?: string[];
          firstName?: string;
          lastName?: string;
          bio?: string;
          birthdate?: string;
          personalChannel?: string;
          useRandomFromTemplates?: boolean;
        };
      if (!Array.isArray(accountIds) || accountIds.length === 0) {
        return res.status(400).json({ error: 'اختر حساباً واحداً على الأقل.' });
      }
      const templates = accountsRepo.listProfileTemplates();
      const allFirsts = templates.flatMap((t) => t.firstNames);
      const allLasts = templates.flatMap((t) => t.lastNames);
      const allBios = templates.flatMap((t) => t.bioTemplates);

      const results: Array<{ accountId: string; ok: boolean; error?: string }> = [];
      for (let i = 0; i < Math.min(25, accountIds.length); i++) {
        const id = accountIds[i];
        try {
          const pickedFirst = useRandomFromTemplates && allFirsts.length > 0
            ? allFirsts[i % allFirsts.length]
            : firstName;
          const pickedLast = useRandomFromTemplates && allLasts.length > 0
            ? allLasts[(i * 3) % allLasts.length]
            : lastName;
          const pickedBio = useRandomFromTemplates && allBios.length > 0
            ? allBios[i % allBios.length]
            : bio;

          await updateAccountFullProfile({
            accountId: id,
            firstName: pickedFirst,
            lastName: pickedLast,
            bio: pickedBio,
            birthdate,
            personalChannel,
          });
          results.push({ accountId: id, ok: true });
        } catch (err) {
          results.push({ accountId: id, ok: false, error: err instanceof Error ? err.message : 'فشل' });
        }
      }
      res.json({ results, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل التطبيق الجماعي للملف الشخصي.' });
    }
  });

  router.post('/ai-generate-profile', async (req, res) => {
    const { niche, gender, language } = (req.body || {}) as {
      niche?: string;
      gender?: 'male' | 'female' | 'any';
      language?: 'ar' | 'en';
    };
    const apiKey = process.env.GEMINI_API_KEY;
    if (apiKey) {
      try {
        const ai = new GoogleGenAI({ apiKey, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
        const aiPromise = ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: `Generate a realistic Telegram user profile. Niche: ${niche || 'Business & Tech'}, Gender: ${gender || 'any'}, Language: ${language || 'ar'}. Bio MUST be <= 65 chars.`,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                firstName: { type: Type.STRING },
                lastName: { type: Type.STRING },
                bio: { type: Type.STRING },
                usernameSuggestion: { type: Type.STRING },
                avatarConcept: { type: Type.STRING },
              },
              required: ['firstName', 'lastName', 'bio', 'usernameSuggestion', 'avatarConcept'],
            },
          },
        });
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('AI timeout')), 4500)
        );
        const response = await Promise.race([aiPromise, timeoutPromise]);
        const data = JSON.parse((response.text ?? '{}').trim()) as Record<string, string>;
        if (data.firstName) {
          return res.json({ source: 'ai', ...data });
        }
      } catch {
        // graceful fallback to built-in persona pool below
      }
    }

    const pool = gender === 'female' ? FALLBACK_NAMES_FEMALE : FALLBACK_NAMES_MALE;
    const idx = Math.floor(Math.random() * pool.length);
    const [firstName, lastName] = pool[idx];
    const bio = FALLBACK_BIOS[idx % FALLBACK_BIOS.length].slice(0, 68);
    const suffix = Math.floor(100 + Math.random() * 899);
    res.json({
      source: 'template',
      firstName,
      lastName,
      bio: niche ? `${niche.slice(0, 32)} · ${bio}`.slice(0, 68) : bio,
      usernameSuggestion: `tele_${suffix}_${idx + 1}`,
      avatarConcept: 'صورة شخصية احترافية هادئة بخلفية مكتبية نظيفة',
    });
  });

  router.post('/profile-templates', (req, res) => {
    const body = (req.body || {}) as Partial<AccountProfileTemplate>;
    if (!body.name?.trim()) return res.status(400).json({ error: 'اسم القالب مطلوب.' });
    const tpl = accountsRepo.createProfileTemplate({
      name: body.name,
      kind: body.kind || 'full_persona',
      firstNames: Array.isArray(body.firstNames) ? body.firstNames : [],
      lastNames: Array.isArray(body.lastNames) ? body.lastNames : [],
      bioTemplates: Array.isArray(body.bioTemplates) ? body.bioTemplates : [],
      gender: body.gender || 'any',
    });
    res.json({ template: tpl, state: getFullClientState() });
  });

  router.delete('/profile-templates/:id', (req, res) => {
    accountsRepo.deleteProfileTemplate(req.params.id);
    res.json({ state: getFullClientState() });
  });

  // Checker (Accounts + Links + Phones + History)
  router.post('/checker/run', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        scope?: 'selected' | 'pool' | 'all_active';
        accountIds?: string[];
        poolId?: string;
        includePremium?: boolean;
        includeChatsCount?: boolean;
        includeChannelsCount?: boolean;
        include2fa?: boolean;
      };
      const report = await runUnifiedAccountsChecker({
        scope: body.scope || 'all_active',
        accountIds: body.accountIds,
        poolId: body.poolId,
        includePremium: body.includePremium,
        includeChatsCount: body.includeChatsCount,
        includeChannelsCount: body.includeChannelsCount,
        include2fa: body.include2fa,
      });
      res.json({ ...report, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل تشغيل الفاحص الموحد.' });
    }
  });

  router.get('/checker/reports', (_req, res) => {
    res.json({ reports: accountsRepo.listCheckReports() });
  });

  router.post('/checker/links', async (req, res) => {
    try {
      const { accountId, links } = (req.body || {}) as { accountId?: string; links?: string[] };
      if (!accountId || !Array.isArray(links) || links.length === 0) {
        return res.status(400).json({ error: 'اختر حساباً متصلاً وأدخل رابطاً واحداً على الأقل.' });
      }
      const results = await checkTelegramLinksBatch(accountId, links);
      res.json({ results });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر فحص الروابط.' });
    }
  });

  router.post('/checker/phones', async (req, res) => {
    try {
      const { accountId, phones } = (req.body || {}) as { accountId?: string; phones?: string[] };
      if (!accountId || !Array.isArray(phones) || phones.length === 0) {
        return res.status(400).json({ error: 'اختر حساباً متصلاً وأدخل قائمة أرقام الهواتف.' });
      }
      const result = await runRealPhoneCheck(accountId, phones);
      res.json({ ...result, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر فحص أرقام الهواتف.' });
    }
  });

  // Proxies Distribution & Residential Mode
  router.post('/auto-distribute-proxies', (req, res) => {
    try {
      const { accountIds } = (req.body || {}) as { accountIds?: string[] };
      const summary = autoDistributeHealthyProxies(accountIds);
      res.json({ ...summary, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر التوزيع التلقائي للبروكسيات.' });
    }
  });

  router.post('/accounts/:id/residential-mode', (req, res) => {
    const acc = getAccountById(req.params.id, false);
    if (!acc) return res.status(404).json({ error: 'الحساب غير موجود.' });
    const { enabled } = (req.body || {}) as { enabled?: boolean };
    upsertAccount({ ...acc, residentialProxyMode: Boolean(enabled) });
    res.json({ state: getFullClientState() });
  });

  // Pools, Tags, Roles & Eligibility Matrix
  router.post('/pools', (req, res) => {
    const { name, description, campaignTag, color } = (req.body || {}) as {
      name?: string;
      description?: string;
      campaignTag?: string;
      color?: string;
    };
    if (!name?.trim()) return res.status(400).json({ error: 'اسم المجمع مطلوب.' });
    const pool = accountsRepo.createPool({ name, description, campaignTag, color });
    res.json({ pool, state: getFullClientState() });
  });

  router.delete('/pools/:id', (req, res) => {
    accountsRepo.deletePool(req.params.id);
    res.json({ state: getFullClientState() });
  });

  router.post('/pools/assign', (req, res) => {
    const { accountIds, poolId } = (req.body || {}) as { accountIds?: string[]; poolId?: string | null };
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return res.status(400).json({ error: 'حدد حساباً واحداً على الأقل.' });
    }
    const updatedCount = accountsRepo.assignPoolToAccounts(accountIds, poolId || null);
    res.json({ updatedCount, state: getFullClientState() });
  });

  router.post('/tags', (req, res) => {
    const { accountIds, mode, tags } = (req.body || {}) as {
      accountIds?: string[];
      mode?: 'set' | 'add' | 'remove';
      tags?: string[];
    };
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return res.status(400).json({ error: 'حدد حساباً واحداً على الأقل.' });
    }
    const updatedCount = accountsRepo.updateAccountTags(accountIds, mode || 'add', tags || []);
    res.json({ updatedCount, state: getFullClientState() });
  });

  router.post('/roles', (req, res) => {
    const { accountIds, role } = (req.body || {}) as { accountIds?: string[]; role?: AccountRole };
    if (!Array.isArray(accountIds) || accountIds.length === 0 || !role) {
      return res.status(400).json({ error: 'حدد الحسابات والدور المطلوب.' });
    }
    const updatedCount = accountsRepo.updateAccountRole(accountIds, role);
    res.json({ updatedCount, state: getFullClientState() });
  });

  router.post('/role-matrix', (req, res) => {
    const { matrix } = (req.body || {}) as { matrix?: RoleEligibilityMatrix };
    if (!matrix) return res.status(400).json({ error: 'بيانات المصفوفة مفقودة.' });
    const saved = accountsRepo.saveRoleMatrix(matrix);
    res.json({ matrix: saved, state: getFullClientState() });
  });

  // Saved Views
  router.post('/views', (req, res) => {
    const { name, filtersJson, visibleColumnsJson, sortBy, sortDir } = (req.body || {}) as {
      name?: string;
      filtersJson?: string;
      visibleColumnsJson?: string;
      sortBy?: string;
      sortDir?: 'asc' | 'desc';
    };
    if (!name?.trim()) return res.status(400).json({ error: 'اسم العرض المحفوظ مطلوب.' });
    const view = accountsRepo.saveView({
      name,
      filtersJson: filtersJson || '{}',
      visibleColumnsJson: visibleColumnsJson || '[]',
      sortBy: sortBy || 'joinedPanelAt',
      sortDir: sortDir === 'asc' ? 'asc' : 'desc',
    });
    res.json({ view, state: getFullClientState() });
  });

  router.delete('/views/:id', (req, res) => {
    accountsRepo.deleteSavedView(req.params.id);
    res.json({ state: getFullClientState() });
  });

  // Bulk Operations + Bulk Telegram Actions
  router.post('/bulk-operations', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        accountIds?: string[];
        operation?: Parameters<typeof runBulkOperations>[0]['operation'];
        proxyId?: string | null;
        poolId?: string | null;
        role?: AccountRole;
        tags?: string[];
      };
      if (!Array.isArray(body.accountIds) || body.accountIds.length === 0 || !body.operation) {
        return res.status(400).json({ error: 'حدد الحسابات والعملية المطلوبة.' });
      }
      if (body.operation === 'delete') {
        if (!enforceSensitivePermission(req, res, 'delete_accounts', 'account', body.accountIds.join(','))) return;
      }
      const results = await runBulkOperations({
        accountIds: body.accountIds,
        operation: body.operation,
        proxyId: body.proxyId,
        poolId: body.poolId,
        role: body.role,
        tags: body.tags,
      });
      res.json({ results, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل تنفيذ العملية الجماعية.' });
    }
  });

  router.post('/telegram-actions', async (req, res) => {
    try {
      const body = (req.body || {}) as Parameters<typeof runBulkTelegramActions>[0];
      if (!Array.isArray(body.accountIds) || body.accountIds.length === 0 || !body.action) {
        return res.status(400).json({ error: 'حدد الحسابات وإجراء تيليغرام المطلوب.' });
      }
      const results = await runBulkTelegramActions(body);
      res.json({ results, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل تنفيذ إجراءات تيليغرام.' });
    }
  });

  // Bidirectional Session Converter + Bulk Data Editor + Structured Export
  router.post('/convert-batch', (req, res) => {
    if (!enforceSensitivePermission(req, res, 'export_sessions', 'account_convert', 'batch')) return;
    try {
      const { accountIds, targetFormat, rawInput, sourceFormat } = (req.body || {}) as {
        accountIds?: string[];
        targetFormat?: SessionFormat;
        rawInput?: string;
        sourceFormat?: SessionFormat;
      };
      const out: Array<{
        phone: string;
        displayName: string;
        sourceFormat: string;
        targetFormat: string;
        convertedPayload: string;
        twoFaPreserved: boolean;
        twoFaPassword?: string;
      }> = [];

      if (rawInput?.trim()) {
        const resConv = convertSessionInputToGramJs(rawInput, sourceFormat || 'Telethon');
        out.push({
          phone: 'Manual Input',
          displayName: 'جلسة محولة يدوياً',
          sourceFormat: resConv.detectedFormat,
          targetFormat: targetFormat || 'StringSession',
          convertedPayload: resConv.sessionString,
          twoFaPreserved: false,
        });
      } else if (Array.isArray(accountIds)) {
        for (const id of accountIds.slice(0, 50)) {
          const acc = getAccountById(id, true);
          if (!acc?.sessionString) continue;
          const pwd = accountsRepo.getStoredAccount2faPassword(acc.id);
          const payloadObj = {
            id: acc.id,
            phone: acc.phone,
            username: acc.username,
            format: targetFormat || 'StringSession',
            sessionString: acc.sessionString,
            twoFaEnabled: acc.has2FA,
            twoFaPassword: pwd || undefined,
            deviceFingerprint: acc.fingerprint,
          };
          out.push({
            phone: acc.phone,
            displayName: acc.displayName,
            sourceFormat: acc.sessionFormat,
            targetFormat: targetFormat || 'StringSession',
            convertedPayload:
              targetFormat === 'JSON' || targetFormat === 'TData'
                ? JSON.stringify(payloadObj, null, 2)
                : acc.sessionString,
            twoFaPreserved: Boolean(pwd),
            twoFaPassword: pwd || undefined,
          });
        }
      }

      if (out.length === 0) {
        return res.status(400).json({ error: 'لا توجد جلسات صالحة للتحويل.' });
      }
      res.json({ items: out });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تحويل الجلسات.' });
    }
  });

  router.post('/bulk-data-edit', (req, res) => {
    const { accountIds, dailyAddsCap, dailyDmsCap, dailyJoinsCap, role, poolId, folderId } =
      (req.body || {}) as {
        accountIds?: string[];
        dailyAddsCap?: number;
        dailyDmsCap?: number;
        dailyJoinsCap?: number;
        role?: AccountRole;
        poolId?: string | null;
        folderId?: number;
      };
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return res.status(400).json({ error: 'اختر حساباً واحداً على الأقل.' });
    }
    let updated = 0;
    for (const id of accountIds) {
      const acc = getAccountById(id, false);
      if (!acc) continue;
      upsertAccount({
        ...acc,
        dailyAddsCap: dailyAddsCap !== undefined ? Math.max(1, Math.min(200, Number(dailyAddsCap))) : acc.dailyAddsCap,
        dailyDmsCap: dailyDmsCap !== undefined ? Math.max(1, Math.min(200, Number(dailyDmsCap))) : acc.dailyDmsCap,
        dailyJoinsCap: dailyJoinsCap !== undefined ? Math.max(1, Math.min(100, Number(dailyJoinsCap))) : acc.dailyJoinsCap,
        role: role ?? acc.role,
        poolId: poolId !== undefined ? poolId : acc.poolId,
        folderId: folderId !== undefined ? Number(folderId) : acc.folderId,
      });
      updated += 1;
    }
    appendLogEntry('System', 'BulkEditor', `تعديل جماعي لبيانات ${updated} حساب`, 'info');
    res.json({ updated, state: getFullClientState() });
  });

  router.post('/export-structured', (req, res) => {
    if (!enforceSensitivePermission(req, res, 'bulk_export', 'accounts', 'structured-export')) return;
    const { accountIds, format } = (req.body || {}) as { accountIds?: string[]; format?: 'csv' | 'json' };
    const all = listAccounts(false);
    const rows =
      Array.isArray(accountIds) && accountIds.length > 0
        ? all.filter((a) => accountIds.includes(a.id))
        : all;

    if (format === 'json') {
      return res.json({
        filename: `accounts-export-${new Date().toISOString().slice(0, 10)}.json`,
        mime: 'application/json',
        content: JSON.stringify(rows, null, 2),
      });
    }

    const headers = [
      'id',
      'phone',
      'displayName',
      'username',
      'state',
      'role',
      'poolId',
      'healthScore',
      'riskScore',
      'sessionAgeDays',
      'isPremium',
      'has2FA',
    ];
    const csvLines = [
      headers.join(','),
      ...rows.map((r) =>
        [
          r.id,
          r.phone,
          r.displayName,
          r.username,
          r.state,
          r.role || 'worker',
          r.poolId || '',
          r.healthScore ?? r.trustScore,
          r.riskScore ?? 100 - (r.healthScore ?? r.trustScore),
          r.sessionAgeDays,
          r.isPremium ? 'yes' : 'no',
          r.has2FA ? 'yes' : 'no',
        ]
          .map((c) => sanitizeCsvCell(c))
          .join(',')
      ),
    ];

    res.json({
      filename: `accounts-export-${new Date().toISOString().slice(0, 10)}.csv`,
      mime: 'text/csv;charset=utf-8',
      content: csvLines.join('\n'),
    });
  });

  // Logs Export + Accounts Section Settings
  router.get('/logs/export', (_req, res) => {
    const logs = listLogs();
    const lines = [
      'id,timestamp,severity,scenario,accountPhone,actionTaken',
      ...logs.map((l) =>
        [l.id, l.timestamp, l.severity, l.scenario, l.accountPhone, l.actionTaken]
          .map((v) => sanitizeCsvCell(v))
          .join(',')
      ),
    ];
    res.json({
      filename: `accounts-logs-${new Date().toISOString().slice(0, 10)}.csv`,
      content: lines.join('\n'),
    });
  });

  router.get('/settings', (_req, res) => {
    res.json({ settings: accountsRepo.getAccountsModuleSettings() });
  });

  router.post('/settings', (req, res) => {
    const patch = (req.body || {}) as Partial<AccountsModuleSettings>;
    const saved = accountsRepo.saveAccountsModuleSettings(patch);
    appendLogEntry('System', 'AccountsSettings', 'تحديث إعدادات قسم الحسابات وقواعد الحماية', 'info');
    res.json({ settings: saved, state: getFullClientState() });
  });

  // Archive (.zip) & Folder Import
  router.post('/import-archive', async (req, res) => {
    try {
      const body = (req.body || {}) as Parameters<typeof importAccountsArchive>[0];
      const out = await importAccountsArchive(body);
      res.json({ ...out, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل استيراد الأرشيف أو المجلد.' });
    }
  });

  // Auto-replace dead proxy for an account
  router.post('/accounts/:id/replace-dead-proxy', (req, res) => {
    try {
      const out = replaceDeadProxyForAccount(req.params.id);
      res.json({ ...out, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر استبدال البروكسي المعطوب.' });
    }
  });

  // Account Photos Gallery + Duplicate Hash Detection + Profile History & Rollback
  router.get('/accounts/:id/photos', async (req, res) => {
    try {
      const out = await listAccountProfilePhotos(req.params.id);
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر جلب الصور الشخصية.' });
    }
  });

  router.post('/accounts/:id/photos', async (req, res) => {
    try {
      const { imagesBase64 } = (req.body || {}) as { imagesBase64?: string[] };
      const out = await uploadAccountProfilePhotos(req.params.id, imagesBase64 || []);
      res.json({ ...out, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر رفع الصور الشخصية.' });
    }
  });

  router.delete('/accounts/:id/photos/:photoId', async (req, res) => {
    try {
      const out = await deleteAccountProfilePhoto(req.params.id, req.params.photoId);
      res.json({ ...out, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر حذف الصورة.' });
    }
  });

  router.post('/check-duplicate-avatar', (req, res) => {
    const { imageBase64, excludeAccountId } = (req.body || {}) as {
      imageBase64?: string;
      excludeAccountId?: string;
    };
    if (!imageBase64) return res.json({ duplicateMatches: [] });
    const buf = Buffer.from(imageBase64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const matches = accountsRepo.findAccountsWithAvatarHash(hash, excludeAccountId);
    res.json({ avatarHash: hash, duplicateMatches: matches });
  });

  router.get('/accounts/:id/profile-history', (req, res) => {
    res.json({ history: accountsRepo.listProfileHistory(req.params.id) });
  });

  router.post('/accounts/:id/profile-rollback', async (req, res) => {
    try {
      const { historyId } = (req.body || {}) as { historyId?: string };
      if (!historyId) return res.status(400).json({ error: 'معرف النسخة السابقة مفقود.' });
      const account = await rollbackAccountProfile(req.params.id, historyId);
      res.json({ account, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر التراجع للملف السابق.' });
    }
  });

  // Per-account Warming Plan Link Control
  router.post('/accounts/:id/warming-plan', (req, res) => {
    try {
      const { action, planType } = (req.body || {}) as {
        action?: 'assign_plan' | 'pause' | 'resume' | 'stop';
        planType?: WarmingPlanType;
      };
      const out = manageAccountWarmingLink({
        accountId: req.params.id,
        action: action || 'assign_plan',
        planType,
      });
      res.json({ ...out, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تحديث خطة التسخين.' });
    }
  });

  // Scheduled Check / Audit Status
  router.get('/scheduled-status', (_req, res) => {
    const settings = accountsRepo.getAccountsModuleSettings();
    const meta = accountsRepo.getScheduledCheckMeta();
    res.json({
      ...meta,
      autoCheckIntervalMinutes: settings.autoCheckIntervalMinutes,
      autoAuditUnknownSessionsHours: settings.autoAuditUnknownSessionsHours,
    });
  });

  // Analytics Retention & Loss Summary
  router.get('/analytics-summary', (_req, res) => {
    const summary = computeAccountsAnalyticsSummary(listAccounts(false), listProxies(), listLogs());
    res.json({ summary });
  });

  // Sessions ZIP Bundle Export (B3: poolId + optional separate AES-256-GCM password)
  router.post('/export-sessions-zip', async (req, res) => {
    if (!enforceSensitivePermission(req, res, 'export_sessions', 'accounts', 'sessions-zip')) return;
    try {
      const { accountIds, poolId, password } = (req.body || {}) as {
        accountIds?: string[];
        poolId?: string;
        password?: string;
      };
      const archive = await exportSessionsZipArchive(accountIds, { poolId, password });
      res.json(archive);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تصدير حزمة ZIP للجلسات.' });
    }
  });

  // B3: Standalone String Sessions (.txt) Export
  router.post('/export-string-sessions', (req, res) => {
    if (!enforceSensitivePermission(req, res, 'export_sessions', 'accounts', 'string-sessions-txt')) return;
    try {
      const { accountIds, poolId } = (req.body || {}) as { accountIds?: string[]; poolId?: string };
      const out = exportStringSessionsText(accountIds, poolId);
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تصدير ملف String Sessions.' });
    }
  });

  // B6: Account Janitor Wizard Routes
  router.get('/janitor/status', (_req, res) => {
    res.json(getJanitorStatus());
  });

  router.post('/janitor/pause', (req, res) => {
    const { paused } = (req.body || {}) as { paused?: boolean };
    res.json(pauseJanitor(Boolean(paused)));
  });

  router.post('/janitor/cancel', (_req, res) => {
    res.json(cancelJanitor());
  });

  router.post('/janitor/start', async (req, res) => {
    try {
      const body = (req.body || {}) as Partial<Parameters<typeof startAccountJanitor>[0]>;
      const result = await startAccountJanitor({
        accountIds: Array.isArray(body.accountIds) ? body.accountIds : undefined,
        poolId: body.poolId ?? null,
        leaveRandomGroups: Boolean(body.leaveRandomGroups),
        keepLatestGroups: Number(body.keepLatestGroups ?? 5),
        deleteMyOldMessages: Boolean(body.deleteMyOldMessages),
        clearDmChats: Boolean(body.clearDmChats),
        deleteAutoContacts: Boolean(body.deleteAutoContacts),
        resetCorruptedSessions: Boolean(body.resetCorruptedSessions),
        clearLocalCache: Boolean(body.clearLocalCache),
        minDelaySec: Number(body.minDelaySec ?? 2),
        maxDelaySec: Number(body.maxDelaySec ?? 6),
        excludeDestinations: body.excludeDestinations !== false,
      });
      res.json({ ...result, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تشغيل منظف الحسابات.' });
    }
  });

  // B7: Per-Account Overrides (syncs custom_window_json into growth_account_meta)
  router.post('/accounts/:id/overrides', (req, res) => {
    try {
      const acc = getAccountById(req.params.id, false);
      if (!acc) return res.status(404).json({ error: 'الحساب غير موجود.' });
      const body = (req.body || {}) as { overrides?: import('../../src/types/omni').AccountOverrides | null };
      const nextOverrides = body.overrides ?? null;
      const nextCap =
        nextOverrides?.dailyAddsCapOverride && nextOverrides.dailyAddsCapOverride > 0
          ? Math.max(1, Math.min(200, Math.round(nextOverrides.dailyAddsCapOverride)))
          : acc.dailyAddsCap;
      upsertAccount({
        ...acc,
        dailyAddsCap: nextCap,
        overrides: nextOverrides,
      });

      // Sync custom_window_json into growth_account_meta (Decision #6 unified time window)
      const cw = nextOverrides?.customWindow;
      const cwJson = cw && cw.startHour && cw.endHour ? JSON.stringify(cw) : null;
      updateAccountCustomWindowJson(acc.id, cwJson);
      appendLogEntry('System', acc.phone, 'تحديث التخصيصات الفردية (Overrides) ونافذة العمل الخاصة', 'info');
      res.json({ account: getAccountById(acc.id, false), state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر حفظ التخصيصات الفردية.' });
    }
  });

  // B8: Bulk Profile Studio (Folder avatars + TXT names/bios + delay + SSE progress)
  router.post('/profiles/bulk-studio', async (req, res) => {
    try {
      const { accountIds, avatarsBase64, names, bios, delaySec } = (req.body || {}) as {
        accountIds?: string[];
        avatarsBase64?: string[];
        names?: string[];
        bios?: string[];
        delaySec?: number;
      };
      const all = listAccounts(false);
      const targets =
        Array.isArray(accountIds) && accountIds.length > 0
          ? all.filter((a) => accountIds.includes(a.id))
          : all;
      if (targets.length === 0) return res.status(400).json({ error: 'لا توجد حسابات مستهدفة.' });

      const cleanNames = Array.isArray(names) ? names.map((s) => String(s).trim()).filter(Boolean) : [];
      const cleanBios = Array.isArray(bios) ? bios.map((s) => String(s).trim()).filter(Boolean) : [];
      const cleanAvatars = Array.isArray(avatarsBase64) ? avatarsBase64.filter(Boolean) : [];
      const delayMs = Math.max(0, Math.min(30, Number(delaySec) || 0)) * 1000;

      const results: Array<{ accountId: string; phone: string; status: 'ok' | 'error'; error?: string }> = [];
      for (let i = 0; i < targets.length; i += 1) {
        const acc = targets[i];
        emitSseEvent('profile_bulk_progress', {
          index: i + 1,
          total: targets.length,
          phone: acc.phone,
          status: 'running',
        });
        try {
          const fullName = cleanNames.length > 0 ? cleanNames[i % cleanNames.length] : undefined;
          const [firstName, ...rest] = fullName ? fullName.split(/\s+/) : [];
          const lastName = rest.length > 0 ? rest.join(' ') : undefined;
          const bio = cleanBios.length > 0 ? cleanBios[i % cleanBios.length] : undefined;
          const avatarBase64 = cleanAvatars.length > 0 ? cleanAvatars[i % cleanAvatars.length] : undefined;

          if (acc.hasConnectedSession) {
            await updateAccountFullProfile({
              accountId: acc.id,
              firstName,
              lastName,
              bio,
              avatarBase64,
            });
          } else {
            upsertAccount({
              ...acc,
              displayName: fullName || acc.displayName,
              bio: bio ?? acc.bio,
              hasBio: Boolean(bio ?? acc.bio),
              hasAvatar: Boolean(avatarBase64) || acc.hasAvatar,
              lastProfileEditAt: new Date().toISOString(),
            });
          }
          results.push({ accountId: acc.id, phone: acc.phone, status: 'ok' });
          emitSseEvent('profile_bulk_progress', {
            index: i + 1,
            total: targets.length,
            phone: acc.phone,
            status: 'ok',
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'فشل تحديث البروفايل';
          results.push({ accountId: acc.id, phone: acc.phone, status: 'error', error: msg });
          emitSseEvent('profile_bulk_progress', {
            index: i + 1,
            total: targets.length,
            phone: acc.phone,
            status: 'error',
            error: msg,
          });
        }
        if (delayMs > 0 && i < targets.length - 1) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
      res.json({
        updatedCount: results.filter((r) => r.status === 'ok').length,
        total: targets.length,
        results,
        state: getFullClientState(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تنفيذ محرر البروفايل الجماعي.' });
    }
  });

  // AES-256-GCM Encrypted Accounts Backup & Restore
  router.post('/backup/encrypted-export', (req, res) => {
    if (!enforceSensitivePermission(req, res, 'bulk_export', 'accounts', 'encrypted-backup')) return;
    if (!enforceSensitivePermission(req, res, 'export_sessions', 'accounts', 'encrypted-backup-sessions')) return;
    try {
      const { passphrase } = (req.body || {}) as { passphrase?: string };
      const backup = exportEncryptedAccountsBackup(passphrase || '');
      res.json({
        filename: `ak-telehup-accounts-backup-${new Date().toISOString().slice(0, 10)}.akbackup.json`,
        backup,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر إنشاء النسخة الاحتياطية المشفرة.' });
    }
  });

  router.post('/backup/encrypted-restore', (req, res) => {
    if (!enforceSensitivePermission(req, res, 'delete_accounts', 'accounts', 'encrypted-restore')) return;
    try {
      const { envelope, passphrase } = (req.body || {}) as {
        envelope?: {
          format?: string;
          saltHex?: string;
          ivHex?: string;
          tagHex?: string;
          ciphertextBase64?: string;
        };
        passphrase?: string;
      };
      if (!envelope) return res.status(400).json({ error: 'بيانات النسخة الاحتياطية مفقودة.' });
      const result = restoreEncryptedAccountsBackup(envelope, passphrase || '');
      res.json({ ...result, state: getFullClientState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'فشل استعادة النسخة المشفرة.' });
    }
  });

  // Section-Level RBAC Permissions Matrix (2FA Secrets / Export Sessions / Bulk Export / Delete)
  const ACCOUNT_SENSITIVE_KEYS: AccountSectionSensitiveKey[] = [
    'view_2fa_secrets',
    'export_sessions',
    'bulk_export',
    'delete_accounts',
  ];

  router.get('/permissions', (req, res) => {
    const pReq = req as PlatformRequest;
    const wsId = pReq.operatorContext?.activeWorkspaceId || 'ws-default';
    const roles = platformRepo.listRoles(wsId);
    const rows = roles.map((r) => ({
      roleId: r.id,
      roleSlug: r.slug,
      roleNameAr: r.nameAr,
      isSystem: r.isSystem,
      permissions: {
        view_2fa_secrets: r.sensitivePermissions.includes('view_2fa_secrets'),
        export_sessions: r.sensitivePermissions.includes('export_sessions'),
        bulk_export: r.sensitivePermissions.includes('bulk_export'),
        delete_accounts: r.sensitivePermissions.includes('delete_accounts'),
      },
    }));
    res.json({ rows });
  });

  router.post('/permissions', (req, res) => {
    const pReq = req as PlatformRequest;
    const ctx =
      pReq.operatorContext ??
      platformRepo.resolveOperatorContext({ requestedWorkspaceId: req.header('X-Workspace-Id') || 'ws-default' });
    if (!ctx.user.isPlatformOwner && ctx.activeRoleSlug !== 'owner' && ctx.activeRoleSlug !== 'admin') {
      return res.status(403).json({ error: 'تعديل مصفوفة الصلاحيات الحساسة متاح فقط للمالك أو المدير العام.' });
    }

    const { rows } = (req.body || {}) as {
      rows?: Array<{
        roleId: string;
        permissions: Record<AccountSectionSensitiveKey, boolean>;
      }>;
    };
    if (!Array.isArray(rows)) return res.status(400).json({ error: 'بيانات الصلاحيات غير صالحة.' });

    const existingRoles = platformRepo.listRoles(ctx.activeWorkspaceId);
    for (const row of rows) {
      const target = existingRoles.find((r) => r.id === row.roleId);
      if (!target || target.slug === 'owner') continue;
      const otherSensitive = target.sensitivePermissions.filter(
        (p) => !ACCOUNT_SENSITIVE_KEYS.includes(p as AccountSectionSensitiveKey)
      );
      const nextAccountSens = ACCOUNT_SENSITIVE_KEYS.filter((k) => Boolean(row.permissions?.[k]));
      platformRepo.upsertCustomRole(ctx.activeWorkspaceId, {
        id: target.id,
        nameAr: target.nameAr,
        modulePermissions: target.modulePermissions,
        sensitivePermissions: Array.from(new Set([...otherSensitive, ...nextAccountSens])),
      });
    }

    platformRepo.appendRbacAuditEvent({
      workspaceId: ctx.activeWorkspaceId,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      actorRole: ctx.activeRoleSlug,
      action: 'accounts.permissions.update',
      targetType: 'platform_roles',
      targetId: ctx.activeWorkspaceId,
      decision: 'allow',
      details: { updatedRoles: rows.length },
    });

    res.json({ ok: true, state: getFullClientState() });
  });

  return router;
}
