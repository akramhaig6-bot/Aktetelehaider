import React, { useCallback, useEffect, useState } from 'react';
import { Layers, Plus, RefreshCw, Server, Sparkles, Trash2 } from 'lucide-react';
import { apiFetch } from '../../../lib/apiClient';

interface ProxyPoolRow {
  id: string;
  name: string;
  country: string;
  proxy_type: string;
  max_accounts_per_proxy: number;
  rotation_mode: string;
  campaign_label: string;
}

interface ProxyProviderRow {
  id: string;
  name: string;
  plan_name: string;
  proxy_type: string;
  sharing_mode: string;
  max_users_per_port: number;
  monthly_cost_usd: number;
  expires_at: string | null;
  balance_note: string;
  traffic_used_gb: number;
  traffic_limit_gb: number;
}

interface ProxyCheckHistoryRow {
  id: number;
  proxy_id: string;
  status: string;
  latency_ms: number | null;
  telegram_ok: number;
  exit_ip: string | null;
  country: string | null;
  reason_code: string | null;
  checked_at: string;
}

interface SmartDistributePreview {
  assignments: Array<{ accountId: string; displayName: string; proxyId: string; proxyHost: string }>;
  coverage: { coveragePct: number; uncoveredAccounts: number };
  dryRun: boolean;
}

