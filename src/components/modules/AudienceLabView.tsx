import React, { useMemo, useState } from 'react';
import { Check, Download, Layers, PhoneCall, Save, Send, Sparkles, Trash2, Upload, UserCheck } from 'lucide-react';
import { filterAudienceLeads, parseCsvLeads, sanitizeCsvCell } from '../../engine/omniLogic';
import { DataQualityPipelinePanel } from './ops/DataQualityPipelinePanel';
import type { AudienceFilterCriteria, AudienceLead, BlacklistRule, LastSeenWindow, TelegramAccount } from '../../types/omni';
import { apiFetch } from '../../lib/apiClient';

interface AudienceLabViewProps {
  subModule: string;
  onChangeSubModule: (subId: string) => void;
  leads: AudienceLead[];
  accounts: TelegramAccount[];
  blacklist: BlacklistRule[];
  onRefreshState: () => Promise<void>;
  onLaunchCampaign?: (leadIds: string[], target?: 'adder' | 'outreach') => void;
}

function downloadCsv(filename: string, rows: AudienceLead[]) {
  const headers = ['userId', 'username', 'displayName', 'phone', 'bio', 'aiScore', 'aiLanguage', 'sourceGroup'];
  const csvLines = rows.map((l) =>
    [l.userId, l.username, l.displayName, l.phone ?? '', l.bio, l.aiScore ?? '', l.aiLanguage ?? '', l.sourceGroup]
      .map((v) => sanitizeCsvCell(v))
      .join(',')
  );
  const blob = new Blob([`\uFEFF${[headers.join(','), ...csvLines].join('\n')}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export const AudienceLabView: React.FC<AudienceLabViewProps> = ({
  subModule,
  onChangeSubModule,
  leads,
  accounts,
  blacklist,
  onRefreshState,
  onLaunchCampaign,
}) => {
  const [criteria, setCriteria] = useState<AudienceFilterCriteria>({
    searchQuery: '',
    excludeBots: true,
    excludeAdmins: false,
    excludeDeleted: true,
    requireUsername: false,
    requirePhoto: false,
    premiumOnly: false,
    lastSeenWindow: 'all',
    blockedKeywords: [],
    excludeGlobalBlacklist: true,
    minAiScore: 0,
    aiLanguage: '',
  });
  const [customKwInput, setCustomKwInput] = useState('');
  const [chunkSize, setChunkSize] = useState(25);
  const [csvPaste, setCsvPaste] = useState('');
  const [listBusy, setListBusy] = useState(false);
  const [listMessage, setListMessage] = useState('');
  const [listError, setListError] = useState('');

  // Enrich bios state (5.2)
  const [enrichAccId, setEnrichAccId] = useState('');
  const [enrichBusy, setEnrichBusy] = useState(false);
  const [enrichMsg, setEnrichMsg] = useState('');
  const [enrichErr, setEnrichErr] = useState('');

  // AI Scoring State (5.3)
  const [campaignGoal, setCampaignGoal] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiProgress, setAiProgress] = useState('');
  const [aiError, setAiError] = useState('');
  const [aiSuccess, setAiSuccess] = useState('');

  // Real MTProto Phone Checker State (5.4)
  const connectedAccounts = useMemo(() => accounts.filter((a) => a.hasConnectedSession), [accounts]);
  const [checkerAccountId, setCheckerAccountId] = useState('');
  const [phoneInput, setPhoneInput] = useState('');
  const [phoneLoading, setPhoneLoading] = useState(false);
  const [phoneError, setPhoneError] = useState('');
  const [phoneSaveMsg, setPhoneSaveMsg] = useState('');
  const [phoneResults, setPhoneResults] = useState<
    Array<{ phone: string; registered: boolean; userId: string; username: string; displayName?: string }>
  >([]);

  const filteredLeads = useMemo(() => {
    const kws = customKwInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return filterAudienceLeads(leads, { ...criteria, blockedKeywords: kws }, blacklist);
  }, [leads, criteria, customKwInput, blacklist]);

  const effectiveChunk = Math.max(1, chunkSize);
  const chunksCount = leads.length === 0 ? 0 : Math.ceil(filteredLeads.length / effectiveChunk);
  const activeCheckerAccId = checkerAccountId || connectedAccounts[0]?.id || '';
  const activeEnrichAccId = enrichAccId || connectedAccounts[0]?.id || '';

  const handleImportCsvLeads = async (rawText: string, sourceLabel = 'CSV Import') => {
    setListError('');
    setListMessage('');
    const parsed = parseCsvLeads(rawText, sourceLabel);
    if (parsed.length === 0) {
      setListError('لم يتم العثور على أسطر صالحة للاستيراد (أدخل معرف @username أو رقم هاتف على الأقل).');
      return;
    }
    setListBusy(true);
    try {
      const res = await apiFetch('/api/leads/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leads: parsed }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر حفظ السجلات.');
      await onRefreshState();
      setCsvPaste('');
      setListMessage(`تم استيراد وحفظ ${data.importedCount} سجل فعلي في قاعدة البيانات.`);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'فشل الاستيراد.');
    } finally {
      setListBusy(false);
    }
  };

  const handleDeduplicate = async () => {
    setListBusy(true);
    setListError('');
    setListMessage('');
    try {
      const res = await apiFetch('/api/leads/deduplicate', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تنظيف القائمة.');
      await onRefreshState();
      setListMessage(`تم فحص قاعدة البيانات وحذف ${data.removedCount} سجل مكرر أو محظور.`);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'حدث خطأ أثناء التنظيف.');
    } finally {
      setListBusy(false);
    }
  };

  const handleRunAiScoring = async () => {
    if (filteredLeads.length === 0) return;
    setAiLoading(true);
    setAiError('');
    setAiSuccess('');
    setAiProgress('');
    const batchSize = 15;
    const totalBatches = Math.ceil(filteredLeads.length / batchSize);
    let totalScored = 0;

    try {
      for (let i = 0; i < totalBatches; i++) {
        setAiProgress(`جاري تحليل الدفعة ${i + 1} من ${totalBatches}...`);
        const slice = filteredLeads.slice(i * batchSize, (i + 1) * batchSize);
        const response = await apiFetch('/api/ai/lead-score', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            campaignGoal: campaignGoal.trim() || 'تقييم جودة وملاءمة العضو للحملة',
            leads: slice.map((l) => ({
              id: l.id,
              name: l.displayName,
              bio: l.bio,
              recentMessage: l.recentMessage,
            })),
          }),
        });
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || 'تعذر إتمام التقييم بالذكاء الاصطناعي.');
        }
        totalScored += Array.isArray(data.results) ? data.results.length : 0;
      }
      await onRefreshState();
      setAiSuccess(`تم تقييم وحفظ نتائج ${totalScored} عضو في قاعدة البيانات عبر ${totalBatches} دفعة.`);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'حدث خطأ أثناء الاتصال بالخادم.');
    } finally {
      setAiProgress('');
      setAiLoading(false);
    }
  };

  const handleCheckPhones = async () => {
    setPhoneError('');
    setPhoneSaveMsg('');
    const lines = phoneInput
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (!activeCheckerAccId) {
      setPhoneError('يلزم وجود حساب تيليغرام متصل بجلسة MTProto حقيقية لاستخدام واجهة ImportContacts.');
      return;
    }
    if (lines.length === 0) {
      setPhoneError('أدخل رقم هاتف دولي واحد على الأقل.');
      return;
    }
    setPhoneLoading(true);
    try {
      const res = await apiFetch('/api/leads/check-phones', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: activeCheckerAccId, phones: lines }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'فشل فحص الأرقام عبر تيليغرام.');
      setPhoneResults(Array.isArray(data.results) ? data.results : []);
    } catch (err) {
      setPhoneError(err instanceof Error ? err.message : 'تعذر الفحص عبر تيليغرام.');
    } finally {
      setPhoneLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900">مختبر البيانات والفلترة الذكية</h1>
          <p className="text-sm text-slate-600 mt-0.5">
            استيراد وتقسيم القوائم في SQLite، الفلترة بـ 12 معياراً، التقييم الدفعي عبر Gemini AI، وفحص حتى 100 رقم
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg w-full sm:w-auto">
          {[
            { id: 'list-manager', label: '6.1 الاستيراد والتنظيف' },
            { id: 'filters', label: '6.2 مصفاة 12 معياراً' },
            { id: 'ai-scoring', label: '6.3 AI Scoring' },
            { id: 'phone-checker', label: '6.4 فاحص الأرقام' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => onChangeSubModule(tab.id)}
              className={`min-h-[38px] px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                subModule === tab.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* 5.1 Real Import, Deduplication & Batch Split Downloads */}
      {subModule === 'list-manager' && (
        <div className="space-y-4 max-w-3xl">
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-6 space-y-4">
            <h2 className="text-base font-semibold text-slate-900">مدير القوائم الفعلي (SQLite)</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="p-4 rounded-lg bg-slate-50">
                <div className="text-xs text-slate-500">إجمالي السجلات المحفوظة</div>
                <div className="text-2xl font-bold font-mono-tabular text-slate-900 mt-1">{leads.length}</div>
              </div>
              <div className="p-4 rounded-lg bg-slate-50">
                <div className="text-xs text-slate-500">عدد الدفعات عند التقسيم</div>
                <div className="text-2xl font-bold font-mono-tabular text-sky-700 mt-1">{chunksCount} دفعات</div>
              </div>
            </div>

            <div className="flex flex-wrap items-end gap-3">
              <div>
                <label htmlFor="chunk-size" className="block text-xs font-medium text-slate-700 mb-1">
                  حجم كل دفعة
                </label>
                <input
                  id="chunk-size"
                  type="number"
                  min={1}
                  max={500}
                  value={chunkSize}
                  onChange={(e) => setChunkSize(Number(e.target.value))}
                  className="w-36 min-h-[44px] px-3 rounded-lg border border-slate-300 text-sm font-mono-tabular"
                />
              </div>

              <button
                type="button"
                disabled={listBusy || leads.length === 0}
                onClick={handleDeduplicate}
                className="min-h-[44px] px-5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-2"
              >
                <Layers className="w-4 h-4" />
                <span>تنظيف التكرار والقائمة السوداء</span>
              </button>
            </div>

            {chunksCount > 1 && (
              <div className="border-t border-slate-200 pt-3 space-y-2">
                <div className="text-xs font-medium text-slate-700">
                  تنزيل الدفعات المقسمة بصيغة CSV ({filteredLeads.length} سجل ÷ {effectiveChunk}):
                </div>
                <div className="flex flex-wrap gap-2">
                  {Array.from({ length: Math.min(chunksCount, 10) }).map((_, idx) => {
                    const start = idx * effectiveChunk;
                    const end = Math.min(filteredLeads.length, start + effectiveChunk);
                    return (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => downloadCsv(`omni-batch-${idx + 1}.csv`, filteredLeads.slice(start, end))}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-mono-tabular font-medium text-slate-800 flex items-center gap-1.5"
                      >
                        <Download className="w-3.5 h-3.5 text-sky-600" />
                        <span>
                          تنزيل دفعة {idx + 1} ({end - start})
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">استيراد بيانات جمهور (لصق CSV أو رفع ملف)</h3>
              <label className="min-h-[40px] px-3.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium text-slate-800 flex items-center gap-1.5 cursor-pointer">
                <Upload className="w-3.5 h-3.5" />
                <span>اختيار ملف CSV</span>
                <input
                  type="file"
                  accept=".csv,.txt"
                  className="hidden"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const txt = await file.text();
                    await handleImportCsvLeads(txt, file.name);
                  }}
                />
              </label>
            </div>

            <div>
              <label htmlFor="csv-paste-box" className="block text-xs font-medium text-slate-700 mb-1">
                صيغة الأعمدة: <span className="font-mono-tabular">username,displayName,phone,bio</span> (أو بدون ترويسة)
              </label>
              <textarea
                id="csv-paste-box"
                rows={4}
                value={csvPaste}
                onChange={(e) => setCsvPaste(e.target.value)}
                placeholder={'username,displayName,phone,bio\n@example_user,الاسم الكامل,+966500000000,النبذة التعريفية'}
                className="w-full p-3 rounded-lg border border-slate-300 text-xs font-mono-tabular"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={listBusy || !csvPaste.trim()}
                onClick={() => handleImportCsvLeads(csvPaste, 'Manual CSV')}
                className="min-h-[44px] px-5 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white text-xs font-semibold"
              >
                حفظ السجلات في قاعدة البيانات
              </button>
              {listMessage && <span className="text-xs text-emerald-700 font-medium">{listMessage}</span>}
              {listError && <span className="text-xs text-rose-700 font-medium">{listError}</span>}
            </div>
          </div>
        </div>
      )}

      {/* 5.2 12-Criteria Filter Engine + GetFullUser Enrichment */}
      {subModule === 'filters' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-slate-900">مصفاة الفلاتر الدقيقة (12 معيار فلترة)</h2>
              <span className="text-xs font-semibold text-sky-700 font-mono-tabular">
                النتائج المطابقة: {filteredLeads.length} من {leads.length}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              <div>
                <label htmlFor="lead-search" className="block text-xs font-medium text-slate-700 mb-1">
                  بحث بالاسم أو النبذة أو المجموعة
                </label>
                <input
                  id="lead-search"
                  type="text"
                  value={criteria.searchQuery}
                  onChange={(e) => setCriteria((c) => ({ ...c, searchQuery: e.target.value }))}
                  placeholder="ابحث..."
                  className="w-full min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm"
                />
              </div>
              <div>
                <label htmlFor="last-seen-select" className="block text-xs font-medium text-slate-700 mb-1">
                  فلتر آخر ظهور (Last Seen)
                </label>
                <select
                  id="last-seen-select"
                  value={criteria.lastSeenWindow}
                  onChange={(e) => setCriteria((c) => ({ ...c, lastSeenWindow: e.target.value as LastSeenWindow }))}
                  className="w-full min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
                >
                  <option value="all">الكل</option>
                  <option value="online">متصل الآن</option>
                  <option value="24h">آخر 24 ساعة</option>
                  <option value="3d">آخر 3 أيام</option>
                  <option value="week">آخر أسبوع</option>
                  <option value="month">آخر 30 يوماً</option>
                  <option value="recently">Recently</option>
                  <option value="long_ago">منذ فترة طويلة</option>
                  <option value="hidden">ظهور مخفي</option>
                </select>
              </div>
              <div>
                <label htmlFor="min-ai-score" className="block text-xs font-medium text-slate-700 mb-1">
                  الحد الأدنى لتقييم AI (0–100)
                </label>
                <input
                  id="min-ai-score"
                  type="number"
                  min={0}
                  max={100}
                  value={criteria.minAiScore ?? 0}
                  onChange={(e) => setCriteria((c) => ({ ...c, minAiScore: Number(e.target.value) || 0 }))}
                  className="w-full min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="ai-lang-select" className="block text-xs font-medium text-slate-700 mb-1">
                  لغة العضو المصنفة بـ AI
                </label>
                <select
                  id="ai-lang-select"
                  value={criteria.aiLanguage ?? ''}
                  onChange={(e) => setCriteria((c) => ({ ...c, aiLanguage: e.target.value }))}
                  className="w-full min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
                >
                  <option value="">الكل</option>
                  <option value="Arabic">Arabic</option>
                  <option value="English">English</option>
                  <option value="Mixed">Mixed</option>
                </select>
              </div>
              <div>
                <label htmlFor="blocked-kws" className="block text-xs font-medium text-slate-700 mb-1">
                  كلمات محظورة إضافية (مفصولة بفاصلة)
                </label>
                <input
                  id="blocked-kws"
                  type="text"
                  value={customKwInput}
                  onChange={(e) => setCustomKwInput(e.target.value)}
                  placeholder="كلمة1, كلمة2"
                  className="w-full min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm"
                />
                <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 mt-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(criteria.useRegex)}
                    onChange={(e) => setCriteria((c) => ({ ...c, useRegex: e.target.checked }))}
                  />
                  <span>تفعيل Regex</span>
                </label>
              </div>
              <div>
                <label htmlFor="min-msgs-count" className="block text-xs font-medium text-slate-700 mb-1">
                  الحد الأدنى لعدد الرسائل
                </label>
                <input
                  id="min-msgs-count"
                  type="number"
                  min={0}
                  value={criteria.minMessagesCount ?? 0}
                  onChange={(e) => setCriteria((c) => ({ ...c, minMessagesCount: Number(e.target.value) || 0 }))}
                  className="w-full min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm font-mono-tabular"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5 pt-1">
              {(
                [
                  { key: 'excludeBots', label: 'استبعاد البوتات' },
                  { key: 'excludeAdmins', label: 'استبعاد المشرفين' },
                  { key: 'excludeDeleted', label: 'استبعاد المحذوفين' },
                  { key: 'requireUsername', label: 'يمتلك يوزر @ فقط' },
                  { key: 'requirePhoto', label: 'يمتلك صورة شخصية' },
                  { key: 'requirePhone', label: 'يمتلك رقم هاتف' },
                  { key: 'requireBio', label: 'يمتلك نبذة (Bio)' },
                  { key: 'premiumOnly', label: 'Telegram Premium فقط' },
                  { key: 'excludeGlobalBlacklist', label: 'تطبيق القائمة السوداء' },
                ] as const
              ).map((toggle) => (
                <label
                  key={toggle.key}
                  className="min-h-[44px] px-3 py-2 rounded-lg border border-slate-200 flex items-center gap-2 text-xs text-slate-800 cursor-pointer hover:bg-slate-50"
                >
                  <input
                    type="checkbox"
                    checked={Boolean(criteria[toggle.key])}
                    onChange={(e) => setCriteria((c) => ({ ...c, [toggle.key]: e.target.checked }))}
                    className="w-4 h-4 accent-sky-600 shrink-0"
                  />
                  <span>{toggle.label}</span>
                </label>
              ))}
            </div>

            {/* Real GetFullUser Bio Enrichment */}
            <div className="border-t border-slate-200 pt-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="حساب إثراء النبذ"
                  value={activeEnrichAccId}
                  onChange={(e) => setEnrichAccId(e.target.value)}
                  className="min-h-[40px] px-3 rounded-lg border border-slate-300 text-xs bg-white"
                >
                  {connectedAccounts.length === 0 && <option value="">لا توجد جلسة MTProto متصلة</option>}
                  {connectedAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.displayName} ({a.phone})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={enrichBusy || !activeEnrichAccId || filteredLeads.length === 0}
                  onClick={async () => {
                    setEnrichBusy(true);
                    setEnrichErr('');
                    setEnrichMsg('');
                    try {
                      const targetIds = filteredLeads.slice(0, 25).map((l) => l.id);
                      const res = await apiFetch('/api/scraper/enrich-bios', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ accountId: activeEnrichAccId, leadIds: targetIds }),
                      });
                      const data = await res.json();
                      if (!res.ok) throw new Error(data.error || 'تعذر جلب النبذ الشخصية.');
                      await onRefreshState();
                      setEnrichMsg(`تم إثراء النبذ الشخصية لـ ${data.enrichedCount ?? 0} عضو عبر GetFullUser.`);
                    } catch (err) {
                      setEnrichErr(err instanceof Error ? err.message : 'فشل الإثراء.');
                    } finally {
                      setEnrichBusy(false);
                    }
                  }}
                  className="min-h-[40px] px-4 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5"
                >
                  <UserCheck className="w-3.5 h-3.5" />
                  <span>{enrichBusy ? 'جاري جلب النبذ...' : 'إثراء النبذ الشخصية (GetFullUser — حتى 25)'}</span>
                </button>
              </div>
              {enrichMsg && <span className="text-xs text-emerald-700 font-medium">{enrichMsg}</span>}
              {enrichErr && <span className="text-xs text-rose-700 font-medium">{enrichErr}</span>}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
            <div className="p-4 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700">القائمة المفلترة ({filteredLeads.length})</span>
              {onLaunchCampaign && filteredLeads.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onLaunchCampaign(filteredLeads.map((l) => l.id), 'adder')}
                    className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold flex items-center gap-1.5"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>نقل لحملة الإضافة</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onLaunchCampaign(filteredLeads.map((l) => l.id), 'outreach')}
                    className="min-h-[38px] px-3.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-800 text-xs font-semibold flex items-center gap-1.5"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>نقل لحملة DM</span>
                  </button>
                </div>
              )}
            </div>
            {filteredLeads.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                {leads.length === 0
                  ? 'قاعدة الجمهور فارغة — استورد ملف CSV أو اسحب أعضاء من مجموعة فعلية أولاً.'
                  : 'لا يوجد أعضاء مطابقون لمعايير الفلترة الحالية.'}
              </div>
            ) : (
              filteredLeads.map((lead) => (
                <div key={lead.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-semibold text-slate-900">{lead.displayName}</span>
                      <span className="font-mono-tabular text-xs text-slate-500">{lead.username || 'بدون يوزر'}</span>
                      {lead.isPremium && <span className="text-xs font-semibold text-sky-700">· Premium</span>}
                      {lead.aiScore !== undefined && (
                        <span className="text-xs font-mono-tabular font-semibold text-emerald-700">
                          · AI: {lead.aiScore}/100
                        </span>
                      )}
                      {lead.inDmFallbackQueue && <span className="text-xs font-semibold text-amber-700">· في طابور DM</span>}
                    </div>
                    <div className="text-xs text-slate-600">{lead.bio || 'لا توجد نبذة شخصية'}</div>
                  </div>

                  <div className="text-xs text-slate-500 flex items-center gap-3 shrink-0 font-mono-tabular">
                    <span>{lead.lastSeen}</span>
                    <span>·</span>
                    <span>{lead.sourceGroup}</span>
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await apiFetch(`/api/leads/${lead.id}`, { method: 'DELETE' });
                        if (res.ok) await onRefreshState();
                      }}
                      aria-label={`حذف ${lead.displayName}`}
                      className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-rose-700 hover:bg-rose-50"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 5.3 Real Gemini AI Lead Scoring (Sequential All-Batches) */}
      {subModule === 'ai-scoring' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-6 space-y-4">
            <h2 className="text-base font-semibold text-slate-900">تقييم العملاء عبر Gemini AI</h2>
            <p className="text-xs text-slate-600">
              تحليل النبذة والرسائل الحقيقية لجميع السجلات المفلترة ({filteredLeads.length} عضو) بدفعات متتالية وحفظ درجة التطابق واللغة في قاعدة البيانات.
            </p>
            <div>
              <label htmlFor="ai-goal" className="block text-xs font-medium text-slate-700 mb-1.5">
                هدف الحملة للمطابقة الذكية
              </label>
              <input
                id="ai-goal"
                type="text"
                placeholder="مثال: استقطاب المهتمين بالتجارة الإلكترونية والخدمات السحابية"
                value={campaignGoal}
                onChange={(e) => setCampaignGoal(e.target.value)}
                className="w-full min-h-[44px] px-3 rounded-lg border border-slate-300 text-sm"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={aiLoading || filteredLeads.length === 0}
                onClick={handleRunAiScoring}
                className="min-h-[44px] px-5 py-2.5 rounded-lg bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-2"
              >
                <Sparkles className="w-4 h-4" />
                <span>{aiLoading ? aiProgress || 'جاري التحليل عبر Gemini...' : `تقييم القائمة كاملة (${filteredLeads.length})`}</span>
              </button>
              {aiSuccess && <span className="text-xs text-emerald-700 font-medium">{aiSuccess}</span>}
              {aiError && <span className="text-xs text-rose-700 font-medium">{aiError}</span>}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
            {filteredLeads.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">لا توجد سجلات لتقييمها.</div>
            ) : (
              filteredLeads.map((lead) => (
                <div key={lead.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="space-y-1">
                    <div className="font-semibold text-sm text-slate-900">
                      {lead.displayName}{' '}
                      <span className="font-mono-tabular text-xs font-normal text-slate-500">{lead.username}</span>
                    </div>
                    <div className="text-xs text-slate-600">{lead.aiReason || lead.bio || 'بانتظار التقييم'}</div>
                  </div>
                  <div className="text-xs font-mono-tabular shrink-0 flex items-center gap-2">
                    {lead.aiLanguage && <span className="text-slate-500">{lead.aiLanguage} ·</span>}
                    {lead.aiCategory && <span className="text-slate-600">{lead.aiCategory} ·</span>}
                    <span className="font-bold text-sky-700">
                      {lead.aiScore !== undefined ? `${lead.aiScore}/100` : 'غير مقيّم'}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 5.4 Real MTProto Bulk Phone Checker (Up to 100 + Save to SQLite + Export CSV) */}
      {subModule === 'phone-checker' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
            <h2 className="text-base font-semibold text-slate-900">فاحص الأرقام الفعلي عبر تيليغرام</h2>
            <div>
              <label htmlFor="checker-account" className="block text-xs font-medium text-slate-700 mb-1">
                الحساب المتصل للفحص (ImportContacts + حذف فوري)
              </label>
              <select
                id="checker-account"
                value={activeCheckerAccId}
                onChange={(e) => setCheckerAccountId(e.target.value)}
                className="w-full min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
              >
                {connectedAccounts.length === 0 && <option value="">لا توجد جلسة MTProto متصلة</option>}
                {connectedAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.displayName} ({a.phone})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="phone-list" className="block text-xs font-medium text-slate-700 mb-1">
                أرقام الهواتف الدولية (رقم في كل سطر — حتى 100 رقم)
              </label>
              <textarea
                id="phone-list"
                rows={6}
                value={phoneInput}
                onChange={(e) => setPhoneInput(e.target.value)}
                placeholder={'+966500000001\n+971500000002'}
                className="w-full p-3 rounded-lg border border-slate-300 text-sm font-mono-tabular"
              />
            </div>
            <button
              type="button"
              disabled={phoneLoading || !activeCheckerAccId || !phoneInput.trim()}
              onClick={handleCheckPhones}
              className="min-h-[44px] px-5 py-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-2"
            >
              <PhoneCall className="w-4 h-4" />
              <span>{phoneLoading ? 'جاري الفحص عبر تيليغرام...' : 'فحص الأرقام الحقيقي'}</span>
            </button>
            {phoneError && <div className="text-xs text-rose-700 font-medium">{phoneError}</div>}
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">نتائج الفحص المباشر ({phoneResults.length})</h3>
              {phoneResults.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      setPhoneSaveMsg('');
                      setPhoneError('');
                      try {
                        const res = await apiFetch('/api/leads/save-phone-results', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ results: phoneResults }),
                        });
                        const data = await res.json();
                        if (!res.ok) throw new Error(data.error || 'تعذر حفظ النتائج.');
                        await onRefreshState();
                        setPhoneSaveMsg(`تم حفظ ${data.savedCount} رقم مسجل في قاعدة بيانات الجمهور.`);
                      } catch (err) {
                        setPhoneError(err instanceof Error ? err.message : 'فشل الحفظ.');
                      }
                    }}
                    className="min-h-[36px] px-3 py-1 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold flex items-center gap-1"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>حفظ المسجلين في SQLite</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const headers = ['phone', 'registered', 'userId', 'username', 'displayName'];
                      const rows = phoneResults.map((r) =>
                        [r.phone, r.registered ? 'yes' : 'no', r.userId, r.username, r.displayName ?? '']
                          .map((v) => sanitizeCsvCell(v))
                          .join(',')
                      );
                      const blob = new Blob([[headers.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = 'phone-check-results.csv';
                      document.body.appendChild(a);
                      a.click();
                      document.body.removeChild(a);
                      URL.revokeObjectURL(url);
                    }}
                    className="min-h-[36px] px-3 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium text-slate-800 flex items-center gap-1"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>تصدير CSV</span>
                  </button>
                </div>
              )}
            </div>
            {phoneSaveMsg && <div className="text-xs text-emerald-700 font-medium">{phoneSaveMsg}</div>}
            {phoneResults.length === 0 ? (
              <div className="text-xs text-slate-500 py-6">
                أدخل أرقاماً واختر حساباً متصلاً لعرض حالة التسجيل الحقيقية في تيليغرام.
              </div>
            ) : (
              <div className="divide-y divide-slate-200 max-h-96 overflow-y-auto">
                {phoneResults.map((r, i) => (
                  <div key={i} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                    <div>
                      <div className="font-mono-tabular font-semibold text-slate-900">
                        {r.phone} {r.displayName && <span className="font-normal text-slate-600">— {r.displayName}</span>}
                      </div>
                      <div className="font-mono-tabular text-slate-500">ID: {r.userId}</div>
                    </div>
                    <div className="flex items-center gap-1.5 font-mono-tabular">
                      {r.registered ? (
                        <span className="text-emerald-700 font-semibold flex items-center gap-1">
                          <Check className="w-3.5 h-3.5" />
                          {r.username}
                        </span>
                      ) : (
                        <span className="text-slate-400">غير مسجل</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      <DataQualityPipelinePanel onRefreshState={onRefreshState} />
    </div>
  );
};
