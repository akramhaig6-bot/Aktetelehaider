import { Router } from 'express';
import * as XLSX from 'xlsx';
import { getFullClientState, listLeads, opsRepo, scraperRepo, upsertLeads } from '../db';
import { enforceSensitivePermission } from './platformRoutes';
import {
  cancelScrapeJob,
  pauseScrapeJob,
  resumeScrapeJob,
  runChunkedPhoneCheckWithHistory,
  startScrapeJobAsync,
  syncPublishableTargetsForAccount,
  updateLiveJobFilters,
} from '../scraperJobRunner';
import { checkInviteLinksForAccount } from '../telegramService';
import { buildBomCsv } from '../../src/engine/scraperLogic';
import type {
  AudienceLead,
  ExtractionMode,
  ScrapeExtractOptions,
  ScrapeOutputMode,
  ScrapeSortOrder,
} from '../../src/types/omni';

export function createScraperRouter(): Router {
  const router = Router();

  // ---------------- 5.0 Dashboard ----------------
  router.get('/dashboard', (_req, res) => {
    const dbs = scraperRepo.listDatabases();
    const leads = listLeads();
    const jobs = scraperRepo.listJobs(10);
    const segments = opsRepo.listSegments();
    const settings = scraperRepo.getScraperSettings();

    const sourceCounts = new Map<string, number>();
    let lastScrapedAt: string | null = null;
    for (const l of leads) {
      const src = l.sourceGroup || 'غير محدد';
      sourceCounts.set(src, (sourceCounts.get(src) ?? 0) + 1);
      if (l.scrapedAt && (!lastScrapedAt || l.scrapedAt > lastScrapedAt)) {
        lastScrapedAt = l.scrapedAt;
      }
    }
    const sourceDistribution = Array.from(sourceCounts.entries())
      .map(([source, count]) => ({
        source,
        count,
        pct: leads.length > 0 ? Math.round((count / leads.length) * 100) : 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const runningJobs = jobs.filter((j) => j.status === 'running').length;
    const phoneVerifiedCount = leads.filter((l) => l.phoneStatus === 'registered').length;
    const active7dCount = leads.filter((l) => ['online', '24h', '3d', 'week'].includes(l.lastSeen)).length;

    res.json({
      kpis: {
        totalDatabases: dbs.length,
        totalLeads: leads.length,
        activeSegments: segments.length,
        lastScrapeAt: jobs[0]?.finishedAt || jobs[0]?.createdAt || lastScrapedAt,
        phoneVerifiedPct: leads.length > 0 ? Math.round((phoneVerifiedCount / leads.length) * 100) : 0,
        active7dPct: leads.length > 0 ? Math.round((active7dCount / leads.length) * 100) : 0,
      },
      quota: {
        runningJobs,
        maxConcurrentJobs: settings.maxConcurrentJobs,
        fetchDelayMs: settings.fetchDelayMs,
        maxRetries: settings.maxRetries,
      },
      sourceDistribution,
      recentJobs: jobs,
    });
  });

  // ---------------- 5.1 & 5.7 Jobs ----------------
  router.get('/jobs', (_req, res) => {
    res.json({ jobs: scraperRepo.listJobs(50) });
  });

  router.post('/jobs', (req, res) => {
    const body = (req.body ?? {}) as {
      name?: string;
      mode?: ExtractionMode;
      targets?: string[];
      accountIds?: string[];
      timeWindow?: '72h' | '7d' | '30d' | 'all';
      targetLimit?: number;
      filters?: ScrapeExtractOptions;
      targetDbId?: string | null;
      targetDbName?: string;
      tags?: string[];
      exportFormat?: 'csv' | 'xlsx' | 'json';
      dryRun?: boolean;
      outputMode?: ScrapeOutputMode;
      sortOrder?: ScrapeSortOrder;
      autoJoin?: boolean;
      autoLeave?: boolean;
    };

    const mode = body.mode || 'public_list';
    const targets = Array.isArray(body.targets) ? body.targets.map((t) => String(t).trim()).filter(Boolean) : [];
    const accountIds = Array.isArray(body.accountIds) ? body.accountIds.map(String).filter(Boolean) : [];
    if (mode !== 'my_dialogs' && targets.length === 0) {
      return res.status(400).json({ error: 'أدخل رابطاً أو معرف مجموعة/قناة واحد على الأقل.' });
    }
    if (accountIds.length === 0) {
      return res.status(400).json({ error: 'اختر حساباً متصلاً واحداً على الأقل لتنفيذ مهمة الجمع.' });
    }

    const job = scraperRepo.createJob({
      name: body.name || `جمع ${mode}`,
      mode,
      targets,
      accountIds,
      timeWindow: body.timeWindow || 'all',
      targetLimit: Number(body.targetLimit) || 100,
      filters: body.filters || {},
      targetDbId: body.targetDbId || null,
      targetDbName: body.targetDbName || '',
      tags: Array.isArray(body.tags) ? body.tags.map((t) => String(t).trim()).filter(Boolean) : [],
      exportFormat: body.exportFormat || 'csv',
      dryRun: Boolean(body.dryRun),
      outputMode: body.outputMode || 'merged',
      sortOrder: body.sortOrder || 'default',
      autoJoin: Boolean(body.autoJoin),
      autoLeave: Boolean(body.autoLeave),
    });

    startScrapeJobAsync(job.id);
    return res.status(201).json({ job });
  });

  // C9 (Conflict #11): Live incremental batch filter update
  router.patch('/jobs/:id/filters', (req, res) => {
    const patch = (req.body?.filters ?? req.body ?? {}) as Partial<ScrapeExtractOptions>;
    const updated = updateLiveJobFilters(req.params.id, patch);
    if (!updated) return res.status(404).json({ error: 'المهمة غير موجودة.' });
    return res.json({ job: updated });
  });

  router.post('/jobs/:id/pause', (req, res) => {
    pauseScrapeJob(req.params.id);
    return res.json({ job: scraperRepo.getJobById(req.params.id) });
  });

  router.post('/jobs/:id/resume', (req, res) => {
    resumeScrapeJob(req.params.id);
    return res.json({ job: scraperRepo.getJobById(req.params.id) });
  });

  router.post('/jobs/:id/cancel', (req, res) => {
    cancelScrapeJob(req.params.id);
    return res.json({ job: scraperRepo.getJobById(req.params.id) });
  });

  router.post('/jobs/:id/retry', (req, res) => {
    const existing = scraperRepo.getJobById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'المهمة غير موجودة.' });
    scraperRepo.updateJobProgress(existing.id, { status: 'pending', errorMessage: '', errorCount: 0 });
    startScrapeJobAsync(existing.id);
    return res.json({ job: scraperRepo.getJobById(existing.id) });
  });

  router.delete('/jobs/:id', (req, res) => {
    cancelScrapeJob(req.params.id);
    scraperRepo.deleteJob(req.params.id);
    return res.json({ ok: true });
  });

  // ---------------- 5.6 Named Databases ----------------
  router.get('/databases', (_req, res) => {
    res.json({ databases: scraperRepo.listDatabases() });
  });

  router.post('/databases', (req, res) => {
    const { name, description, tags, legalBasis } = (req.body ?? {}) as {
      name?: string;
      description?: string;
      tags?: string[];
      legalBasis?: 'legitimate_interest' | 'explicit_consent';
    };
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'اسم قاعدة البيانات مطلوب.' });
    }
    const db = scraperRepo.createDatabase({ name, description, tags, legalBasis });
    return res.status(201).json({ database: db });
  });

  router.delete('/databases/:id', (req, res) => {
    const deleteLeadsToo = req.query.deleteLeads === '1';
    const result = scraperRepo.deleteDatabase(req.params.id, deleteLeadsToo);
    return res.json({ ...result, state: getFullClientState() });
  });

  router.post('/databases/merge', (req, res) => {
    const { sourceDbIds, targetName } = (req.body ?? {}) as { sourceDbIds?: string[]; targetName?: string };
    if (!Array.isArray(sourceDbIds) || sourceDbIds.length < 2 || !targetName?.trim()) {
      return res.status(400).json({ error: 'اختر قاعدتي بيانات على الأقل مع اسم للقاعدة المدمجة.' });
    }
    const db = scraperRepo.mergeDatabases(sourceDbIds, targetName.trim());
    return res.json({ database: db, state: getFullClientState() });
  });

  router.post('/databases/subtract', (req, res) => {
    const { sourceDbId, excludeDbId, targetName } = (req.body ?? {}) as {
      sourceDbId?: string;
      excludeDbId?: string;
      targetName?: string;
    };
    if (!sourceDbId || !excludeDbId || !targetName?.trim()) {
      return res.status(400).json({ error: 'حدد القاعدة الأساسية وقاعدة الاستبعاد والاسم الجديد.' });
    }
    const db = scraperRepo.subtractDatabase(sourceDbId, excludeDbId, targetName.trim());
    return res.json({ database: db, state: getFullClientState() });
  });

  router.post('/databases/split', (req, res) => {
    const { sourceDbId, by } = (req.body ?? {}) as { sourceDbId?: string; by?: 'language' | 'country' };
    if (!sourceDbId) return res.status(400).json({ error: 'حدد قاعدة البيانات المراد تقسيمها.' });
    const created = scraperRepo.splitDatabase(sourceDbId, by === 'country' ? 'country' : 'language');
    return res.json({ created, state: getFullClientState() });
  });

  router.patch('/databases/:id/feedback', (req, res) => {
    const { replyRatePct, reportRatePct } = (req.body ?? {}) as { replyRatePct?: number; reportRatePct?: number };
    scraperRepo.updateDatabaseFeedback(req.params.id, Number(replyRatePct) || 0, Number(reportRatePct) || 0);
    return res.json({ databases: scraperRepo.listDatabases() });
  });

  // ---------------- 5.3 Import / Export (CSV BOM, JSON, XLSX) ----------------
  router.get('/databases/:id/export', (req, res) => {
    const dbId = req.params.id;
    const settings = scraperRepo.getScraperSettings();
    const format = (req.query.format as string) || settings.defaultExportFormat;
    const delimiter = req.query.delimiter === ';' ? ';' : req.query.delimiter === ',' ? ',' : settings.defaultCsvDelimiter;
    const withBom = req.query.bom === '0' ? false : req.query.bom === '1' ? true : settings.defaultIncludeBom;
    const includeLinks = req.query.links === '0' ? false : req.query.links === '1' ? true : settings.defaultIncludeLinks;

    const leads = dbId === 'all' ? listLeads() : scraperRepo.getDatabaseLeads(dbId);

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="leads-${dbId}.json"`);
      return res.send(JSON.stringify(leads, null, 2));
    }

    if (format === 'xlsx') {
      const rows = leads.map((l) => {
        const handle = (l.username || '').replace(/^@+/, '');
        return {
          userId: l.userId,
          username: l.username,
          displayName: l.displayName,
          firstName: l.firstName || '',
          lastName: l.lastName || '',
          phone: l.phone || '',
          bio: l.bio,
          role: l.role || (l.isAdmin ? 'admin' : 'member'),
          lastSeen: l.lastSeen,
          sourceGroup: l.sourceGroup,
          messageCount: l.messageCount ?? 0,
          aiScore: l.aiScore ?? '',
          aiLanguage: l.aiLanguage ?? '',
          tags: (l.tags ?? []).join(', '),
          notes: l.notes ?? '',
          ...(includeLinks ? { profileLink: handle ? `https://t.me/${handle}` : '' } : {}),
        };
      });
      const kpiRows = [
        { metric: 'إجمالي السجلات', value: leads.length },
        { metric: 'بمعرّف يوزرنيم', value: leads.filter((l) => l.username.trim()).length },
        { metric: 'برقم هاتف', value: leads.filter((l) => l.phone && l.phone.trim()).length },
        { metric: 'بصورة شخصية', value: leads.filter((l) => l.hasPhoto).length },
        { metric: 'Premium', value: leads.filter((l) => l.isPremium).length },
        { metric: 'نشط خلال 7 أيام', value: leads.filter((l) => ['online', '24h', '3d', 'week'].includes(l.lastSeen)).length },
      ];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Leads');
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(kpiRows), 'KPI Summary');
      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="leads-${dbId}.xlsx"`);
      return res.send(buf);
    }

    const csv = buildBomCsv(leads, { delimiter, includeLinks, includePhone: true, withBom });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="leads-${dbId}.csv"`);
    return res.send(Buffer.from(csv, 'utf8'));
  });

  router.post('/import', (req, res) => {
    const body = (req.body ?? {}) as {
      leads?: AudienceLead[];
      mode?: 'merge' | 'replace';
      targetDbId?: string | null;
      newDbName?: string;
      tags?: string[];
    };
    const leads = Array.isArray(body.leads) ? body.leads : [];
    if (leads.length === 0) {
      return res.status(400).json({ error: 'لا توجد سجلات صالحة للاستيراد.' });
    }
    let dbId = body.targetDbId || null;
    if (!dbId && body.newDbName?.trim()) {
      const db = scraperRepo.createDatabase({
        name: body.newDbName.trim(),
        tags: body.tags || [],
        provenance: { operation: 'import', mode: body.mode || 'merge', count: leads.length },
      });
      dbId = db.id;
    }
    const tagged = leads.map((l) => ({
      ...l,
      dbId: dbId ?? l.dbId,
      tags: Array.from(new Set([...(l.tags || []), ...(body.tags || [])])),
      scrapedAt: l.scrapedAt || new Date().toISOString(),
    }));
    if (body.mode === 'replace') {
      scraperRepo.replaceDatabaseLeads(dbId, tagged);
    } else {
      upsertLeads(tagged);
    }
    return res.json({ importedCount: tagged.length, dbId, state: getFullClientState() });
  });

  router.patch('/leads/:id', (req, res) => {
    const ok = scraperRepo.updateLeadRecord(req.params.id, req.body ?? {});
    if (!ok) return res.status(404).json({ error: 'السجل غير موجود.' });
    return res.json({ ok: true, state: getFullClientState() });
  });

  router.post('/wipe-all', (req, res) => {
    if (!enforceSensitivePermission(req, res, 'delete_accounts', 'leads_wipe', 'all')) return;
    const { confirmText } = (req.body ?? {}) as { confirmText?: string };
    if (confirmText !== 'DELETE_ALL') {
      return res.status(400).json({ error: 'يرجى كتابة DELETE_ALL للتأكيد النهائي قبل مسح البيانات.' });
    }
    const result = scraperRepo.wipeAllLeads();
    return res.json({ ...result, state: getFullClientState() });
  });

  // ---------------- Filter Presets (C10 extended configJson) ----------------
  router.get('/presets', (_req, res) => res.json({ presets: scraperRepo.listPresets() }));
  router.post('/presets', (req, res) => {
    const { name, filters, configJson } = (req.body ?? {}) as {
      name?: string;
      filters?: ScrapeExtractOptions;
      configJson?: string;
    };
    if (!name?.trim()) return res.status(400).json({ error: 'اسم الإعداد المحفوظ مطلوب.' });
    const preset = scraperRepo.savePreset(name.trim(), filters || {}, undefined, configJson);
    return res.status(201).json({ preset });
  });
  router.delete('/presets/:id', (req, res) => {
    scraperRepo.deletePreset(req.params.id);
    return res.json({ ok: true });
  });

  // ---------------- C5: Private Invite Link Pre-Check ----------------
  router.post('/check-invites', async (req, res) => {
    try {
      const { accountId, targets } = (req.body ?? {}) as { accountId?: string; targets?: string[] };
      if (!accountId) return res.status(400).json({ error: 'اختر حساباً متصلاً لفحص الروابط.' });
      if (!Array.isArray(targets) || targets.length === 0) {
        return res.status(400).json({ error: 'أدخل رابط دعوة أو معرف واحد على الأقل.' });
      }
      const results = await checkInviteLinksForAccount({ accountId, targets });
      return res.json({ results });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر فحص روابط الدعوة.' });
    }
  });

  // ---------------- C12: Exports Manager ----------------
  router.get('/exports', (_req, res) => res.json({ exports: scraperRepo.listExports() }));
  router.post('/exports', (req, res) => {
    const body = (req.body ?? {}) as {
      name?: string;
      filename?: string;
      format?: 'csv' | 'xlsx' | 'json';
      sourceJobId?: string | null;
      sourceDbId?: string | null;
      leadCount?: number;
      contentText?: string;
    };
    if (!body.name?.trim() || typeof body.contentText !== 'string') {
      return res.status(400).json({ error: 'اسم الملف ومحتواه مطلوبان.' });
    }
    const fmt = body.format === 'json' ? 'json' : body.format === 'xlsx' ? 'xlsx' : 'csv';
    const record = scraperRepo.createExportRecord({
      name: body.name.trim(),
      filename: (body.filename || `${body.name.trim().replace(/\s+/g, '_')}.${fmt}`).trim(),
      format: fmt,
      sourceJobId: body.sourceJobId || null,
      sourceDbId: body.sourceDbId || null,
      leadCount: Number(body.leadCount) || 0,
      contentText: body.contentText,
    });
    return res.status(201).json({ exportRecord: record });
  });
  router.patch('/exports/:id', (req, res) => {
    const { name } = (req.body ?? {}) as { name?: string };
    if (!name?.trim()) return res.status(400).json({ error: 'الاسم الجديد مطلوب.' });
    const updated = scraperRepo.renameExport(req.params.id, name.trim());
    if (!updated) return res.status(404).json({ error: 'الملف غير موجود.' });
    return res.json({ exportRecord: updated });
  });
  router.get('/exports/:id/download', (req, res) => {
    const item = scraperRepo.getExportById(req.params.id);
    if (!item) return res.status(404).json({ error: 'الملف غير موجود.' });
    const mime =
      item.format === 'json'
        ? 'application/json; charset=utf-8'
        : 'text/csv; charset=utf-8';
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(item.filename)}"`);
    return res.send(Buffer.from(item.contentText, 'utf8'));
  });
  router.delete('/exports/:id', (req, res) => {
    scraperRepo.deleteExport(req.params.id);
    return res.json({ ok: true });
  });

  // ---------------- 5.8 Settings ----------------
  router.get('/settings', (_req, res) => res.json({ settings: scraperRepo.getScraperSettings() }));
  router.put('/settings', (req, res) => {
    const settings = scraperRepo.updateScraperSettings(req.body ?? {});
    return res.json({ settings });
  });

  // ---------------- Recipient Target Groups ----------------
  router.get('/target-groups', (_req, res) => res.json({ groups: scraperRepo.listTargetGroups() }));
  router.post('/target-groups', (req, res) => {
    const { name, description, color } = (req.body ?? {}) as { name?: string; description?: string; color?: string };
    if (!name?.trim()) return res.status(400).json({ error: 'اسم المجموعة مطلوب.' });
    return res.status(201).json({ group: scraperRepo.createTargetGroup({ name, description, color }) });
  });
  router.delete('/target-groups/:id', (req, res) => {
    scraperRepo.deleteTargetGroup(req.params.id);
    return res.json({ ok: true });
  });
  router.get('/targets', (req, res) => {
    const accountId = typeof req.query.accountId === 'string' ? req.query.accountId : undefined;
    const groupId = typeof req.query.groupId === 'string' ? req.query.groupId : undefined;
    const unclassifiedOnly = req.query.unclassified === '1';
    res.json({ targets: scraperRepo.listTargets({ accountId, groupId, unclassifiedOnly }) });
  });
  router.post('/targets/sync', async (req, res) => {
    try {
      const { accountId } = (req.body ?? {}) as { accountId?: string };
      if (!accountId) return res.status(400).json({ error: 'يرجى تحديد حساب متصل.' });
      const items = await syncPublishableTargetsForAccount(accountId);
      return res.json({ count: items.length, targets: scraperRepo.listTargets({ accountId }) });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر مزامنة حوارات الحساب.' });
    }
  });
  router.patch('/targets/:id/group', (req, res) => {
    const { groupId } = (req.body ?? {}) as { groupId?: string | null };
    scraperRepo.assignTargetGroup(req.params.id, groupId || null);
    return res.json({ ok: true });
  });

  // ---------------- Phone Check Runs (Extended History) ----------------
  router.get('/phone-checks', (_req, res) => res.json({ runs: scraperRepo.listPhoneCheckRuns(20) }));
  router.post('/phone-checks', async (req, res) => {
    try {
      const { accountId, phones, sourceLabel } = (req.body ?? {}) as {
        accountId?: string;
        phones?: string[];
        sourceLabel?: string;
      };
      if (!accountId || !Array.isArray(phones) || phones.length === 0) {
        return res.status(400).json({ error: 'يرجى اختيار حساب متصل وتوفير قائمة أرقام.' });
      }
      const run = await runChunkedPhoneCheckWithHistory(accountId, phones, sourceLabel || 'manual');
      return res.status(201).json({ run });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر فحص الأرقام.' });
    }
  });

  return router;
}
