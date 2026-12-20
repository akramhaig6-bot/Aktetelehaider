import React, { useCallback, useEffect, useState } from 'react';
import { ShieldAlert, Save } from 'lucide-react';
import { apiFetch } from '../../../lib/apiClient';
import { DEFAULT_HEALTH_POLICY, type HealthPolicyConfig } from '../../../engine/operationsLogic';

interface AccountHealthRow {
  id: string;
  displayName: string;
  phone: string;
  state: string;
  score: number;
  circuitState: 'closed' | 'half_open' | 'open';
  band: {
    labelAr: string;
    allowFullAutomation: boolean;
    allowBulkColdSend: boolean;
    allowGroupJoin: boolean;
    allowOutbound: boolean;
    proportionalBudgetPct: number;
    requiresRewarm: boolean;
  };
}

interface HealthHistoryRow {
  id: number;
  account_id: string;
  health_score: number;
  risk_score: number;
  circuit_state: string;
  delta: number;
  reason: string;
  recorded_at: string;
}

export const HealthPolicyPanel: React.FC = () => {
  const [policy, setPolicy] = useState<HealthPolicyConfig>(DEFAULT_HEALTH_POLICY);
  const [accounts, setAccounts] = useState<AccountHealthRow[]>([]);
  const [history, setHistory] = useState<HealthHistoryRow[]>([]);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    const res = await apiFetch('/api/ops/health/policy');
    if (res.ok) {
      const d = await res.json();
      if (d.policy) setPolicy(d.policy);
      setAccounts(d.accounts ?? []);
      setHistory(d.history ?? []);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async () => {
    setSaving(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/ops/health/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(policy),
      });
      if (res.ok) {
        setNotice('تم حفظ سياسة الصحة وأوزان الخصومات وقاطع الدائرة.');
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5 mt-6">
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-sky-600" />
            <h3 className="text-sm font-bold text-slate-900">أوزان خصومات درجة الصحة وقاطع الدائرة (Circuit Breaker)</h3>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={handleSave}
            className="min-h-[36px] px-3 rounded-lg bg-slate-900 text-white text-xs font-semibold flex items-center gap-1.5"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'جاري الحفظ...' : 'حفظ السياسة'}
          </button>
        </div>
        {notice && <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800">{notice}</div>}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 text-xs">
          {(
            [
              ['floodWaitDeduction', 'خصم FloodWait', 0, 100, 'نقطة'],
              ['floodWaitCap', 'سقف خصم FloodWait', 0, 100, 'نقطة'],
              ['spamReportDeduction', 'خصم بلاغ إزعاج', 0, 100, 'نقطة'],
              ['spamReportCap', 'سقف خصم البلاغات', 0, 100, 'نقطة'],
              ['failedCheckDeduction', 'خصم فشل الفحص', 0, 100, 'نقطة'],
              ['authKeyErrorDeduction', 'خصم خطأ AuthKey', 0, 100, 'نقطة'],
              ['cleanCheckRecovery', 'استعادة الفحص السليم', 0, 50, 'نقطة'],
              ['minProportionalBudgetPct', 'الحد الأدنى للميزانية المتناسبة', 10, 100, '%'],
              ['autoRewarmThreshold', 'عتبة العودة للتسخين', 0, 95, 'درجة'],
              ['autoStopConsecutiveErrors', 'حد الأخطاء المتتالية', 0, 100, 'خطأ'],
              ['autoStopFloodsPerHour', 'حد FloodWait في الساعة', 0, 50, 'مرة/س'],
              ['auditIntervalHours', 'فاصل التدقيق الدوري', 1, 72, 'ساعة'],
              ['bandFullMin', 'حد نطاق الأتمتة الكاملة', 10, 100, 'درجة'],
              ['bandNoBulkMin', 'حد نطاق منع الجماعي البارد', 5, 99, 'درجة'],
              ['bandNoJoinMin', 'حد نطاق منع الانضمام', 1, 98, 'درجة'],
            ] as const
          ).map(([key, label, min, max, unit]) => (
            <label key={key} className="space-y-1 text-slate-600">
              <span className="flex items-center justify-between gap-1">
                <span>{label}</span>
                <span className="text-[10px] text-slate-400 font-mono-tabular">({min}–{max} {unit})</span>
              </span>
              <input
                type="number"
                min={min}
                max={max}
                value={policy[key] ?? (DEFAULT_HEALTH_POLICY[key] ?? 0)}
                onChange={(e) => {
                  const raw = Number(e.target.value);
                  setPolicy((p) => ({
                    ...p,
                    [key]: Number.isFinite(raw) ? Math.max(min, Math.min(max, raw)) : min,
                  }));
                }}
                className="w-full h-9 px-2.5 border border-slate-300 rounded-lg text-slate-900 font-mono-tabular"
              />
            </label>
          ))}
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <h3 className="text-sm font-bold text-slate-900">مصفوفة أهلية النطاقات وحالة قاطع الدائرة</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-right">
            <thead className="border-b border-slate-200 text-slate-500">
              <tr>
                <th className="py-2 px-2">الحساب</th>
                <th className="py-2 px-2">الدرجة</th>
                <th className="py-2 px-2">قاطع الدائرة</th>
                <th className="py-2 px-2">النطاق والأهلية</th>
                <th className="py-2 px-2">الميزانية المتناسبة</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {accounts.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-4 text-center text-slate-500">لا توجد حسابات مسجلة لعرض نطاقات الأهلية.</td>
                </tr>
              ) : (
                accounts.map((a) => (
                  <tr key={a.id}>
                    <td className="py-2 px-2 font-semibold text-slate-900">{a.displayName}</td>
                    <td className="py-2 px-2 font-mono-tabular">{a.score}/100</td>
                    <td className="py-2 px-2">
                      <span className={a.circuitState === 'closed' ? 'text-emerald-700 font-semibold' : a.circuitState === 'open' ? 'text-rose-700 font-semibold' : 'text-amber-700 font-semibold'}>
                        {a.circuitState === 'closed' ? 'مغلق (يعمل)' : a.circuitState === 'open' ? 'مفتوح (موقوف)' : 'نصف مفتوح (حذر)'}
                      </span>
                    </td>
                    <td className="py-2 px-2 text-slate-700">{a.band.labelAr}</td>
                    <td className="py-2 px-2 font-mono-tabular">{a.band.proportionalBudgetPct}%</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 5-Band Reference Matrix + Health History */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <h3 className="text-sm font-bold text-slate-900">جدول مرجعي لنطاقات الدرجة والأهلية</h3>
          <div className="divide-y divide-slate-100 text-xs">
            {[
              [`${policy.bandFullMin ?? 80}–100`, 'كامل الأتمتة مسموحة', 'ميزانية 100%', 'text-emerald-700'],
              [`${policy.bandNoBulkMin ?? 50}–${Math.max(0, (policy.bandFullMin ?? 80) - 1)}`, 'منع الإرسال الجماعي البارد الجديد', `ميزانية متناسبة (≥ ${policy.minProportionalBudgetPct}%)`, 'text-sky-700'],
              [`${policy.bandNoJoinMin ?? 25}–${Math.max(0, (policy.bandNoBulkMin ?? 50) - 1)}`, 'منع الإرسال الجماعي والانضمام للمجموعات', `إعادة تسخين إلزامية (< ${policy.autoRewarmThreshold})`, 'text-amber-700'],
              [`1–${Math.max(1, (policy.bandNoJoinMin ?? 25) - 1)}`, 'إيقاف الإرسال الصادر بالكامل', 'فحص واسترداد فقط', 'text-orange-700'],
              ['0', 'تعليق كامل', 'حظر مؤقت أو نهائي', 'text-rose-700'],
            ].map(([range, rule, budget, color]) => (
              <div key={range} className="py-2 flex items-center justify-between gap-2">
                <div>
                  <span className={`font-mono-tabular font-bold ${color}`}>{range}</span>
                  <span className="text-slate-700 ms-2">{rule}</span>
                </div>
                <span className="text-slate-500 whitespace-nowrap">{budget}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900">سجل تطور درجة الصحة ({history.length})</h3>
            <button
              type="button"
              onClick={async () => {
                const res = await apiFetch('/api/ops/health/snapshot', { method: 'POST' });
                if (res.ok) {
                  const d = await res.json();
                  setHistory(d.history ?? []);
                  setNotice(`تم تسجيل لقطة صحية لـ ${d.recorded} حساب.`);
                }
              }}
              className="text-xs font-semibold text-sky-700 hover:underline"
            >
              تسجيل لقطة الآن
            </button>
          </div>
          {history.length === 0 ? (
            <p className="text-xs text-slate-500 py-2">لا توجد لقطات مسجلة بعد — اضغط «تسجيل لقطة الآن» بعد ربط الحسابات.</p>
          ) : (
            <div className="divide-y divide-slate-100 text-xs max-h-48 overflow-y-auto">
              {history.slice(0, 15).map((h) => (
                <div key={h.id} className="py-2 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-slate-900 font-mono-tabular">
                      {h.account_id} · صحة {h.health_score}% · مخاطرة {h.risk_score}%
                    </div>
                    <div className="text-slate-500">{h.reason} · {h.circuit_state}</div>
                  </div>
                  <span className="text-[11px] font-mono-tabular text-slate-400">{h.recorded_at}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
