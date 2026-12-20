import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Bot, CheckCircle2, FileText, FlaskConical, Trash2 } from 'lucide-react';
import { apiFetch } from '../../../lib/apiClient';
import { auditFirstMessagePolicy } from '../../../engine/operationsLogic';

interface TemplateRow {
  id: string;
  name: string;
  category: string;
  body: string;
}

interface AutoRuleRow {
  id: string;
  name: string;
  match_mode: string;
  pattern: string;
  action: string;
  response_text: string;
  enabled: number;
}

interface SimResult {
  matched: boolean;
  source: string;
  action: string | null;
  optOutKeyword?: string;
  rule: AutoRuleRow | null;
}

const CATEGORY_LABELS: Record<string, string> = {
  all: 'الكل',
  cold_first: 'تواصل أول بارد',
  warm: 'تواصل دافئ',
  reactivation: 'إعادة تنشيط',
  welcome: 'ترحيب',
  snippet: 'رد سريع (Snippet)',
};

const ACTION_LABELS: Record<string, string> = {
  auto_reply: 'رد تلقائي',
  draft: 'صياغة مسودة',
  handoff_human: 'تسليم لمشغل بشري',
  opt_out: 'إلغاء اشتراك واستبعاد',
};

function previewSpintaxSample(text: string): string {
  return text
    .replace(/\{([^{}]+)\}/g, (_m, inner: string) => {
      const opts = inner.split('|').map((s) => s.trim()).filter(Boolean);
      return opts[0] ?? inner;
    })
    .replace(/\{\{?الاسم\}?\}/g, 'أحمد')
    .replace(/\{\{?name\}?\}/gi, 'Ahmed');
}

