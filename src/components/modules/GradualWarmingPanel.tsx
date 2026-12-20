import React, { useMemo, useState } from 'react';
import { Calendar, Play, Trash2 } from 'lucide-react';
import {
  calculateWarmingCompletionPct,
  getWarmingDaySpec,
  getWarmingPhaseLabelAr,
} from '../../engine/warmingAndScraperLogic';
import type { TelegramAccount, WarmingPlanProgress, WarmingPlanType } from '../../types/omni';
import { apiFetch } from '../../lib/apiClient';

interface GradualWarmingPanelProps {
  accounts: TelegramAccount[];
  warmingPlans: WarmingPlanProgress[];
  onRefreshState: () => Promise<void>;
}

export const GradualWarmingPanel: React.FC<GradualWarmingPanelProps> = ({
  accounts,
  warmingPlans,
  onRefreshState,
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [planType, setPlanType] = useState<WarmingPlanType>('14d');
  const [customPlanDays, setCustomPlanDays] = useState<number>(14);
  const [cooldownHours, setCooldownHours] = useState<number>(23);
  const [busy, setBusy] = useState(false);
  const [execAccountId, setExecAccountId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // B9: Enhanced warming additive options
  const [customDays, setCustomDays] = useState<number>(3);
  const [intensity, setIntensity] = useState<'light' | 'medium' | 'high'>('light');
  const [warmToggles, setWarmToggles] = useState({
    readChannels: true,
    react: true,
    joinGroups: true,
    p2pChat: true,
    updateAvatarBio: false,
    randomContacts: false,
    gradualNameChange: false,
    replyMessages: true,
  });
  const [closingReport, setClosingReport] = useState<
    Array<{ accountId: string; phone: string; before: number; after: number; opsPlanned: number }>
  >([]);

  const accountMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleAssignPlans = async () => {
    const targetIds = selectedIds.length > 0 ? selectedIds : accounts[0] ? [accounts[0].id] : [];
    if (targetIds.length === 0) {
      setErrorMsg('اختر حساباً واحداً على الأقل.');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch('/api/warmer/plans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountIds: targetIds,
          planType,
          customTotalDays: customPlanDays,
          cooldownHours,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تفعيل خطة التسخين.');
      await onRefreshState();
      setSelectedIds([]);
      setStatusMsg(`تم تعيين خطة التسخين (${customPlanDays} يوماً / فاصل ${cooldownHours} ساعة) لـ ${targetIds.length} حساب.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل تفعيل الخطة.');
    } finally {
      setBusy(false);
    }
  };

  const handleRunEnhancedWarming = async () => {
    const targetIds = selectedIds.length > 0 ? selectedIds : accounts[0] ? [accounts[0].id] : [];
    if (targetIds.length === 0) {
      setErrorMsg('اختر حساباً واحداً على الأقل.');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch('/api/warmer/enhanced-run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountIds: targetIds,
          durationDays: customDays,
          intensity,
          toggles: warmToggles,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تشغيل التسخين المعزز.');
      setClosingReport(data.report ?? []);
      await onRefreshState();
      setStatusMsg(`اكتملت دورة التسخين المعزز (${customDays} يوم / كثافة ${intensity}) مع الالتزام بالسقف اليومي للمرحلة.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل التسخين المعزز.');
    } finally {
      setBusy(false);
    }
  };

  const handleExecuteToday = async (accountId: string) => {
    setExecAccountId(accountId);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch(`/api/warmer/plans/${encodeURIComponent(accountId)}/execute`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تنفيذ خطوة اليوم.');
      await onRefreshState();
      setStatusMsg(
        `تم تنفيذ اليوم ${data.executedDay} من الخطة بنجاح${
          data.executedLiveMtproto ? ` (قراءة ${data.readPosts} · تفاعل ${data.reactedCount})` : ''
        }.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل تنفيذ خطوة اليوم.');
    } finally {
      setExecAccountId(null);
    }
  };

  const handleDeletePlan = async (accountId: string) => {
    setExecAccountId(accountId);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch(`/api/warmer/plans/${encodeURIComponent(accountId)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر إلغاء الخطة.');
      await onRefreshState();
      setStatusMsg('تم إلغاء خطة التسخين المتدرجة للحساب.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل الحذف.');
    } finally {
      setExecAccountId(null);
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-base font-semibold text-slate-900">
          <Calendar className="w-5 h-5 text-sky-600 shrink-0" />
          <span>خطط التسخين المتدرجة (14 / 21 / 30 يوماً)</span>
        </div>
        <span className="text-xs text-slate-500">
          الخطط النشطة:{' '}
          <strong className="font-mono-tabular text-slate-700">{warmingPlans.length}</strong>
        </span>
      </div>

      <p className="text-xs text-slate-600 leading-relaxed">
        جدولة تصاعدية تلقائية تبدأ بالقراءة الصامتة للقنوات ثم التفاعل الخفيف والربط البيني ثم الانضمام الآمن، وتنفذ في الخلفية كل 24 ساعة أو يدوياً لكل يوم.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
        <div>
          <label htmlFor="gradual-plan-type" className="block text-xs font-medium text-slate-700 mb-1.5">
            قالب الخطة التصاعدية
          </label>
          <select
            id="gradual-plan-type"
            value={planType}
            onChange={(e) => {
              const next = e.target.value as WarmingPlanType;
              setPlanType(next);
              setCustomPlanDays(next === '30d' ? 30 : next === '21d' ? 21 : 14);
            }}
            className="w-full min-h-[44px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
          >
            <option value="14d">خطة 14 يوماً — تسخين سريع قياسي</option>
            <option value="21d">خطة 21 يوماً — تسخين متوازن متوسط</option>
            <option value="30d">خطة 30 يوماً — تسخين عميق للحسابات الجديدة</option>
          </select>
        </div>

        <div>
          <label htmlFor="gradual-plan-days" className="block text-xs font-medium text-slate-700 mb-1.5">
            عدد أيام الخطة (1–90 يوم)
          </label>
          <input
            id="gradual-plan-days"
            type="number"
            min={1}
            max={90}
            value={customPlanDays}
            onChange={(e) => setCustomPlanDays(Math.max(1, Math.min(90, Number(e.target.value) || 14)))}
            className="w-full min-h-[44px] px-3 rounded-lg border border-slate-300 text-sm font-mono-tabular bg-white"
          />
        </div>

        <div>
          <label htmlFor="gradual-plan-cooldown" className="block text-xs font-medium text-slate-700 mb-1.5">
            الفاصل بين كل يوم وآخر (1–168 ساعة)
          </label>
          <input
            id="gradual-plan-cooldown"
            type="number"
            min={1}
            max={168}
            value={cooldownHours}
            onChange={(e) => setCooldownHours(Math.max(1, Math.min(168, Number(e.target.value) || 23)))}
            className="w-full min-h-[44px] px-3 rounded-lg border border-slate-300 text-sm font-mono-tabular bg-white"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() =>
              setSelectedIds((prev) =>
                prev.length === accounts.length ? [] : accounts.map((a) => a.id)
              )
            }
            className="min-h-[44px] px-3.5 py-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0"
          >
            {selectedIds.length === accounts.length && accounts.length > 0
              ? 'إلغاء تحديد الكل'
              : `تحديد كل الحسابات (${accounts.length})`}
          </button>

          <button
            type="button"
            disabled={busy || accounts.length === 0}
            onClick={handleAssignPlans}
            className="min-h-[44px] px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white text-xs font-semibold whitespace-nowrap shrink-0"
          >
            {busy
              ? 'جاري التفعيل...'
              : selectedIds.length > 0
              ? `تفعيل الخطة على ${selectedIds.length} حساب`
              : 'تفعيل الخطة للحساب الأول'}
          </button>
        </div>
      </div>

      {accounts.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-40 overflow-y-auto border border-slate-200 rounded-lg p-2.5">
          {accounts.map((acc) => {
            const checked = selectedIds.includes(acc.id);
            return (
              <label
                key={acc.id}
                className={`flex items-center gap-2 px-2.5 py-2 rounded-md text-xs cursor-pointer transition-colors ${
                  checked ? 'bg-sky-50 text-slate-900' : 'hover:bg-slate-50 text-slate-700'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleSelect(acc.id)}
                  className="w-4 h-4 accent-sky-600 shrink-0"
                />
                <span className="truncate font-medium">{acc.displayName}</span>
                <span dir="ltr" className="font-mono-tabular text-[11px] text-slate-500 mr-auto">
                  {acc.phone}
                </span>
              </label>
            );
          })}
        </div>
      )}

      {statusMsg && <div className="text-xs text-emerald-700 font-medium">{statusMsg}</div>}
      {errorMsg && <div className="text-xs text-rose-700 font-medium">{errorMsg}</div>}

      {/* B9: Enhanced Warming Panel (1/3/7 + Custom, 8 Toggles, 3 Intensities, Live Delta & Report) */}
      <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-bold text-slate-900">التسخين السريع المعزز (مدد مرنة + 8 إجراءات + 3 مستويات كثافة)</div>
          <div className="flex flex-wrap items-center gap-1.5">
            {[1, 3, 7].map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setCustomDays(d)}
                className={`px-2.5 py-1 rounded-lg border font-semibold ${
                  customDays === d ? 'bg-slate-900 text-white border-slate-900' : 'bg-white border-slate-300 text-slate-700'
                }`}
              >
                {d === 1 ? 'يوم واحد' : `${d} أيام`}
              </button>
            ))}
            <input
              type="number"
              min={1}
              max={60}
              aria-label="عدد أيام مخصص"
              value={customDays}
              onChange={(e) => setCustomDays(Math.max(1, Math.min(60, Number(e.target.value) || 1)))}
              className="w-16 px-2 py-1 rounded-lg border border-slate-300 bg-white font-mono-tabular"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {([
            { k: 'readChannels' as const, label: 'قراءة قنوات' },
            { k: 'react' as const, label: 'تفاعلات إيموجي' },
            { k: 'joinGroups' as const, label: 'انضمام متدرج' },
            { k: 'p2pChat' as const, label: 'محادثات P2P' },
            { k: 'updateAvatarBio' as const, label: 'تحديث صورة/نبذة' },
            { k: 'randomContacts' as const, label: 'جهات اتصال عشوائية' },
            { k: 'gradualNameChange' as const, label: 'تغيير اسم تدريجي' },
            { k: 'replyMessages' as const, label: 'رد على الرسائل' },
          ]).map((t) => (
            <label key={t.k} className="inline-flex items-center gap-1.5 p-2 rounded-lg bg-white border border-slate-200 cursor-pointer font-semibold">
              <input
                type="checkbox"
                checked={warmToggles[t.k]}
                onChange={(e) => setWarmToggles({ ...warmToggles, [t.k]: e.target.checked })}
              />
              <span>{t.label}</span>
            </label>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {([
              { id: 'light' as const, label: 'خفيف (5–10/يوم)' },
              { id: 'medium' as const, label: 'متوسط (20–30/يوم)' },
              { id: 'high' as const, label: 'مكثف (50–80/يوم)' },
            ]).map((lvl) => (
              <button
                key={lvl.id}
                type="button"
                onClick={() => setIntensity(lvl.id)}
                className={`px-3 py-1.5 rounded-lg border font-semibold ${
                  intensity === lvl.id ? 'bg-sky-600 text-white border-sky-600' : 'bg-white border-slate-300 text-slate-700'
                }`}
              >
                {lvl.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={busy || accounts.length === 0}
            onClick={() => void handleRunEnhancedWarming()}
            className="min-h-[38px] px-4 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white font-semibold"
          >
            تنفيذ التسخين المعزز الآن
          </button>
        </div>

        {closingReport.length > 0 && (
          <div className="border border-emerald-200 bg-emerald-50/70 rounded-lg p-3 space-y-1.5">
            <div className="font-bold text-emerald-900">التقرير الختامي وتغير مؤشر الصحة</div>
            <div className="flex flex-wrap gap-2">
              {closingReport.map((r) => (
                <span key={r.accountId} className="px-2.5 py-1 rounded bg-white border border-emerald-200 font-mono-tabular">
                  {r.phone}: {r.before}% → <strong className="text-emerald-700">{r.after}%</strong> ({r.opsPlanned} عملية)
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      {warmingPlans.length === 0 ? (
        <div className="border-t border-slate-200 pt-4 text-xs text-slate-500">
          لا توجد خطط تسخين متدرجة نشطة حالياً. حدد الحسابات أعلاه واختر مدة الخطة لتشغيل التسخين التراكمي.
        </div>
      ) : (
        <div className="divide-y divide-slate-200 border-t border-slate-200 pt-2">
          {warmingPlans.map((plan) => {
            const acc = accountMap.get(plan.accountId);
            const pct = calculateWarmingCompletionPct(plan);
            const spec = getWarmingDaySpec(plan);
            const isBusy = execAccountId === plan.accountId;
            return (
              <div key={plan.accountId} className="py-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900">
                      {acc ? acc.displayName : plan.accountId}{' '}
                      {acc && (
                        <span dir="ltr" className="font-mono-tabular text-xs font-normal text-slate-500">
                          {acc.phone}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-600 flex flex-wrap items-center gap-2 mt-0.5">
                      <span>
                        خطة <strong className="font-mono-tabular">{plan.totalDays}</strong> يوماً · اليوم{' '}
                        <strong className="font-mono-tabular">{plan.currentDay}</strong> من{' '}
                        <strong className="font-mono-tabular">{plan.totalDays}</strong>
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{plan.isCompleted ? 'مكتملة' : getWarmingPhaseLabelAr(spec.phase)}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {!plan.isCompleted && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleExecuteToday(plan.accountId)}
                        className="min-h-[38px] px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 whitespace-nowrap"
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>{isBusy ? 'جاري التنفيذ...' : 'تنفيذ خطوة اليوم الآن'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-label={`حذف خطة ${acc?.displayName ?? plan.accountId}`}
                      onClick={() => handleDeletePlan(plan.accountId)}
                      className="min-h-[38px] px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-rose-50 text-slate-600 hover:text-rose-700"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className={`h-full ${plan.isCompleted ? 'bg-emerald-600' : 'bg-sky-600'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>

                <div className="text-[11px] text-slate-600 flex flex-wrap items-center gap-3">
                  <span>قراءة قنوات: <strong className="font-mono-tabular text-slate-800">{spec.channelReads}</strong></span>
                  <span aria-hidden="true">·</span>
                  <span>تفاعلات: <strong className="font-mono-tabular text-slate-800">{spec.reactions}</strong></span>
                  <span aria-hidden="true">·</span>
                  <span>محادثات P2P: <strong className="font-mono-tabular text-slate-800">{spec.meshChats}</strong></span>
                  <span aria-hidden="true">·</span>
                  <span>التقدم: <strong className="font-mono-tabular text-slate-800">{pct}%</strong></span>
                  {plan.lastExecutedAt && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        آخر تنفيذ:{' '}
                        <span dir="ltr" className="font-mono-tabular text-slate-700">
                          {plan.lastExecutedAt.slice(0, 16).replace('T', ' ')}
                        </span>
                      </span>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