export const ProxyHubExtensionsPanel: React.FC<{ onRefreshState: () => Promise<void> }> = ({ onRefreshState }) => {
  const [pools, setPools] = useState<ProxyPoolRow[]>([]);
  const [providers, setProviders] = useState<ProxyProviderRow[]>([]);
  const [history, setHistory] = useState<ProxyCheckHistoryRow[]>([]);
  const [poolName, setPoolName] = useState('');
  const [poolCountry, setPoolCountry] = useState('');
  const [poolType, setPoolType] = useState('residential');
  const [poolMaxAcc, setPoolMaxAcc] = useState(3);
  const [poolRotation, setPoolRotation] = useState('sticky');

  const [provName, setProvName] = useState('');
  const [provPlan, setProvPlan] = useState('');
  const [provCost, setProvCost] = useState(0);
  const [provExpiry, setProvExpiry] = useState('');

  const [maxPerProxy, setMaxPerProxy] = useState(3);
  const [distResult, setDistResult] = useState<SmartDistributePreview | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [pRes, prRes, hRes] = await Promise.all([
        apiFetch('/api/ops/proxies/pools'),
        apiFetch('/api/ops/proxies/providers'),
        apiFetch('/api/ops/proxies/history'),
      ]);
      const errs: string[] = [];
      if (pRes.ok) {
        const d = await pRes.json();
        setPools(d.pools ?? []);
      } else {
        errs.push('تعذر تحميل مجمعات البروكسيات');
      }
      if (prRes.ok) {
        const d = await prRes.json();
        setProviders(d.providers ?? []);
      } else {
        errs.push('تعذر تحميل مزودي البروكسيات');
      }
      if (hRes.ok) {
        const d = await hRes.json();
        setHistory(d.history ?? []);
      } else {
        errs.push('تعذر تحميل سجل الفحص');
      }
      if (errs.length > 0) setError(errs.join('، '));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحميل بيانات مجمعات البروكسيات.');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSavePool = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!poolName.trim()) {
      setError('أدخل اسم مجمع البروكسيات أولاً.');
      return;
    }
    const res = await apiFetch('/api/ops/proxies/pools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: poolName.trim(),
        country: poolCountry.trim(),
        proxyType: poolType,
        maxAccountsPerProxy: poolMaxAcc,
        rotationMode: poolRotation,
      }),
    });
    const d = await res.json();
    if (!res.ok) return setError(d.error || 'تعذر حفظ المجمع.');
    setPools(d.pools ?? []);
    setPoolName('');
    setPoolCountry('');
    setNotice('تم حفظ مجمع البروكسيات بنجاح.');
  };

  const handleDeletePool = async (id: string) => {
    const res = await apiFetch(`/api/ops/proxies/pools/${id}`, { method: 'DELETE' });
    if (res.ok) {
      const d = await res.json();
      setPools(d.pools ?? []);
    }
  };

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!provName.trim()) {
      setError('أدخل اسم مزود البروكسي.');
      return;
    }
    const res = await apiFetch('/api/ops/proxies/providers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: provName.trim(),
        planName: provPlan.trim(),
        monthlyCostUsd: Number(provCost) || 0,
        expiresAt: provExpiry || null,
      }),
    });
    const d = await res.json();
    if (!res.ok) return setError(d.error || 'تعذر حفظ المزود.');
    setProviders(d.providers ?? []);
    setProvName('');
    setProvPlan('');
    setProvCost(0);
    setProvExpiry('');
    setNotice('تم حفظ سجل مزود البروكسي.');
  };

  const handleDeleteProvider = async (id: string) => {
    const res = await apiFetch(`/api/ops/proxies/providers/${id}`, { method: 'DELETE' });
    if (res.ok) {
      const d = await res.json();
      setProviders(d.providers ?? []);
    }
  };

  const handleSmartDistribute = async (dryRun: boolean) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch('/api/ops/proxies/smart-distribute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxAccountsPerProxy: maxPerProxy, requireOnline: true, dryRun }),
      });
      const d = await res.json();
      if (!res.ok) {
        setError(d.error || 'تعذر تنفيذ التوزيع الذكي.');
        return;
      }
      setDistResult(d);
      if (!dryRun) {
        await onRefreshState();
        setNotice(`تم ربط ${d.assignments.length} حساباً بالبروكسيات السليمة (نسبة التغطية: ${d.coverage.coveragePct}%).`);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5 mt-6">
      {notice && <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800">{notice}</div>}
      {error && <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800">{error}</div>}

      {/* Smart Distribution */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-sky-600" />
            <h3 className="text-sm font-bold text-slate-900">التوزيع الذكي وتغطية الحسابات</h3>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-xs text-slate-600 flex items-center gap-1.5">
              سقف الحسابات/بروكسي
              <input
                type="number"
                min={1}
                max={20}
                value={maxPerProxy}
                onChange={(e) => setMaxPerProxy(Number(e.target.value) || 1)}
                className="w-16 h-9 px-2 border border-slate-300 rounded-lg text-xs"
              />
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => handleSmartDistribute(true)}
              className="min-h-[36px] px-3 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              معاينة (Dry-Run)
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => handleSmartDistribute(false)}
              className="min-h-[36px] px-3 rounded-lg bg-sky-600 text-white text-xs font-semibold hover:bg-sky-700"
            >
              تطبيق التوزيع الذكي
            </button>
          </div>
        </div>
        {distResult && (
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs space-y-1">
            <div className="font-semibold text-slate-900">
              {distResult.dryRun ? 'معاينة التوزيع:' : 'نتيجة التوزيع:'} {distResult.assignments.length} عملية ربط · التغطية المتوقعة: {distResult.coverage.coveragePct}% · بدون بروكسي: {distResult.coverage.uncoveredAccounts}
            </div>
            {distResult.assignments.slice(0, 6).map((a) => (
              <div key={a.accountId} className="text-slate-600 font-mono-tabular">
                {a.displayName} ← {a.proxyHost}
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Proxy Pools */}
        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-sky-600" />
              <h3 className="text-sm font-bold text-slate-900">مجمعات البروكسيات وقواعد التدوير</h3>
            </div>
            <button type="button" onClick={() => void load()} aria-label="تحديث مجمعات البروكسيات" className="text-slate-500 hover:text-slate-900">
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>
          <form onSubmit={handleSavePool} className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            <input
              type="text"
              placeholder="اسم المجمع"
              value={poolName}
              onChange={(e) => setPoolName(e.target.value)}
              className="h-9 px-2.5 border border-slate-300 rounded-lg text-xs"
            />
            <input
              type="text"
              placeholder="الدولة (مثال: SA)"
              value={poolCountry}
              onChange={(e) => setPoolCountry(e.target.value)}
              className="h-9 px-2.5 border border-slate-300 rounded-lg text-xs"
            />
            <select value={poolType} onChange={(e) => setPoolType(e.target.value)} className="h-9 px-2 border border-slate-300 rounded-lg text-xs">
              <option value="residential">سكني</option>
              <option value="mobile">محمول</option>
              <option value="isp">ISP</option>
              <option value="datacenter">مركز بيانات</option>
            </select>
            <select value={poolRotation} onChange={(e) => setPoolRotation(e.target.value)} className="h-9 px-2 border border-slate-300 rounded-lg text-xs">
              <option value="sticky">ثابت</option>
              <option value="round_robin">دوري</option>
              <option value="random">عشوائي</option>
              <option value="rotating_res">سكني متغير</option>
            </select>
            <input
              type="number"
              min={1}
              max={20}
              value={poolMaxAcc}
              onChange={(e) => setPoolMaxAcc(Number(e.target.value) || 1)}
              className="h-9 px-2.5 border border-slate-300 rounded-lg text-xs"
              aria-label="الحد الأقصى للحسابات"
            />
            <button type="submit" className="h-9 px-3 rounded-lg bg-slate-900 text-white text-xs font-semibold flex items-center justify-center gap-1">
              <Plus className="w-3.5 h-3.5" />
              إضافة مجمع
            </button>
          </form>
          <div className="divide-y divide-slate-100 text-xs">
            {pools.length === 0 ? (
              <p className="text-slate-500 py-3">لا توجد مجمعات بروكسيات مضافة بعد.</p>
            ) : (
              pools.map((p) => (
                <div key={p.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-slate-900">{p.name}</div>
                    <div className="text-slate-500">
                      {p.proxy_type} · {p.rotation_mode} · حد {p.max_accounts_per_proxy} حسابات {p.country ? `· ${p.country}` : ''}
                    </div>
                  </div>
                  <button type="button" onClick={() => handleDeletePool(p.id)} aria-label={`حذف ${p.name}`} className="p-1.5 text-slate-400 hover:text-rose-600">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Proxy Providers */}
        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-sky-600" />
            <h3 className="text-sm font-bold text-slate-900">سجل مزودي البروكسيات وتنبيهات الانتهاء</h3>
          </div>
          <form onSubmit={handleSaveProvider} className="grid grid-cols-2 gap-2">
            <input
              type="text"
              placeholder="اسم المزود"
              value={provName}
              onChange={(e) => setProvName(e.target.value)}
              className="h-9 px-2.5 border border-slate-300 rounded-lg text-xs"
            />
            <input
              type="text"
              placeholder="الباقة / الخطة"
              value={provPlan}
              onChange={(e) => setProvPlan(e.target.value)}
              className="h-9 px-2.5 border border-slate-300 rounded-lg text-xs"
            />
            <input
              type="number"
              min={0}
              step="0.01"
              placeholder="التكلفة الشهرية ($)"
              value={provCost || ''}
              onChange={(e) => setProvCost(Number(e.target.value) || 0)}
              className="h-9 px-2.5 border border-slate-300 rounded-lg text-xs"
            />
            <input
              type="date"
              value={provExpiry}
              onChange={(e) => setProvExpiry(e.target.value)}
              aria-label="تاريخ الانتهاء"
              className="h-9 px-2.5 border border-slate-300 rounded-lg text-xs"
            />
            <button type="submit" className="col-span-2 h-9 px-3 rounded-lg bg-slate-900 text-white text-xs font-semibold flex items-center justify-center gap-1">
              <Plus className="w-3.5 h-3.5" />
              حفظ مزود البروكسي
            </button>
          </form>
          <div className="divide-y divide-slate-100 text-xs">
            {providers.length === 0 ? (
              <p className="text-slate-500 py-3">لا يوجد مزودو بروكسي مسجلون بعد.</p>
            ) : (
              providers.map((pr) => (
                <div key={pr.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-slate-900">{pr.name} {pr.plan_name ? `— ${pr.plan_name}` : ''}</div>
                    <div className="text-slate-500 font-mono-tabular">
                      ${pr.monthly_cost_usd}/شهر {pr.expires_at ? `· ينتهي: ${pr.expires_at}` : ''}
                    </div>
                  </div>
                  <button type="button" onClick={() => handleDeleteProvider(pr.id)} aria-label={`حذف ${pr.name}`} className="p-1.5 text-slate-400 hover:text-rose-600">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Proxy Check History */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-900">سجل تاريخ فحص البروكسيات ({history.length})</h3>
          <button type="button" onClick={() => void load()} className="text-xs text-sky-700 hover:underline font-semibold">
            تحديث السجل
          </button>
        </div>
        {history.length === 0 ? (
          <p className="text-xs text-slate-500 py-2">لا توجد سجلات فحص تاريخية مسجلة بعد — ستظهر تلقائياً بعد فحص البروكسيات.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-right">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2 px-3">معرف البروكسي</th>
                  <th className="py-2 px-3">الحالة</th>
                  <th className="py-2 px-3">الاستجابة</th>
                  <th className="py-2 px-3">وصول تيليغرام</th>
                  <th className="py-2 px-3">IP الخروج / الدولة</th>
                  <th className="py-2 px-3">السبب</th>
                  <th className="py-2 px-3">التاريخ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono-tabular">
                {history.slice(0, 20).map((h) => (
                  <tr key={h.id}>
                    <td className="py-2 px-3 text-slate-900">{h.proxy_id}</td>
                    <td className="py-2 px-3">{h.status}</td>
                    <td className="py-2 px-3">{h.latency_ms ?? '—'}ms</td>
                    <td className="py-2 px-3">{h.telegram_ok ? 'نعم' : 'لا'}</td>
                    <td className="py-2 px-3">{h.exit_ip ?? '—'} {h.country ? `(${h.country})` : ''}</td>
                    <td className="py-2 px-3 font-sans text-slate-600">{h.reason_code ?? '—'}</td>
                    <td className="py-2 px-3 text-slate-500">{h.checked_at}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