export const OutreachCrmExtensionsPanel: React.FC = () => {
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [rules, setRules] = useState<AutoRuleRow[]>([]);
  const [catFilter, setCatFilter] = useState('all');

  const [tplName, setTplName] = useState('');
  const [tplCat, setTplCat] = useState('cold_first');
  const [tplBody, setTplBody] = useState('');

  const [ruleName, setRuleName] = useState('');
  const [ruleMode, setRuleMode] = useState<'contains' | 'exact' | 'regex' | 'any'>('contains');
  const [rulePattern, setRulePattern] = useState('');
  const [ruleAction, setRuleAction] = useState<'auto_reply' | 'draft' | 'handoff_human' | 'opt_out'>('auto_reply');
  const [ruleReply, setRuleReply] = useState('');

  const [simMessage, setSimMessage] = useState('مرحباً، كم السعر؟');
  const [simResult, setSimResult] = useState<SimResult | null>(null);
  const [simBusy, setSimBusy] = useState(false);

  const load = useCallback(async () => {
    const [tRes, rRes] = await Promise.all([
      apiFetch('/api/ops/messaging/templates'),
      apiFetch('/api/ops/messaging/auto-responder-rules'),
    ]);
    if (tRes.ok) setTemplates((await tRes.json()).templates ?? []);
    if (rRes.ok) setRules((await rRes.json()).rules ?? []);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const audit = tplBody.trim() ? auditFirstMessagePolicy(tplBody) : null;
  const spintaxPreview = tplBody.trim() ? previewSpintaxSample(tplBody) : '';

  const filteredTemplates = useMemo(
    () => (catFilter === 'all' ? templates : templates.filter((t) => t.category === catFilter)),
    [templates, catFilter]
  );

  const runSimulator = async () => {
    if (!simMessage.trim()) return;
    setSimBusy(true);
    try {
      const res = await apiFetch('/api/ops/messaging/simulate-responder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: simMessage }),
      });
      if (res.ok) setSimResult(await res.json());
    } finally {
      setSimBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 mt-6">
      {/* Templates & First-Message Policy Checker */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2">
          <FileText className="w-4 h-4 text-sky-600" />
          <h3 className="text-sm font-bold text-slate-900">مكتبة القوالب ومدقق سياسة الرسالة الأولى</h3>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!tplName.trim() || !tplBody.trim()) return;
            const r = await apiFetch('/api/ops/messaging/templates', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: tplName, category: tplCat, body: tplBody }),
            });
            if (r.ok) {
              setTemplates((await r.json()).templates ?? []);
              setTplName('');
              setTplBody('');
            }
          }}
          className="space-y-2 text-xs"
        >
          <div className="grid grid-cols-2 gap-2">
            <input placeholder="اسم القالب" value={tplName} onChange={(e) => setTplName(e.target.value)} className="h-9 px-2.5 border border-slate-300 rounded-lg" />
            <select value={tplCat} onChange={(e) => setTplCat(e.target.value)} className="h-9 px-2 border border-slate-300 rounded-lg">
              <option value="cold_first">تواصل أول بارد</option>
              <option value="warm">تواصل دافئ</option>
              <option value="reactivation">إعادة تنشيط</option>
              <option value="welcome">ترحيب</option>
              <option value="snippet">رد سريع (Snippet)</option>
            </select>
          </div>
          <textarea
            rows={3}
            placeholder="نص القالب (يدعم Spintax مثل {أهلاً|مرحباً} {{الاسم}})"
            value={tplBody}
            onChange={(e) => setTplBody(e.target.value)}
            className="w-full p-2.5 border border-slate-300 rounded-lg"
          />
          {spintaxPreview && spintaxPreview !== tplBody.trim() && (
            <div className="p-2 rounded-lg bg-sky-50 border border-sky-200 text-sky-900">
              <div className="font-semibold mb-0.5">معاينة Spintax والمتغيرات:</div>
              <div>{spintaxPreview}</div>
            </div>
          )}
          {audit && (
            <div className={`p-2.5 rounded-lg border text-xs space-y-1 ${audit.passed ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-900'}`}>
              <div className="font-semibold flex items-center gap-1.5">
                {audit.passed ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
                درجة سلامة الرسالة الأولى: {audit.score}/100 ({audit.charCount} حرف · {audit.lineCount} أسطر)
              </div>
              {audit.warnings.map((w) => (
                <div key={w}>• {w}</div>
              ))}
            </div>
          )}
          <button type="submit" className="w-full h-9 rounded-lg bg-slate-900 text-white font-semibold">حفظ القالب</button>
        </form>

        {/* Category Filter */}
        <div className="flex flex-wrap gap-1 pt-2 border-t border-slate-100">
          {Object.entries(CATEGORY_LABELS).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setCatFilter(id)}
              className={`px-2 py-1 rounded text-[11px] font-semibold transition-colors ${
                catFilter === id ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="divide-y divide-slate-100 text-xs max-h-48 overflow-y-auto">
          {filteredTemplates.length === 0 ? (
            <p className="text-slate-500 py-2">لا توجد قوالب مطابقة لهذا التصنيف.</p>
          ) : (
            filteredTemplates.map((t) => (
              <div key={t.id} className="py-2 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold text-slate-900">
                    {t.name} <span className="text-slate-400 font-normal">({CATEGORY_LABELS[t.category] ?? t.category})</span>
                  </div>
                  <p className="text-slate-600 truncate">{t.body}</p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const r = await apiFetch(`/api/ops/messaging/templates/${t.id}`, { method: 'DELETE' });
                    if (r.ok) setTemplates((await r.json()).templates ?? []);
                  }}
                  aria-label={`حذف ${t.name}`}
                  className="text-slate-400 hover:text-rose-600 p-1"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Auto-Responder, Opt-Out Rules & Live Simulator */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Bot className="w-4 h-4 text-sky-600" />
          <h3 className="text-sm font-bold text-slate-900">قواعد الرد الآلي والتسليم للبشر وإلغاء الاشتراك</h3>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!ruleName.trim()) return;
            const r = await apiFetch('/api/ops/messaging/auto-responder-rules', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: ruleName,
                matchMode: ruleMode,
                pattern: rulePattern,
                action: ruleAction,
                responseText: ruleReply,
              }),
            });
            if (r.ok) {
              setRules((await r.json()).rules ?? []);
              setRuleName('');
              setRulePattern('');
              setRuleReply('');
            }
          }}
          className="space-y-2 text-xs"
        >
          <div className="grid grid-cols-2 gap-2">
            <input placeholder="اسم القاعدة" value={ruleName} onChange={(e) => setRuleName(e.target.value)} className="h-9 px-2.5 border border-slate-300 rounded-lg" />
            <select value={ruleMode} onChange={(e) => setRuleMode(e.target.value as typeof ruleMode)} className="h-9 px-2 border border-slate-300 rounded-lg">
              <option value="contains">يحتوي على</option>
              <option value="exact">مطابقة تامة</option>
              <option value="regex">تعبير نمطي (Regex)</option>
              <option value="any">أي رسالة</option>
            </select>
            <input placeholder="الكلمة أو النمط" value={rulePattern} onChange={(e) => setRulePattern(e.target.value)} className="h-9 px-2.5 border border-slate-300 rounded-lg" />
            <select value={ruleAction} onChange={(e) => setRuleAction(e.target.value as typeof ruleAction)} className="h-9 px-2 border border-slate-300 rounded-lg">
              <option value="auto_reply">رد تلقائي</option>
              <option value="draft">صياغة مسودة</option>
              <option value="handoff_human">تسليم لمشغل بشري</option>
              <option value="opt_out">إلغاء اشتراك واستبعاد</option>
            </select>
          </div>
          <input placeholder="نص الرد (عند تفعيل الرد التلقائي)" value={ruleReply} onChange={(e) => setRuleReply(e.target.value)} className="w-full h-9 px-2.5 border border-slate-300 rounded-lg" />
          <button type="submit" className="w-full h-9 rounded-lg bg-slate-900 text-white font-semibold">حفظ القاعدة</button>
        </form>

        <div className="divide-y divide-slate-100 text-xs max-h-40 overflow-y-auto">
          {rules.length === 0 ? (
            <p className="text-slate-500 py-2">لا توجد قواعد رد آلي بعد.</p>
          ) : (
            rules.map((r) => (
              <div key={r.id} className="py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold text-slate-900">
                    {r.name} · <span className="text-sky-700">{ACTION_LABELS[r.action] ?? r.action}</span>
                  </div>
                  <div className="text-slate-500">{r.match_mode}: «{r.pattern || '*'}»</div>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await apiFetch(`/api/ops/messaging/auto-responder-rules/${r.id}`, { method: 'DELETE' });
                    if (res.ok) setRules((await res.json()).rules ?? []);
                  }}
                  aria-label={`حذف ${r.name}`}
                  className="text-slate-400 hover:text-rose-600 p-1"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))
          )}
        </div>

        {/* Live Auto-Responder & Opt-Out Simulator */}
        <div className="pt-3 border-t border-slate-200 space-y-2 text-xs">
          <div className="flex items-center gap-1.5 font-bold text-slate-800">
            <FlaskConical className="w-3.5 h-3.5 text-sky-600" />
            محاكي الرد الآلي وحارس إلغاء الاشتراك
          </div>
          <div className="flex gap-2">
            <input
              value={simMessage}
              onChange={(e) => setSimMessage(e.target.value)}
              placeholder="جرّب رسالة واردة (مثال: توقف أو كم السعر؟)"
              className="flex-1 h-9 px-2.5 border border-slate-300 rounded-lg"
            />
            <button
              type="button"
              disabled={simBusy}
              onClick={runSimulator}
              className="h-9 px-3 rounded-lg bg-sky-600 text-white font-semibold hover:bg-sky-700 disabled:opacity-50"
            >
              {simBusy ? 'جاري الفحص...' : 'محاكاة'}
            </button>
          </div>
          {simResult && (
            <div
              className={`p-2.5 rounded-lg border space-y-1 ${
                simResult.source === 'opt_out_guard'
                  ? 'bg-rose-50 border-rose-200 text-rose-900'
                  : simResult.matched
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-slate-50 border-slate-200 text-slate-700'
              }`}
            >
              {simResult.source === 'opt_out_guard' ? (
                <div className="font-semibold">
                  تم التقاط كلمة إلغاء اشتراك («{simResult.optOutKeyword}») — يُستبعد المستلم فوراً ويتوقف الإرسال.
                </div>
              ) : simResult.matched && simResult.rule ? (
                <>
                  <div className="font-semibold">
                    طابقت القاعدة «{simResult.rule.name}» → الإجراء: {ACTION_LABELS[simResult.action ?? ''] ?? simResult.action}
                  </div>
                  {simResult.rule.response_text && <div>الرد المقترح: {simResult.rule.response_text}</div>}
                </>
              ) : (
                <div>لم تطابق الرسالة أي قاعدة أو كلمة إلغاء اشتراك — تُحوّل للمشغل البشري.</div>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
