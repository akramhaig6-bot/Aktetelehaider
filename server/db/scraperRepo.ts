import crypto from 'crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AudienceLead,
  ExtractionMode,
  PhoneCheckRunSummary,
  RecipientTarget,
  RecipientTargetGroup,
  ScrapeDatabaseSummary,
  ScrapeExportRecord,
  ScrapeExtractOptions,
  ScrapeFilterPreset,
  ScrapeJobRecord,
  ScrapeJobStatus,
  ScrapeOutputMode,
  ScrapeSortOrder,
  ScraperModuleSettings,
} from '../../src/types/omni';
import { computeDatabaseSplits, computeLeadSetDiff } from '../../src/engine/scraperLogic';

export interface ScraperRepoDeps {
  db: DatabaseSync;
  getCurrentWorkspaceId: (explicitWorkspaceId?: string) => string;
  sealSecret: (plain: string) => string;
  unsealSecret: (sealed: string) => string;
  notifyStateChanged: () => void;
  listLeads: () => AudienceLead[];
  upsertLeads: (leads: AudienceLead[]) => void;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function maskApiKey(raw: string): string {
  if (!raw) return '';
  if (raw.length <= 8) return '****';
  return `${raw.slice(0, 4)}****${raw.slice(-4)}`;
}

export function createScraperRepository(deps: ScraperRepoDeps) {
  const { db, getCurrentWorkspaceId, sealSecret, unsealSecret, notifyStateChanged, listLeads, upsertLeads } = deps;
  const ws = (explicit?: string) => getCurrentWorkspaceId(explicit);
  const uid = (prefix: string) => `${prefix}-${crypto.randomBytes(6).toString('hex')}`;

  // ---------------- Named Databases ----------------
  function listDatabases(workspaceId?: string): ScrapeDatabaseSummary[] {
    const wid = ws(workspaceId);
    const rows = db
      .prepare('SELECT * FROM scrape_databases WHERE workspace_id = ? ORDER BY updated_at DESC, created_at DESC')
      .all(wid) as Array<Record<string, unknown>>;

    const counts = db
      .prepare(
        `SELECT dbId, COUNT(*) as cnt,
          SUM(CASE WHEN phone IS NOT NULL AND length(trim(phone)) >= 7 AND (phoneStatus = 'registered' OR phoneStatus IS NULL) THEN 1 ELSE 0 END) as phoneCnt
         FROM leads WHERE workspace_id = ? AND dbId IS NOT NULL GROUP BY dbId`
      )
      .all(wid) as Array<{ dbId: string; cnt: number; phoneCnt: number }>;
    const countMap = new Map(counts.map((c) => [c.dbId, c]));

    return rows.map((r) => {
      const id = String(r.id);
      const stat = countMap.get(id);
      return {
        id,
        name: String(r.name),
        description: String(r.description ?? ''),
        tags: parseJson<string[]>(r.tags_json, []),
        legalBasis: (r.legal_basis === 'explicit_consent' ? 'explicit_consent' : 'legitimate_interest'),
        provenanceJson: String(r.provenance_json ?? '{}'),
        leadCount: Number(stat?.cnt ?? 0),
        verifiedPhonesCount: Number(stat?.phoneCnt ?? 0),
        replyRatePct: Number(r.reply_rate_pct ?? 0),
        reportRatePct: Number(r.report_rate_pct ?? 0),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      };
    });
  }

  function createDatabase(input: {
    id?: string;
    name: string;
    description?: string;
    tags?: string[];
    legalBasis?: 'legitimate_interest' | 'explicit_consent';
    provenance?: Record<string, unknown>;
  }, workspaceId?: string): ScrapeDatabaseSummary {
    const wid = ws(workspaceId);
    const id = input.id || uid('sdb');
    const tags = Array.isArray(input.tags) ? input.tags.filter(Boolean) : [];
    const legalBasis = input.legalBasis === 'explicit_consent' ? 'explicit_consent' : 'legitimate_interest';
    db.prepare(
      `INSERT INTO scrape_databases (id, workspace_id, name, description, tags_json, legal_basis, provenance_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         tags_json = excluded.tags_json,
         legal_basis = excluded.legal_basis,
         provenance_json = excluded.provenance_json,
         updated_at = datetime('now')`
    ).run(
      id,
      wid,
      input.name.trim(),
      (input.description ?? '').trim(),
      JSON.stringify(tags),
      legalBasis,
      JSON.stringify(input.provenance ?? {})
    );
    notifyStateChanged();
    return listDatabases(wid).find((d) => d.id === id)!;
  }

  function deleteDatabase(dbId: string, deleteLeadsToo = false, workspaceId?: string): { deletedLeads: number } {
    const wid = ws(workspaceId);
    let deletedLeads = 0;
    if (deleteLeadsToo) {
      const info = db.prepare('DELETE FROM leads WHERE workspace_id = ? AND dbId = ?').run(wid, dbId);
      deletedLeads = Number(info.changes ?? 0);
    } else {
      db.prepare('UPDATE leads SET dbId = NULL WHERE workspace_id = ? AND dbId = ?').run(wid, dbId);
    }
    db.prepare('DELETE FROM scrape_databases WHERE id = ? AND workspace_id = ?').run(dbId, wid);
    notifyStateChanged();
    return { deletedLeads };
  }

  function getDatabaseLeads(dbId: string): AudienceLead[] {
    return listLeads().filter((l) => l.dbId === dbId);
  }

  function mergeDatabases(sourceDbIds: string[], targetName: string, workspaceId?: string): ScrapeDatabaseSummary {
    const wid = ws(workspaceId);
    const created = createDatabase(
      {
        name: targetName,
        description: `دمج ${sourceDbIds.length} قواعد بيانات`,
        provenance: { operation: 'merge', sourceDbIds },
      },
      wid
    );
    const all = listLeads();
    const seen = new Set<string>();
    const merged: AudienceLead[] = [];
    for (const l of all) {
      if (!l.dbId || !sourceDbIds.includes(l.dbId)) continue;
      const key = l.userId || l.username.toLowerCase() || l.phone || l.id;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...l, id: `lead-${created.id}-${l.userId || uid('u')}`, dbId: created.id });
    }
    if (merged.length > 0) upsertLeads(merged);
    return listDatabases(wid).find((d) => d.id === created.id)!;
  }

  function subtractDatabase(sourceDbId: string, excludeDbId: string, targetName: string, workspaceId?: string): ScrapeDatabaseSummary {
    const wid = ws(workspaceId);
    const all = listLeads();
    const src = all.filter((l) => l.dbId === sourceDbId);
    const excl = all.filter((l) => l.dbId === excludeDbId);
    const diff = computeLeadSetDiff(src, excl);
    const created = createDatabase(
      {
        name: targetName,
        description: `طرح (${excludeDbId}) من (${sourceDbId})`,
        provenance: { operation: 'subtract', sourceDbId, excludeDbId, removedCount: src.length - diff.length },
      },
      wid
    );
    const rows = diff.map((l) => ({ ...l, id: `lead-${created.id}-${l.userId || uid('u')}`, dbId: created.id }));
    if (rows.length > 0) upsertLeads(rows);
    return listDatabases(wid).find((d) => d.id === created.id)!;
  }

  function splitDatabase(sourceDbId: string, by: 'language' | 'country', workspaceId?: string): ScrapeDatabaseSummary[] {
    const wid = ws(workspaceId);
    const sourceDb = listDatabases(wid).find((d) => d.id === sourceDbId);
    const srcLeads = sourceDbId === '__all__' ? listLeads() : listLeads().filter((l) => l.dbId === sourceDbId);
    const buckets = computeDatabaseSplits(srcLeads, by);
    const createdDbs: ScrapeDatabaseSummary[] = [];
    for (const [label, bucketLeads] of Object.entries(buckets)) {
      if (bucketLeads.length === 0) continue;
      const name = `${sourceDb?.name || 'قاعدة عامة'} — ${label}`;
      const dbRec = createDatabase(
        {
          name,
          description: `تقسيم تلقائي حسب ${by === 'language' ? 'اللغة' : 'رمز الدولة'}`,
          provenance: { operation: 'split', by, label, sourceDbId },
        },
        wid
      );
      upsertLeads(bucketLeads.map((l) => ({ ...l, id: `lead-${dbRec.id}-${l.userId || uid('u')}`, dbId: dbRec.id })));
      createdDbs.push(listDatabases(wid).find((d) => d.id === dbRec.id)!);
    }
    return createdDbs;
  }

  function updateDatabaseFeedback(dbId: string, replyRatePct: number, reportRatePct: number, workspaceId?: string): void {
    db.prepare(
      `UPDATE scrape_databases SET reply_rate_pct = ?, report_rate_pct = ?, updated_at = datetime('now')
       WHERE id = ? AND workspace_id = ?`
    ).run(Math.max(0, Math.min(100, replyRatePct)), Math.max(0, Math.min(100, reportRatePct)), dbId, ws(workspaceId));
    notifyStateChanged();
  }

  function updateLeadRecord(leadId: string, patch: {
    displayName?: string;
    firstName?: string;
    lastName?: string;
    phone?: string;
    bio?: string;
    tags?: string[];
    notes?: string;
    dbId?: string | null;
  }, workspaceId?: string): boolean {
    const wid = ws(workspaceId);
    const existing = db.prepare('SELECT id FROM leads WHERE id = ? AND workspace_id = ?').get(leadId, wid);
    if (!existing) return false;
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.displayName !== undefined) { sets.push('displayName = ?'); params.push(patch.displayName.trim()); }
    if (patch.firstName !== undefined) { sets.push('firstName = ?'); params.push(patch.firstName.trim() || null); }
    if (patch.lastName !== undefined) { sets.push('lastName = ?'); params.push(patch.lastName.trim() || null); }
    if (patch.phone !== undefined) { sets.push('phone = ?'); params.push(patch.phone.trim() || null); }
    if (patch.bio !== undefined) { sets.push('bio = ?'); params.push(patch.bio.trim()); }
    if (patch.tags !== undefined) { sets.push('tagsJson = ?'); params.push(JSON.stringify(patch.tags.filter(Boolean))); }
    if (patch.notes !== undefined) { sets.push('notes = ?'); params.push(patch.notes.trim() || null); }
    if (patch.dbId !== undefined) { sets.push('dbId = ?'); params.push(patch.dbId || null); }
    if (sets.length === 0) return true;
    params.push(leadId, wid);
    db.prepare(`UPDATE leads SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ?`).run(...params);
    notifyStateChanged();
    return true;
  }

  function wipeAllLeads(workspaceId?: string): { deletedLeads: number } {
    const wid = ws(workspaceId);
    const info = db.prepare('DELETE FROM leads WHERE workspace_id = ?').run(wid);
    notifyStateChanged();
    return { deletedLeads: Number(info.changes ?? 0) };
  }

  function replaceDatabaseLeads(dbId: string | null, newLeads: AudienceLead[], workspaceId?: string): void {
    const wid = ws(workspaceId);
    if (dbId) {
      db.prepare('DELETE FROM leads WHERE workspace_id = ? AND dbId = ?').run(wid, dbId);
    } else {
      db.prepare('DELETE FROM leads WHERE workspace_id = ?').run(wid);
    }
    if (newLeads.length > 0) upsertLeads(newLeads.map((l) => ({ ...l, dbId: dbId ?? l.dbId })));
    notifyStateChanged();
  }

  // ---------------- Scrape Jobs ----------------
  function rowToJob(r: Record<string, unknown>): ScrapeJobRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      mode: String(r.mode) as ExtractionMode,
      targets: parseJson<string[]>(r.targets_json, []),
      accountIds: parseJson<string[]>(r.account_ids_json, []),
      timeWindow: (['72h', '7d', '30d', 'all'].includes(String(r.time_window)) ? String(r.time_window) : 'all') as ScrapeJobRecord['timeWindow'],
      targetLimit: Number(r.target_limit ?? 100),
      filters: parseJson<ScrapeExtractOptions>(r.filters_json, {}),
      targetDbId: r.target_db_id ? String(r.target_db_id) : null,
      targetDbName: String(r.target_db_name ?? ''),
      tags: parseJson<string[]>(r.tags_json, []),
      exportFormat: (['csv', 'xlsx', 'json'].includes(String(r.export_format)) ? String(r.export_format) : 'csv') as ScrapeJobRecord['exportFormat'],
      dryRun: Boolean(r.dry_run),
      status: String(r.status) as ScrapeJobStatus,
      collectedCount: Number(r.collected_count ?? 0),
      excludedCount: Number(r.excluded_count ?? 0),
      duplicatedCount: Number(r.duplicated_count ?? 0),
      errorCount: Number(r.error_count ?? 0),
      currentTarget: String(r.current_target ?? ''),
      pageCapHit: Boolean(r.page_cap_hit),
      outputMode: (['separate_files', 'merged', 'merge_per_type'].includes(String(r.output_mode)) ? String(r.output_mode) : 'merged') as ScrapeOutputMode,
      sortOrder: (['default', 'active_first', 'most_messages', 'alpha'].includes(String(r.sort_order)) ? String(r.sort_order) : 'default') as ScrapeSortOrder,
      autoJoin: Boolean(r.auto_join),
      autoLeave: Boolean(r.auto_leave),
      exportId: r.export_id ? String(r.export_id) : null,
      previewSummary: r.preview_summary_json ? parseJson(r.preview_summary_json, undefined) : undefined,
      errorMessage: String(r.error_message ?? ''),
      startedAt: r.started_at ? String(r.started_at) : null,
      finishedAt: r.finished_at ? String(r.finished_at) : null,
      createdAt: String(r.created_at),
    };
  }

  function listJobs(limit = 50, workspaceId?: string): ScrapeJobRecord[] {
    const rows = db
      .prepare('SELECT * FROM scrape_jobs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(ws(workspaceId), Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map(rowToJob);
  }

  function getJobById(jobId: string, workspaceId?: string): ScrapeJobRecord | null {
    const row = db
      .prepare('SELECT * FROM scrape_jobs WHERE id = ? AND workspace_id = ?')
      .get(jobId, ws(workspaceId)) as Record<string, unknown> | undefined;
    return row ? rowToJob(row) : null;
  }

  function createJob(input: {
    name: string;
    mode: ExtractionMode;
    targets: string[];
    accountIds: string[];
    timeWindow: '72h' | '7d' | '30d' | 'all';
    targetLimit: number;
    filters: ScrapeExtractOptions;
    targetDbId?: string | null;
    targetDbName?: string;
    tags?: string[];
    exportFormat?: 'csv' | 'xlsx' | 'json';
    dryRun?: boolean;
    outputMode?: ScrapeOutputMode;
    sortOrder?: ScrapeSortOrder;
    autoJoin?: boolean;
    autoLeave?: boolean;
  }, workspaceId?: string): ScrapeJobRecord {
    const wid = ws(workspaceId);
    const id = uid('sjob');
    db.prepare(
      `INSERT INTO scrape_jobs (
        id, workspace_id, name, mode, targets_json, account_ids_json, time_window,
        target_limit, filters_json, target_db_id, target_db_name, tags_json, export_format, dry_run,
        output_mode, sort_order, auto_join, auto_leave, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
    ).run(
      id,
      wid,
      input.name.trim() || `مهمة جمع (${input.mode})`,
      input.mode,
      JSON.stringify(input.targets),
      JSON.stringify(input.accountIds),
      input.timeWindow || 'all',
      Math.max(10, Math.min(2000, Number(input.targetLimit) || 100)),
      JSON.stringify(input.filters || {}),
      input.targetDbId || null,
      (input.targetDbName || '').trim(),
      JSON.stringify(input.tags || []),
      input.exportFormat || 'csv',
      input.dryRun ? 1 : 0,
      input.outputMode || 'merged',
      input.sortOrder || 'default',
      input.autoJoin ? 1 : 0,
      input.autoLeave ? 1 : 0
    );
    notifyStateChanged();
    return getJobById(id, wid)!;
  }

  function updateJobProgress(jobId: string, patch: Partial<{
    status: ScrapeJobStatus;
    collectedCount: number;
    excludedCount: number;
    duplicatedCount: number;
    errorCount: number;
    currentTarget: string;
    pageCapHit: boolean;
    previewSummary: ScrapeJobRecord['previewSummary'];
    errorMessage: string;
    startedAt: string | null;
    finishedAt: string | null;
    targetDbId: string | null;
    exportId: string | null;
  }>, workspaceId?: string): void {
    const wid = ws(workspaceId);
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status); }
    if (patch.collectedCount !== undefined) { sets.push('collected_count = ?'); params.push(patch.collectedCount); }
    if (patch.excludedCount !== undefined) { sets.push('excluded_count = ?'); params.push(patch.excludedCount); }
    if (patch.duplicatedCount !== undefined) { sets.push('duplicated_count = ?'); params.push(patch.duplicatedCount); }
    if (patch.errorCount !== undefined) { sets.push('error_count = ?'); params.push(patch.errorCount); }
    if (patch.currentTarget !== undefined) { sets.push('current_target = ?'); params.push(patch.currentTarget); }
    if (patch.pageCapHit !== undefined) { sets.push('page_cap_hit = ?'); params.push(patch.pageCapHit ? 1 : 0); }
    if (patch.previewSummary !== undefined) { sets.push('preview_summary_json = ?'); params.push(JSON.stringify(patch.previewSummary)); }
    if (patch.errorMessage !== undefined) { sets.push('error_message = ?'); params.push(patch.errorMessage); }
    if (patch.startedAt !== undefined) { sets.push('started_at = ?'); params.push(patch.startedAt); }
    if (patch.finishedAt !== undefined) { sets.push('finished_at = ?'); params.push(patch.finishedAt); }
    if (patch.targetDbId !== undefined) { sets.push('target_db_id = ?'); params.push(patch.targetDbId); }
    if (patch.exportId !== undefined) { sets.push('export_id = ?'); params.push(patch.exportId); }
    if (sets.length === 0) return;
    params.push(jobId, wid);
    db.prepare(`UPDATE scrape_jobs SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ?`).run(...params);
    notifyStateChanged();
  }

  function updateJobFilters(jobId: string, filtersPatch: Partial<ScrapeExtractOptions>, workspaceId?: string): ScrapeJobRecord | null {
    const wid = ws(workspaceId);
    const existing = getJobById(jobId, wid);
    if (!existing) return null;
    const merged: ScrapeExtractOptions = { ...existing.filters, ...filtersPatch };
    db.prepare('UPDATE scrape_jobs SET filters_json = ? WHERE id = ? AND workspace_id = ?').run(
      JSON.stringify(merged),
      jobId,
      wid
    );
    notifyStateChanged();
    return getJobById(jobId, wid);
  }

  function deleteJob(jobId: string, workspaceId?: string): void {
    db.prepare('DELETE FROM scrape_jobs WHERE id = ? AND workspace_id = ?').run(jobId, ws(workspaceId));
    notifyStateChanged();
  }

  // ---------------- Filter Presets ----------------
  function listPresets(workspaceId?: string): ScrapeFilterPreset[] {
    const rows = db
      .prepare('SELECT * FROM scrape_filter_presets WHERE workspace_id = ? ORDER BY created_at DESC')
      .all(ws(workspaceId)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      filters: parseJson<ScrapeExtractOptions>(r.filters_json, {}),
      configJson: String(r.config_json ?? '{}'),
      createdAt: String(r.created_at),
    }));
  }

  function savePreset(
    name: string,
    filters: ScrapeExtractOptions,
    workspaceId?: string,
    configJson?: string
  ): ScrapeFilterPreset {
    const wid = ws(workspaceId);
    const id = uid('sfp');
    db.prepare('INSERT INTO scrape_filter_presets (id, workspace_id, name, filters_json, config_json) VALUES (?, ?, ?, ?, ?)').run(
      id,
      wid,
      name.trim(),
      JSON.stringify(filters || {}),
      typeof configJson === 'string' && configJson.trim() ? configJson : '{}'
    );
    return listPresets(wid).find((p) => p.id === id)!;
  }

  function deletePreset(id: string, workspaceId?: string): void {
    db.prepare('DELETE FROM scrape_filter_presets WHERE id = ? AND workspace_id = ?').run(id, ws(workspaceId));
  }

  // ---------------- Exports Manager (C12) ----------------
  function listExports(workspaceId?: string): ScrapeExportRecord[] {
    const rows = db
      .prepare(
        'SELECT id, name, filename, format, source_job_id, source_db_id, lead_count, size_bytes, created_at FROM scrape_exports WHERE workspace_id = ? ORDER BY created_at DESC'
      )
      .all(ws(workspaceId)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      filename: String(r.filename),
      format: (['csv', 'xlsx', 'json'].includes(String(r.format)) ? String(r.format) : 'csv') as ScrapeExportRecord['format'],
      sourceJobId: r.source_job_id ? String(r.source_job_id) : null,
      sourceDbId: r.source_db_id ? String(r.source_db_id) : null,
      leadCount: Number(r.lead_count ?? 0),
      sizeBytes: Number(r.size_bytes ?? 0),
      createdAt: String(r.created_at),
    }));
  }

  function getExportById(id: string, workspaceId?: string): (ScrapeExportRecord & { contentText: string }) | null {
    const r = db
      .prepare('SELECT * FROM scrape_exports WHERE id = ? AND workspace_id = ?')
      .get(id, ws(workspaceId)) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      name: String(r.name),
      filename: String(r.filename),
      format: (['csv', 'xlsx', 'json'].includes(String(r.format)) ? String(r.format) : 'csv') as ScrapeExportRecord['format'],
      sourceJobId: r.source_job_id ? String(r.source_job_id) : null,
      sourceDbId: r.source_db_id ? String(r.source_db_id) : null,
      leadCount: Number(r.lead_count ?? 0),
      sizeBytes: Number(r.size_bytes ?? 0),
      contentText: String(r.content_text ?? ''),
      createdAt: String(r.created_at),
    };
  }

  function createExportRecord(input: {
    name: string;
    filename: string;
    format: 'csv' | 'xlsx' | 'json';
    sourceJobId?: string | null;
    sourceDbId?: string | null;
    leadCount: number;
    contentText: string;
  }, workspaceId?: string): ScrapeExportRecord {
    const wid = ws(workspaceId);
    const id = uid('sexp');
    const sizeBytes = Buffer.byteLength(input.contentText, 'utf8');
    db.prepare(
      `INSERT INTO scrape_exports (id, workspace_id, name, filename, format, source_job_id, source_db_id, lead_count, size_bytes, content_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      wid,
      input.name.trim(),
      input.filename.trim(),
      input.format,
      input.sourceJobId || null,
      input.sourceDbId || null,
      Math.max(0, Number(input.leadCount) || 0),
      sizeBytes,
      input.contentText
    );
    return listExports(wid).find((e) => e.id === id)!;
  }

  function renameExport(id: string, name: string, workspaceId?: string): ScrapeExportRecord | null {
    const wid = ws(workspaceId);
    const clean = name.trim();
    if (!clean) return null;
    db.prepare('UPDATE scrape_exports SET name = ? WHERE id = ? AND workspace_id = ?').run(clean, id, wid);
    return listExports(wid).find((e) => e.id === id) ?? null;
  }

  function deleteExport(id: string, workspaceId?: string): void {
    db.prepare('DELETE FROM scrape_exports WHERE id = ? AND workspace_id = ?').run(id, ws(workspaceId));
  }

  // ---------------- Scraper Settings ----------------
  function getScraperSettings(workspaceId?: string): ScraperModuleSettings {
    const wid = ws(workspaceId);
    const row = db
      .prepare('SELECT * FROM scraper_settings WHERE workspace_id = ?')
      .get(wid) as Record<string, unknown> | undefined;
    const rawKey = row?.phone_verify_api_key_enc ? unsealSecret(String(row.phone_verify_api_key_enc)) : '';
    return {
      defaultExcludeBots: row ? Boolean(row.default_exclude_bots) : true,
      defaultExcludeDeleted: row ? Boolean(row.default_exclude_deleted) : true,
      defaultOnlyUsername: row ? Boolean(row.default_only_username) : false,
      defaultEnrichBios: row ? Boolean(row.default_enrich_bios) : false,
      defaultAccountIds: row ? parseJson<string[]>(row.default_account_ids_json, []) : [],
      maxConcurrentJobs: Math.max(1, Math.min(8, Number(row?.max_concurrent_jobs ?? 2))),
      fetchDelayMs: Math.max(100, Math.min(10000, Number(row?.fetch_delay_ms ?? 400))),
      maxRetries: Math.max(0, Math.min(5, Number(row?.max_retries ?? 2))),
      defaultExportFormat: (['csv', 'xlsx', 'json'].includes(String(row?.default_export_format))
        ? String(row?.default_export_format)
        : 'csv') as ScraperModuleSettings['defaultExportFormat'],
      defaultCsvDelimiter: row?.default_csv_delimiter === ';' ? ';' : ',',
      defaultIncludeBom: row ? Boolean(row.default_include_bom) : true,
      defaultIncludeLinks: row ? Boolean(row.default_include_links) : true,
      defaultCountryCode: String(row?.default_country_code ?? '+966'),
      phoneVerifyProvider: row?.phone_verify_provider === 'custom_api' ? 'custom_api' : 'mtproto',
      hasPhoneVerifyApiKey: Boolean(rawKey),
      phoneVerifyApiKeyMasked: maskApiKey(rawKey),
    };
  }

  function updateScraperSettings(
    patch: Partial<Omit<ScraperModuleSettings, 'hasPhoneVerifyApiKey' | 'phoneVerifyApiKeyMasked'>> & {
      phoneVerifyApiKey?: string;
      clearPhoneVerifyApiKey?: boolean;
    },
    workspaceId?: string
  ): ScraperModuleSettings {
    const wid = ws(workspaceId);
    const cur = getScraperSettings(wid);
    const existingRow = db
      .prepare('SELECT phone_verify_api_key_enc FROM scraper_settings WHERE workspace_id = ?')
      .get(wid) as { phone_verify_api_key_enc?: string } | undefined;
    let encKey = existingRow?.phone_verify_api_key_enc ?? null;
    if (patch.clearPhoneVerifyApiKey) encKey = null;
    else if (patch.phoneVerifyApiKey && patch.phoneVerifyApiKey.trim()) encKey = sealSecret(patch.phoneVerifyApiKey.trim());

    db.prepare(
      `INSERT INTO scraper_settings (
        workspace_id, default_exclude_bots, default_exclude_deleted, default_only_username,
        default_enrich_bios, default_account_ids_json, max_concurrent_jobs, fetch_delay_ms, max_retries,
        default_export_format, default_csv_delimiter, default_include_bom, default_include_links,
        default_country_code, phone_verify_provider, phone_verify_api_key_enc, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(workspace_id) DO UPDATE SET
        default_exclude_bots = excluded.default_exclude_bots,
        default_exclude_deleted = excluded.default_exclude_deleted,
        default_only_username = excluded.default_only_username,
        default_enrich_bios = excluded.default_enrich_bios,
        default_account_ids_json = excluded.default_account_ids_json,
        max_concurrent_jobs = excluded.max_concurrent_jobs,
        fetch_delay_ms = excluded.fetch_delay_ms,
        max_retries = excluded.max_retries,
        default_export_format = excluded.default_export_format,
        default_csv_delimiter = excluded.default_csv_delimiter,
        default_include_bom = excluded.default_include_bom,
        default_include_links = excluded.default_include_links,
        default_country_code = excluded.default_country_code,
        phone_verify_provider = excluded.phone_verify_provider,
        phone_verify_api_key_enc = excluded.phone_verify_api_key_enc,
        updated_at = datetime('now')`
    ).run(
      wid,
      (patch.defaultExcludeBots ?? cur.defaultExcludeBots) ? 1 : 0,
      (patch.defaultExcludeDeleted ?? cur.defaultExcludeDeleted) ? 1 : 0,
      (patch.defaultOnlyUsername ?? cur.defaultOnlyUsername) ? 1 : 0,
      (patch.defaultEnrichBios ?? cur.defaultEnrichBios) ? 1 : 0,
      JSON.stringify(patch.defaultAccountIds ?? cur.defaultAccountIds),
      Math.max(1, Math.min(8, Number(patch.maxConcurrentJobs ?? cur.maxConcurrentJobs))),
      Math.max(100, Math.min(10000, Number(patch.fetchDelayMs ?? cur.fetchDelayMs))),
      Math.max(0, Math.min(5, Number(patch.maxRetries ?? cur.maxRetries))),
      patch.defaultExportFormat ?? cur.defaultExportFormat,
      (patch.defaultCsvDelimiter ?? cur.defaultCsvDelimiter) === ';' ? ';' : ',',
      (patch.defaultIncludeBom ?? cur.defaultIncludeBom) ? 1 : 0,
      (patch.defaultIncludeLinks ?? cur.defaultIncludeLinks) ? 1 : 0,
      (patch.defaultCountryCode ?? cur.defaultCountryCode).trim() || '+966',
      patch.phoneVerifyProvider ?? cur.phoneVerifyProvider,
      encKey
    );
    return getScraperSettings(wid);
  }

  // ---------------- Recipient Target Groups ----------------
  function listTargetGroups(workspaceId?: string): RecipientTargetGroup[] {
    const wid = ws(workspaceId);
    const rows = db
      .prepare('SELECT * FROM recipient_target_groups WHERE workspace_id = ? ORDER BY created_at DESC')
      .all(wid) as Array<Record<string, unknown>>;
    const counts = db
      .prepare('SELECT group_id, COUNT(*) as cnt FROM recipient_targets WHERE workspace_id = ? AND group_id IS NOT NULL GROUP BY group_id')
      .all(wid) as Array<{ group_id: string; cnt: number }>;
    const countMap = new Map(counts.map((c) => [c.group_id, Number(c.cnt)]));
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      color: String(r.color ?? '#0284c7'),
      targetCount: countMap.get(String(r.id)) ?? 0,
      createdAt: String(r.created_at),
    }));
  }

  function createTargetGroup(input: { name: string; description?: string; color?: string }, workspaceId?: string): RecipientTargetGroup {
    const wid = ws(workspaceId);
    const id = uid('rtg');
    db.prepare('INSERT INTO recipient_target_groups (id, workspace_id, name, description, color) VALUES (?, ?, ?, ?, ?)').run(
      id,
      wid,
      input.name.trim(),
      (input.description ?? '').trim(),
      input.color || '#0284c7'
    );
    return listTargetGroups(wid).find((g) => g.id === id)!;
  }

  function deleteTargetGroup(id: string, workspaceId?: string): void {
    const wid = ws(workspaceId);
    db.prepare('UPDATE recipient_targets SET group_id = NULL WHERE workspace_id = ? AND group_id = ?').run(wid, id);
    db.prepare('DELETE FROM recipient_target_groups WHERE id = ? AND workspace_id = ?').run(id, wid);
  }

  function listTargets(opts: { accountId?: string; groupId?: string; unclassifiedOnly?: boolean } = {}, workspaceId?: string): RecipientTarget[] {
    const wid = ws(workspaceId);
    const clauses = ['workspace_id = ?'];
    const params: Array<string> = [wid];
    if (opts.accountId) { clauses.push('account_id = ?'); params.push(opts.accountId); }
    if (opts.unclassifiedOnly) { clauses.push('group_id IS NULL'); }
    else if (opts.groupId) { clauses.push('group_id = ?'); params.push(opts.groupId); }
    const rows = db
      .prepare(`SELECT * FROM recipient_targets WHERE ${clauses.join(' AND ')} ORDER BY synced_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      accountId: String(r.account_id),
      chatId: String(r.chat_id),
      title: String(r.title),
      username: String(r.username ?? ''),
      chatType: (['channel', 'supergroup', 'group'].includes(String(r.chat_type)) ? String(r.chat_type) : 'supergroup') as RecipientTarget['chatType'],
      canPost: Boolean(r.can_post),
      membersCount: Number(r.members_count ?? 0),
      groupId: r.group_id ? String(r.group_id) : null,
      syncedAt: String(r.synced_at),
    }));
  }

  function upsertTargets(accountId: string, items: Array<{ chatId: string; title: string; username: string; chatType: 'channel' | 'supergroup' | 'group'; canPost: boolean; membersCount: number }>, workspaceId?: string): void {
    const wid = ws(workspaceId);
    const stmt = db.prepare(
      `INSERT INTO recipient_targets (id, workspace_id, account_id, chat_id, title, username, chat_type, can_post, members_count, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         username = excluded.username,
         chat_type = excluded.chat_type,
         can_post = excluded.can_post,
         members_count = excluded.members_count,
         synced_at = datetime('now')`
    );
    for (const item of items) {
      const id = `rt-${accountId}-${item.chatId}`;
      stmt.run(id, wid, accountId, item.chatId, item.title, item.username, item.chatType, item.canPost ? 1 : 0, item.membersCount || 0);
    }
  }

  function assignTargetGroup(targetId: string, groupId: string | null, workspaceId?: string): void {
    db.prepare('UPDATE recipient_targets SET group_id = ? WHERE id = ? AND workspace_id = ?').run(groupId || null, targetId, ws(workspaceId));
  }

  // ---------------- Phone Check History ----------------
  function recordPhoneCheckRun(input: Omit<PhoneCheckRunSummary, 'id' | 'createdAt'>, workspaceId?: string): PhoneCheckRunSummary {
    const wid = ws(workspaceId);
    const id = uid('pcr');
    db.prepare(
      `INSERT INTO phone_check_runs (
        id, workspace_id, account_id, source_label, total_count, registered_count,
        unregistered_count, invalid_count, unavailable_count, error_count, results_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      wid,
      input.accountId,
      input.sourceLabel,
      input.totalCount,
      input.registeredCount,
      input.unregisteredCount,
      input.invalidCount,
      input.unavailableCount,
      input.errorCount,
      JSON.stringify(input.results)
    );
    return listPhoneCheckRuns(10, wid).find((r) => r.id === id)!;
  }

  function listPhoneCheckRuns(limit = 20, workspaceId?: string): PhoneCheckRunSummary[] {
    const rows = db
      .prepare('SELECT * FROM phone_check_runs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(ws(workspaceId), Math.max(1, Math.min(100, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      accountId: String(r.account_id),
      sourceLabel: String(r.source_label ?? 'manual'),
      totalCount: Number(r.total_count ?? 0),
      registeredCount: Number(r.registered_count ?? 0),
      unregisteredCount: Number(r.unregistered_count ?? 0),
      invalidCount: Number(r.invalid_count ?? 0),
      unavailableCount: Number(r.unavailable_count ?? 0),
      errorCount: Number(r.error_count ?? 0),
      results: parseJson<PhoneCheckRunSummary['results']>(r.results_json, []),
      createdAt: String(r.created_at),
    }));
  }

  return {
    listDatabases,
    createDatabase,
    deleteDatabase,
    getDatabaseLeads,
    mergeDatabases,
    subtractDatabase,
    splitDatabase,
    updateDatabaseFeedback,
    updateLeadRecord,
    wipeAllLeads,
    replaceDatabaseLeads,
    listJobs,
    getJobById,
    createJob,
    updateJobProgress,
    updateJobFilters,
    deleteJob,
    listPresets,
    savePreset,
    deletePreset,
    listExports,
    getExportById,
    createExportRecord,
    renameExport,
    deleteExport,
    getScraperSettings,
    updateScraperSettings,
    listTargetGroups,
    createTargetGroup,
    deleteTargetGroup,
    listTargets,
    upsertTargets,
    assignTargetGroup,
    recordPhoneCheckRun,
    listPhoneCheckRuns,
  };
}
