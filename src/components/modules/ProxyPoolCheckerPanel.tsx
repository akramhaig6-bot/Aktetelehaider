import React, { useMemo, useState } from 'react';
import { Download, Play, RefreshCw, ShieldCheck, Upload } from 'lucide-react';
import type { ProxyPoolCheckSummary } from '../../types/omni';
import { apiFetch } from '../../lib/apiClient';

interface ProxyPoolCheckerPanelProps {
  onRefreshState: () => Promise<void>;
}

type ResultFilter = 'all' | 'unique' | 'duplicate' | 'error';

export const ProxyPoolCheckerPanel: React.FC<ProxyPoolCheckerPanelProps> = ({ onRefreshState }) => {
  const [rawText, setRawText] = useState('');
  const [protocol, setProtocol] = useState<'SOCKS5' | 'HTTP'>('SOCKS5');
  const [probesPerProxy, setProbesPerProxy] = useState<number>(3);
  const [busy, setBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [summary, setSummary] = useState<ProxyPoolCheckSummary | null>(null);
  const [filter, setFilter] = useState<ResultFilter>('all');

  const handleFileUpload = async (file: File) => {
    const content = await file.text();
    setRawText(content);
    setError('');
    setNotice(`تم تحميل الملف "${file.name}" (${content.split(/\r?\n/).filter((l) => l.trim()).length} سطر).`);
  };

  const handleRunPoolCheck = async () => {
    if (!rawText.trim()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch('/api/proxies/pool-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawText,
          defaultProtocol: protocol,
          probesPerProxy,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر فحص مجمع البروكسيات.');
      setSummary(data as ProxyPoolCheckSummary);
      setFilter('all');
      setNotice(
        `اكتمل الفحص التبادلي: ${data.uniqueCount} فريد، ${data.duplicateCount} مكرر، ${data.errorCount} خطأ.`
      );
      await onRefreshState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل الاتصال بالخادم أثناء الفحص.');
    } finally {
      setBusy(false);
    }
  };

  const handleExportUniques = async () => {
    if (!summary || summary.uniqueExportLines.length === 0) return;
    setExportBusy(true);
    setError('');
    try {
      const res = await apiFetch('/api/proxies/export-uniques', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lines: summary.uniqueExportLines }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تصدير البروكسيات الفريدة.');
      const blob = new Blob([data.content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = data.filename || 'unique-proxies.txt';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setNotice(`تم تصدير ${data.count} بروكسي فريد بنجاح.`);
      await onRefreshState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل التصدير.');
    } finally {
      setExportBusy(false);
    }
  };

  const handleSaveUniquesToVault = async () => {
    if (!summary || summary.uniqueExportLines.length === 0) return;
    setImportBusy(true);
    setError('');
    try {
      const res = await apiFetch('/api/proxies/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawText: summary.uniqueExportLines.slice(0, 30).join('\n'),
          defaultProtocol: protocol,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر حفظ البروكسيات الفريدة في الخزنة.');
      await onRefreshState();
      setNotice(`تم حفظ ${data.onlineCount} بروكسي فريد متصل في خزنة البروكسيات.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل الحفظ.');
    } finally {
      setImportBusy(false);
    }
  };

  const filteredResults = useMemo(() => {
    if (!summary) return [];
    if (filter === 'all') return summary.results;
    return summary.results.filter((r) => r.status === filter);
  }, [summary, filter]);

  // SVG Donut math (circumference = 2 * PI * 42 = 263.89)
  const radius = 42;
  const circumference = 2 * Math.PI * radius;
  const total = summary?.totalInputCount || 0;
  const uniqueArc = total > 0 ? ((summary?.uniqueCount || 0) / total) * circumference : 0;
  const dupArc = total > 0 ? ((summary?.duplicateCount || 0) / total) * circumference : 0;
  const errArc = total > 0 ? ((summary?.errorCount || 0) / total) * circumference : 0;

  return (
    <section
      aria-labelledby="proxy-pool-checker-heading"
      className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
        <div>
          <h2 id="proxy-pool-checker-heading" className="text-base font-semibold text-slate-900">
            فاحص مجمع البروكسيات المتقدم (Rotational vs Sticky)
          </h2>
          <p className="text-xs text-slate-600 mt-1">
            استيراد جماعي من ملف TXT بصيغة <span className="font-mono-tabular">ip:port:user:pass</span> وإرسال N طلبات متتالية لقياس دوران الـ IP الخارجي وتصفية التكرار.
          </p>
        </div>

        <label className="min-h-[40px] px-3.5 py-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium text-slate-800 flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap">
          <Upload className="w-4 h-4 text-sky-600" />
          <span>رفع ملف TXT</span>
          <input
            type="file"
            accept=".txt,.csv"
            aria-label="رفع ملف البروكسيات النصي"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (file) await handleFileUpload(file);
              e.target.value = '';
            }}
          />
        </label>
      </div>

      {/* Controls & Input */}
      <div className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label htmlFor="pool-protocol" className="block text-xs font-medium text-slate-700 mb-1">
              البروتوكول الافتراضي
            </label>
            <select
              id="pool-protocol"
              value={protocol}
              onChange={(e) => setProtocol(e.target.value as 'SOCKS5' | 'HTTP')}
              className="w-full min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
            >
              <option value="SOCKS5">SOCKS5</option>
              <option value="HTTP">HTTP</option>
            </select>
          </div>
          <div>
            <label htmlFor="pool-probes-count" className="block text-xs font-medium text-slate-700 mb-1">
              عدد الطلبات المتتالية لكل بروكسي (N)
            </label>
            <select
              id="pool-probes-count"
              value={probesPerProxy}
              onChange={(e) => setProbesPerProxy(Number(e.target.value))}
              className="w-full min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm font-mono-tabular bg-white"
            >
              <option value={2}>2 طلبات (سريع)</option>
              <option value={3}>3 طلبات (قياسي)</option>
              <option value={4}>4 طلبات (دقيق)</option>
              <option value={5}>5 طلبات (فحص عميق)</option>
            </select>
          </div>
          <div className="flex items-end">
            <button
              type="button"
              disabled={busy || !rawText.trim()}
              onClick={handleRunPoolCheck}
              className="w-full min-h-[42px] px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap"
            >
              {busy ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              <span>{busy ? 'جاري فحص الدوران والاتصال...' : 'بدء فحص المجمع والتفريد'}</span>
            </button>
          </div>
        </div>

        <textarea
          rows={4}
          dir="ltr"
          aria-label="قائمة البروكسيات لفحص المجمع"
          placeholder={'198.51.100.10:1080:user1:pass1\n203.0.113.25:8080:user2:pass2\nsocks5://user3:pass3@192.0.2.40:1080'}
          value={rawText}
          onChange={(e) => setRawText(e.target.value)}
          className="w-full p-3 rounded-lg border border-slate-300 text-xs font-mono-tabular text-left bg-slate-50/60 focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-500/30"
        />

        {notice && <div className="text-xs text-emerald-700 font-medium">{notice}</div>}
        {error && <div className="text-xs text-rose-700 font-medium">{error}</div>}
      </div>

      {/* Results & Donut Chart */}
      {!summary ? (
        <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/60 p-6 text-center text-xs text-slate-500">
          ارفع ملف <span className="font-mono-tabular">proxies.txt</span> أو الصق القائمة أعلاه ثم اضغط على «بدء فحص المجمع والتفريد» لعرض مخطط التفريد وتصنيف البروكسيات التبادلية والثابتة.
        </div>
      ) : (
        <div className="space-y-5 pt-2 border-t border-slate-100">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-center">
            {/* Donut Chart */}
            <div className="lg:col-span-4 flex items-center gap-4 justify-center sm:justify-start">
              <div className="relative w-32 h-32 shrink-0" data-testid="proxy-pool-donut">
                <svg viewBox="0 0 120 120" className="w-full h-full -rotate-90" role="img" aria-label={`مخطط التفريد ${summary.uniquenessRatio}%`}>
                  <circle cx="60" cy="60" r={radius} fill="none" stroke="#e2e8f0" strokeWidth="14" />
                  {uniqueArc > 0 && (
                    <circle
                      cx="60"
                      cy="60"
                      r={radius}
                      fill="none"
                      stroke="#059669"
                      strokeWidth="14"
                      strokeDasharray={`${uniqueArc} ${circumference}`}
                      strokeDashoffset={0}
                    />
                  )}
                  {dupArc > 0 && (
                    <circle
                      cx="60"
                      cy="60"
                      r={radius}
                      fill="none"
                      stroke="#d97706"
                      strokeWidth="14"
                      strokeDasharray={`${dupArc} ${circumference}`}
                      strokeDashoffset={-uniqueArc}
                    />
                  )}
                  {errArc > 0 && (
                    <circle
                      cx="60"
                      cy="60"
                      r={radius}
                      fill="none"
                      stroke="#dc2626"
                      strokeWidth="14"
                      strokeDasharray={`${errArc} ${circumference}`}
                      strokeDashoffset={-(uniqueArc + dupArc)}
                    />
                  )}
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                  <span className="text-lg font-bold text-slate-900 font-mono-tabular">
                    {summary.uniquenessRatio}%
                  </span>
                  <span className="text-[11px] text-slate-500">نسبة التفريد</span>
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="w-2.5 h-2.5 rounded-sm bg-emerald-600 shrink-0" aria-hidden="true" />
                  <span className="text-slate-700">فريدة:</span>
                  <span className="font-mono-tabular font-semibold text-slate-900">{summary.uniqueCount}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-2.5 h-2.5 rounded-sm bg-amber-600 shrink-0" aria-hidden="true" />
                  <span className="text-slate-700">مكررة:</span>
                  <span className="font-mono-tabular font-semibold text-slate-900">{summary.duplicateCount}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-2.5 h-2.5 rounded-sm bg-rose-600 shrink-0" aria-hidden="true" />
                  <span className="text-slate-700">أخطاء:</span>
                  <span className="font-mono-tabular font-semibold text-slate-900">{summary.errorCount}</span>
                </div>
              </div>
            </div>

            {/* Summary Metrics + Export Actions */}
            <div className="lg:col-span-8 space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-[11px] text-slate-500">الإجمالي</div>
                  <div className="text-lg font-bold text-slate-900 font-mono-tabular mt-0.5">
                    {summary.totalInputCount}
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-emerald-50/70 border border-emerald-200">
                  <div className="text-[11px] text-emerald-800">فريدة صالحة</div>
                  <div className="text-lg font-bold text-emerald-900 font-mono-tabular mt-0.5" data-testid="pool-unique-count">
                    {summary.uniqueCount}
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-amber-50/70 border border-amber-200">
                  <div className="text-[11px] text-amber-800">مكررة</div>
                  <div className="text-lg font-bold text-amber-900 font-mono-tabular mt-0.5" data-testid="pool-dup-count">
                    {summary.duplicateCount}
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-rose-50/70 border border-rose-200">
                  <div className="text-[11px] text-rose-800">أخطاء فحص</div>
                  <div className="text-lg font-bold text-rose-900 font-mono-tabular mt-0.5" data-testid="pool-err-count">
                    {summary.errorCount}
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-sky-50/70 border border-sky-200 col-span-2 sm:col-span-1">
                  <div className="text-[11px] text-sky-800">تبادلية / ثابتة</div>
                  <div className="text-base font-bold text-sky-900 font-mono-tabular mt-0.5">
                    {summary.rotationalCount} / {summary.stickyCount}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                  {(
                    [
                      { id: 'all', label: `الكل (${summary.totalInputCount})` },
                      { id: 'unique', label: `الفريدة (${summary.uniqueCount})` },
                      { id: 'duplicate', label: `المكررة (${summary.duplicateCount})` },
                      { id: 'error', label: `الأخطاء (${summary.errorCount})` },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setFilter(tab.id)}
                      className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                        filter === tab.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={exportBusy || summary.uniqueCount === 0}
                    onClick={handleExportUniques}
                    className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>تصدير الفريدة فقط (TXT)</span>
                  </button>
                  <button
                    type="button"
                    disabled={importBusy || summary.uniqueCount === 0}
                    onClick={handleSaveUniquesToVault}
                    className="min-h-[38px] px-3.5 py-1.5 rounded-lg border border-sky-300 bg-sky-50 hover:bg-sky-100 disabled:opacity-50 text-sky-900 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>حفظ الفريدة بالخزنة</span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Results Table */}
          <div className="overflow-x-auto border border-slate-200 rounded-lg">
            <table className="w-full text-right text-xs">
              <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="py-2.5 px-3 font-medium">البروكسي</th>
                  <th className="py-2.5 px-3 font-medium">النمط</th>
                  <th className="py-2.5 px-3 font-medium">عناوين الخروج (Exit IPs)</th>
                  <th className="py-2.5 px-3 font-medium">تغير الـ IP</th>
                  <th className="py-2.5 px-3 font-medium">الكمون</th>
                  <th className="py-2.5 px-3 font-medium">النتيجة</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filteredResults.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-3 font-mono-tabular font-medium text-slate-900 whitespace-nowrap">
                      <span dir="ltr" className="inline-block">
                        {row.protocol}://{row.host}:{row.port}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      {row.proxyType === 'rotational'
                        ? 'تبادلي (Rotational)'
                        : row.proxyType === 'sticky'
                        ? 'ثابت (Sticky)'
                        : 'غير محدد'}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600">
                      {row.exitIps.length > 0 ? (
                        <span dir="ltr" className="font-mono-tabular inline-block">
                          {row.exitIps.join(', ')}
                        </span>
                      ) : (
                        <span>{row.error || '—'}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono-tabular whitespace-nowrap">
                      {row.probesSent > 0 ? `${row.rotationRatePct}% (${row.probesSucceeded}/${row.probesSent})` : '—'}
                    </td>
                    <td className="py-2.5 px-3 font-mono-tabular whitespace-nowrap">
                      {row.avgLatencyMs > 0 ? `${row.avgLatencyMs}ms` : '—'}
                    </td>
                    <td className="py-2.5 px-3 font-semibold whitespace-nowrap">
                      <span
                        className={
                          row.status === 'unique'
                            ? 'text-emerald-700'
                            : row.status === 'duplicate'
                            ? 'text-amber-700'
                            : 'text-rose-700'
                        }
                      >
                        {row.status === 'unique' ? 'فريد ✓' : row.status === 'duplicate' ? 'مكرر' : 'خطأ'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
};
