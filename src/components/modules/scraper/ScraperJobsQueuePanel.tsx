import React, { useCallback, useEffect, useState } from 'react';
import {
  Download,
  FileBarChart2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Square,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import { apiFetch, downloadAuthenticatedFile } from '../../../lib/apiClient';
import type { ScrapeExtractOptions, ScrapeJobRecord } from '../../../types/omni';

const STATUS_AR: Record<string, string> = {
  pending: 'بالانتظار',
  running: 'جارٍ التنفيذ',
  paused: 'متوقف مؤقتاً',
  completed: 'مكتمل',
  partial: 'مكتمل جزئياً',
  failed: 'فشل',
  cancelled: 'ملغى',
};

const STATUS_CLASS: Record<string, string> = {
  pending: 'bg-slate-100 text-slate-700',
  running: 'bg-sky-50 text-sky-700',
  paused: 'bg-amber-50 text-amber-800',
  completed: 'bg-emerald-50 text-emerald-700',
  partial: 'bg-amber-50 text-amber-800',
  failed: 'bg-rose-50 text-rose-700',
  cancelled: 'bg-slate-100 text-slate-500',
};

interface ScraperJobsQueuePanelProps {
  onHandoff?: (target: 'adder' | 'messaging', dbId?: string | null) => void;
}

export const ScraperJobsQueuePanel: React.FC<ScraperJobsQueuePanelProps> = ({ onHandoff }) => {
  const [jobs, setJobs] = useState<ScrapeJobRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  // C9: Live filter edit modal state
  const [editingJob, setEditingJob] = useState<ScrapeJobRecord | null>(null);
  const [draftFilters, setDraftFilters] = useState<ScrapeExtractOptions>({});
  const [savingFilters, setSavingFilters] = useState(false);

  // C11: Post-scrape summary modal state
  const [summaryJob, setSummaryJob] = useState<ScrapeJobRecord | null>(null);

  const loadJobs = useCallback(async () => {
    try {
      const res = await apiFetch('/api/scraper-hub/jobs');
      const data = await res.json();
      if (res.ok) setJobs(data.jobs || []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذر جلب المهام.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadJobs();
    const timer = setInterval(() => void loadJobs(), 3500);
    return () => clearInterval(timer);
  }, [loadJobs]);

  const act = async (jobId: string, action: 'pause' | 'resume' | 'cancel' | 'retry') => {
    setErr('');
    try {
      const res = await apiFetch(`/api/scraper-hub/jobs/${jobId}/${action}`, { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'تعذر تنفيذ الإجراء على المهمة.');
      await loadJobs();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'فشل تنفيذ الإجراء.');
    }
  };

  const remove = async (jobId: string) => {
    setErr('');
    try {
      const res = await apiFetch(`/api/scraper-hub/jobs/${jobId}`, { method: 'DELETE' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'تعذر حذف المهمة.');
      await loadJobs();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'فشل حذف المهمة.');
    }
  };

  const openLiveFilterModal = (job: ScrapeJobRecord) => {
    setEditingJob(job);
    setDraftFilters({ ...(job.filters || {}) });
  };

  const handleSaveLiveFilters = async () => {
    if (!editingJob) return;
    setSavingFilters(true);
    setErr('');
    setMsg('');
    try {
      const res = await apiFetch(`/api/scraper-hub/jobs/${editingJob.id}/filters`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filters: draftFilters }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || 'تعذر تحديث الفلاتر.');
      }
      setMsg(`تم تحديث فلاتر المهمة «${editingJob.name}» وسيُطبّق التغيير على الدفعات التالية (C9).`);
      setEditingJob(null);
      await loadJobs();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذر التحديث.');
    } finally {
      setSavingFilters(false);
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-6 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-900">طابور تنفيذ مهام الجمع الخلفية</h3>
          <p className="text-xs text-slate-500 mt-0.5">متابعة حية للعدادات، تعديل الفلاتر أثناء التشغيل، وملخص ما بعد السحب والتسليم</p>
        </div>
        <button
          type="button"
          onClick={() => void loadJobs()}
          className="min-h-[38px] px-3 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs flex items-center gap-1.5"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>تحديث</span>
        </button>
      </div>

      {err && <div className="p-3 rounded-lg bg-rose-50 text-xs text-rose-800">{err}</div>}
      {msg && <div className="p-3 rounded-lg bg-emerald-50 text-xs text-emerald-800">{msg}</div>}

      {loading ? (
        <div className="text-center text-xs text-slate-500 py-8">جاري تحميل الطابور...</div>
      ) : jobs.length === 0 ? (
        <div className="text-center text-xs text-slate-500 py-10 border border-dashed border-slate-200 rounded-xl">
          لا توجد مهام جمع في الطابور بعد. أطلق أول مهمة من معالج 5.1.
        </div>
      ) : (
        <div className="space-y-3">
          {jobs.map((job) => (
            <div key={job.id} className="border border-slate-200 rounded-xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-slate-900">{job.name}</span>
                    <span className={`px-2 py-0.5 rounded text-[11px] font-semibold ${STATUS_CLASS[job.status] || 'bg-slate-100'}`}>
                      {STATUS_AR[job.status] || job.status}
                    </span>
                    {job.dryRun && <span className="px-2 py-0.5 rounded text-[11px] bg-indigo-50 text-indigo-700 font-semibold">تجريبي</span>}
                    {job.pageCapHit && <span className="px-2 py-0.5 rounded text-[11px] bg-amber-50 text-amber-800">بلغ حد التصفح</span>}
                    {job.outputMode && job.outputMode !== 'merged' && (
                      <span className="px-2 py-0.5 rounded text-[11px] bg-slate-100 text-slate-700">{job.outputMode}</span>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">
                    الوضع: {job.mode} · الأهداف: {job.targets.length} · الحسابات: {job.accountIds.length} · الفترة: {job.timeWindow}
                    {job.currentTarget ? ` · جاري: ${job.currentTarget}` : ''}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => openLiveFilterModal(job)}
                    title="تعديل الفلاتر للدفعات التالية"
                    className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                  </button>
                  {(job.status === 'completed' || job.status === 'partial') && (
                    <button
                      type="button"
                      onClick={() => setSummaryJob(job)}
                      className="px-2.5 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-semibold flex items-center gap-1"
                    >
                      <FileBarChart2 className="w-3.5 h-3.5" />
                      <span>ملخص وتسليم</span>
                    </button>
                  )}
                  {job.status === 'running' && (
                    <button type="button" onClick={() => void act(job.id, 'pause')} aria-label={`إيقاف مؤقت ${job.name}`} className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-amber-700">
                      <Pause className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {job.status === 'paused' && (
                    <button type="button" onClick={() => void act(job.id, 'resume')} aria-label={`استئناف ${job.name}`} className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-emerald-700">
                      <Play className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {(job.status === 'running' || job.status === 'paused' || job.status === 'pending') && (
                    <button type="button" onClick={() => void act(job.id, 'cancel')} aria-label={`إلغاء ${job.name}`} className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-rose-700">
                      <Square className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {(job.status === 'failed' || job.status === 'partial' || job.status === 'cancelled') && (
                    <button type="button" onClick={() => void act(job.id, 'retry')} aria-label={`إعادة ${job.name}`} className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-sky-700">
                      <RotateCcw className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button type="button" onClick={() => void remove(job.id)} aria-label={`حذف ${job.name}`} className="p-2 rounded-lg border border-slate-200 hover:bg-rose-50 text-slate-500 hover:text-rose-700">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs bg-slate-50 rounded-lg p-2.5">
                <div>مجموع: <strong className="font-mono-tabular text-emerald-700">{job.collectedCount}</strong></div>
                <div>مستبعد: <strong className="font-mono-tabular text-amber-700">{job.excludedCount}</strong></div>
                <div>مكرر: <strong className="font-mono-tabular text-slate-700">{job.duplicatedCount}</strong></div>
                <div>أخطاء: <strong className="font-mono-tabular text-rose-700">{job.errorCount}</strong></div>
              </div>

              {job.previewSummary && (
                <div className="text-[11px] bg-indigo-50/60 border border-indigo-100 rounded-lg p-2.5 text-indigo-900 flex flex-wrap gap-3">
                  <span>المفحوص: <strong>{job.previewSummary.totalScanned}</strong></span>
                  <span>بيوزرنيم: <strong>{job.previewSummary.withUsername}</strong></span>
                  <span>برقم هاتف: <strong>{job.previewSummary.withPhone}</strong></span>
                  <span>بصورة: <strong>{job.previewSummary.withPhoto}</strong></span>
                  <span>بوتات: <strong>{job.previewSummary.bots}</strong></span>
                  <span>Premium: <strong>{job.previewSummary.premium}</strong></span>
                </div>
              )}

              {job.errorMessage && (
                <div className="text-[11px] text-rose-700 bg-rose-50 rounded-lg px-2.5 py-1.5">{job.errorMessage}</div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* C9: Live Filter Edit Modal */}
      {editingJob && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-lg w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-bold text-slate-900">تعديل الفلاتر للدفعات التالية — {editingJob.name}</h4>
              <button type="button" onClick={() => setEditingJob(null)} className="p-1 text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              يُطبَّق التحديث تدريجياً على الدفعات القادمة دون إعادة تشغيل المهمة أو مسح السجلات المجمّعة سابقاً.
            </p>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-200">
                <input type="checkbox" checked={draftFilters.excludeBots !== false} onChange={(e) => setDraftFilters({ ...draftFilters, excludeBots: e.target.checked })} />
                <span>استبعاد البوتات</span>
              </label>
              <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-200">
                <input type="checkbox" checked={Boolean(draftFilters.excludeAdmins)} onChange={(e) => setDraftFilters({ ...draftFilters, excludeAdmins: e.target.checked })} />
                <span>استبعاد المشرفين</span>
              </label>
              <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-200">
                <input type="checkbox" checked={Boolean(draftFilters.onlyWithUsername)} onChange={(e) => setDraftFilters({ ...draftFilters, onlyWithUsername: e.target.checked })} />
                <span>يوزرنيم فقط</span>
              </label>
              <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-200">
                <input type="checkbox" checked={Boolean(draftFilters.requirePhoto)} onChange={(e) => setDraftFilters({ ...draftFilters, requirePhoto: e.target.checked })} />
                <span>بصورة شخصية</span>
              </label>
              <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-200">
                <input type="checkbox" checked={Boolean(draftFilters.requirePhone)} onChange={(e) => setDraftFilters({ ...draftFilters, requirePhone: e.target.checked })} />
                <span>برقم هاتف</span>
              </label>
              <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-200">
                <input type="checkbox" checked={Boolean(draftFilters.requireBio)} onChange={(e) => setDraftFilters({ ...draftFilters, requireBio: e.target.checked })} />
                <span>بـ Bio غير فارغ</span>
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditingJob(null)} className="min-h-[38px] px-4 rounded-lg border border-slate-200 text-xs">إلغاء</button>
              <button type="button" disabled={savingFilters} onClick={() => void handleSaveLiveFilters()} className="min-h-[38px] px-4 rounded-lg bg-slate-900 text-white text-xs font-semibold">
                {savingFilters ? 'جاري الحفظ...' : 'حفظ وتطبيق فوراً'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* C11: Post-Scrape Summary & Handoff Modal */}
      {summaryJob && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-lg w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-bold text-slate-900">ملخص نتيجة السحب وتسليم الجمهور</h4>
              <button type="button" onClick={() => setSummaryJob(null)} className="p-1 text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="text-xs text-slate-600">{summaryJob.name} ({summaryJob.mode})</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs bg-slate-50 rounded-xl p-3">
              <div><div className="text-slate-500">تم جمعه</div><div className="text-lg font-bold text-emerald-700 font-mono-tabular">{summaryJob.collectedCount}</div></div>
              <div><div className="text-slate-500">مستبعد</div><div className="text-lg font-bold text-amber-700 font-mono-tabular">{summaryJob.excludedCount}</div></div>
              <div><div className="text-slate-500">مكرر</div><div className="text-lg font-bold text-slate-700 font-mono-tabular">{summaryJob.duplicatedCount}</div></div>
              <div><div className="text-slate-500">أخطاء</div><div className="text-lg font-bold text-rose-700 font-mono-tabular">{summaryJob.errorCount}</div></div>
            </div>
            <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => {
                  const id = summaryJob.targetDbId;
                  setSummaryJob(null);
                  onHandoff?.('adder', id);
                }}
                className="min-h-[40px] px-4 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold flex items-center gap-1.5"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>إرسال لمحرك الإضافة (Adder)</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = summaryJob.targetDbId;
                  setSummaryJob(null);
                  onHandoff?.('messaging', id);
                }}
                className="min-h-[40px] px-4 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold flex items-center gap-1.5"
              >
                <Send className="w-3.5 h-3.5" />
                <span>إرسال لحملات الرسائل (DM)</span>
              </button>
              {summaryJob.exportId ? (
                <button
                  type="button"
                  onClick={() =>
                    void downloadAuthenticatedFile(
                      `/api/scraper-hub/exports/${encodeURIComponent(summaryJob.exportId!)}/download`,
                      `${summaryJob.name || 'scrape-export'}.csv`
                    ).catch((e) => setErr(e instanceof Error ? e.message : 'تعذر تنزيل الملف.'))
                  }
                  className="min-h-[40px] px-4 rounded-lg border border-slate-300 hover:bg-slate-50 text-xs font-semibold flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>تحميل CSV</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    void downloadAuthenticatedFile(
                      `/api/scraper-hub/databases/${encodeURIComponent(summaryJob.targetDbId || 'all')}/export?format=csv&bom=1&links=1`,
                      `${summaryJob.name || 'scrape-results'}.csv`
                    ).catch((e) => setErr(e instanceof Error ? e.message : 'تعذر تصدير الملف.'))
                  }
                  className="min-h-[40px] px-4 rounded-lg border border-slate-300 hover:bg-slate-50 text-xs font-semibold flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>تصدير CSV</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
