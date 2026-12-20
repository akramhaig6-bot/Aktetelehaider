import React, { useCallback, useEffect, useState } from 'react';
import { Database, Download, GitMerge, Pencil, Plus, Scissors, Trash2, AlertTriangle } from 'lucide-react';
import { apiFetch } from '../../../lib/apiClient';
import type { AudienceLead, ScrapeDatabaseSummary } from '../../../types/omni';

interface ScraperDatabasesPanelProps {
  leads: AudienceLead[];
  onRefreshState: () => Promise<void>;
}

export const ScraperDatabasesPanel: React.FC<ScraperDatabasesPanelProps> = ({ leads, onRefreshState }) => {
  const [dbs, setDbs] = useState<ScrapeDatabaseSummary[]>([]);
  const [newName, setNewName] = useState('');
  const [newTags, setNewTags] = useState('');
  const [newBasis, setNewBasis] = useState<'legitimate_interest' | 'explicit_consent'>('legitimate_interest');

  const [mergeSelected, setMergeSelected] = useState<string[]>([]);
  const [mergeName, setMergeName] = useState('');

  const [subSource, setSubSource] = useState('');
  const [subExclude, setSubExclude] = useState('');
  const [subName, setSubName] = useState('');

  const [splitTarget, setSplitTarget] = useState('__all__');
  const [splitBy, setSplitBy] = useState<'language' | 'country'>('language');

  // Record edit modal
  const [editingLead, setEditingLead] = useState<AudienceLead | null>(null);
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editBio, setEditBio] = useState('');
  const [editTags, setEditTags] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editDbId, setEditDbId] = useState('');

  // Wipe all double confirmation
  const [wipeOpen, setWipeOpen] = useState(false);
  const [wipeConfirmText, setWipeConfirmText] = useState('');

  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const loadDbs = useCallback(async () => {
    try {
      const res = await apiFetch('/api/scraper-hub/databases');
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setDbs(data.databases || []);
      } else {
        setErr(data.error || 'تعذر تحميل قواعد البيانات.');
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذر الاتصال لجلب قواعد البيانات.');
    }
  }, []);

  useEffect(() => {
    void loadDbs();
  }, [loadDbs]);

  const handleCreate = async () => {
    setErr(''); setMsg('');
    if (!newName.trim()) { setErr('أدخل اسم قاعدة البيانات.'); return; }
    const res = await apiFetch('/api/scraper-hub/databases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: newName.trim(),
        tags: newTags.split(/[,،]+/).map((t) => t.trim()).filter(Boolean),
        legalBasis: newBasis,
      }),
    });
    const data = await res.json();
    if (!res.ok) { setErr(data.error || 'تعذر إنشاء القاعدة.'); return; }
    setNewName(''); setNewTags('');
    setMsg('تم إنشاء قاعدة البيانات بنجاح.');
    await loadDbs();
  };

  const handleDelete = async (db: ScrapeDatabaseSummary) => {
    setErr(''); setMsg('');
    const res = await apiFetch(`/api/scraper-hub/databases/${db.id}?deleteLeads=0`, { method: 'DELETE' });
    if (res.ok) {
      setMsg(`تم حذف القاعدة «${db.name}» مع الاحتفاظ بالسجلات.`);
      await Promise.all([loadDbs(), onRefreshState()]);
    }
  };

  const handleMerge = async () => {
    setErr(''); setMsg('');
    if (mergeSelected.length < 2 || !mergeName.trim()) {
      setErr('اختر قاعدتين على الأقل واكتب اسماً للقاعدة المدمجة.');
      return;
    }
    const res = await apiFetch('/api/scraper-hub/databases/merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceDbIds: mergeSelected, targetName: mergeName.trim() }),
    });
    const data = await res.json();
    if (!res.ok) { setErr(data.error || 'تعذر الدمج.'); return; }
    setMergeSelected([]); setMergeName('');
    setMsg('تم دمج قواعد البيانات وإزالة التكرار.');
    await Promise.all([loadDbs(), onRefreshState()]);
  };

  const handleSubtract = async () => {
    setErr(''); setMsg('');
    if (!subSource || !subExclude || !subName.trim()) {
      setErr('حدد القاعدة الأساسية وقاعدة الاستبعاد والاسم الجديد.');
      return;
    }
    const res = await apiFetch('/api/scraper-hub/databases/subtract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceDbId: subSource, excludeDbId: subExclude, targetName: subName.trim() }),
    });
    const data = await res.json();
    if (!res.ok) { setErr(data.error || 'تعذر تنفيذ الطرح.'); return; }
    setSubName('');
    setMsg('تم إنشاء قاعدة بيانات مصفاة بعد طرح قائمة الاستبعاد.');
    await Promise.all([loadDbs(), onRefreshState()]);
  };

  const handleSplit = async () => {
    setErr(''); setMsg('');
    const res = await apiFetch('/api/scraper-hub/databases/split', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceDbId: splitTarget, by: splitBy }),
    });
    const data = await res.json();
    if (!res.ok) { setErr(data.error || 'تعذر التقسيم.'); return; }
    setMsg(`تم تقسيم البيانات إلى ${(data.created || []).length} قواعد فرعية.`);
    await Promise.all([loadDbs(), onRefreshState()]);
  };

  const openEdit = (l: AudienceLead) => {
    setEditingLead(l);
    setEditDisplayName(l.displayName);
    setEditPhone(l.phone || '');
    setEditBio(l.bio || '');
    setEditTags((l.tags || []).join(', '));
    setEditNotes(l.notes || '');
    setEditDbId(l.dbId || '');
  };

  const saveEdit = async () => {
    if (!editingLead) return;
    const res = await apiFetch(`/api/scraper-hub/leads/${editingLead.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        displayName: editDisplayName,
        phone: editPhone,
        bio: editBio,
        tags: editTags.split(/[,،]+/).map((t) => t.trim()).filter(Boolean),
        notes: editNotes,
        dbId: editDbId || null,
      }),
    });
    if (res.ok) {
      setEditingLead(null);
      setMsg('تم تحديث بيانات السجل.');
      await Promise.all([loadDbs(), onRefreshState()]);
    }
  };

  const handleExportDb = async (dbId: string, format: 'csv' | 'xlsx') => {
    setErr('');
    try {
      const res = await apiFetch(`/api/scraper-hub/databases/${encodeURIComponent(dbId)}/export?format=${format}&bom=1&links=1`);
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || 'تعذر تصدير قاعدة البيانات.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `leads-${dbId}-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setMsg(`تم تنزيل التصدير بصيغة ${format.toUpperCase()} بنجاح.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذر تصدير قاعدة البيانات.');
    }
  };

  const handleWipeAll = async () => {
    setErr('');
    if (wipeConfirmText !== 'DELETE_ALL') {
      setErr('اكتب DELETE_ALL للتأكيد.');
      return;
    }
    // Auto-backup first
    const backupRes = await apiFetch('/api/scraper-hub/databases/all/export?format=json');
    if (backupRes.ok) {
      const blob = await backupRes.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `leads-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    }
    const res = await apiFetch('/api/scraper-hub/wipe-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmText: wipeConfirmText }),
    });
    const data = await res.json();
    if (!res.ok) { setErr(data.error || 'تعذر المسح.'); return; }
    setWipeOpen(false);
    setWipeConfirmText('');
    setMsg(`تم تصدير نسخة احتياطية ومسح ${data.deletedLeads ?? 0} سجل.`);
    await Promise.all([loadDbs(), onRefreshState()]);
  };

  return (
    <div className="space-y-5">
      {err && <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800">{err}</div>}
      {msg && <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800">{msg}</div>}

      {/* Create Named DB */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
            <Database className="w-4 h-4 text-sky-600" />
            <span>إنشاء قاعدة بيانات مسماة (مع الأساس القانوني والمصدر)</span>
          </h3>
          <button
            type="button"
            onClick={() => setWipeOpen(true)}
            className="text-xs font-semibold text-rose-700 hover:text-rose-900 flex items-center gap-1"
          >
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>مسح كافة البيانات</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
          <input type="text" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="اسم القاعدة الجديدة" className="min-h-[40px] px-3 rounded-lg border border-slate-300 text-xs" />
          <input type="text" value={newTags} onChange={(e) => setNewTags(e.target.value)} placeholder="وسوم (مفصولة بفاصلة)" className="min-h-[40px] px-3 rounded-lg border border-slate-300 text-xs" />
          <select value={newBasis} onChange={(e) => setNewBasis(e.target.value as 'legitimate_interest' | 'explicit_consent')} className="min-h-[40px] px-3 rounded-lg border border-slate-300 text-xs bg-white">
            <option value="legitimate_interest">مصلحة مشروعة</option>
            <option value="explicit_consent">موافقة صريحة</option>
          </select>
          <button type="button" onClick={() => void handleCreate()} className="min-h-[40px] px-4 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold flex items-center justify-center gap-1.5">
            <Plus className="w-3.5 h-3.5" />
            <span>إنشاء قاعدة</span>
          </button>
        </div>
      </div>

      {/* Databases Table */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <h3 className="text-sm font-bold text-slate-900">قواعد البيانات المسماة ({dbs.length})</h3>
        {dbs.length === 0 ? (
          <p className="text-xs text-slate-500 py-5 text-center">لا توجد قواعد بيانات مسماة بعد. أنشئ واحدة أعلاه أو من معالج الجمع.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-right">
              <thead className="text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-2 px-2">اختيار</th>
                  <th className="py-2 px-2">الاسم</th>
                  <th className="py-2 px-2">السجلات</th>
                  <th className="py-2 px-2">أرقام موثقة</th>
                  <th className="py-2 px-2">معدل الرد / البلاغ</th>
                  <th className="py-2 px-2">الأساس القانوني</th>
                  <th className="py-2 px-2">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {dbs.map((db) => (
                  <tr key={db.id}>
                    <td className="py-2 px-2">
                      <input
                        type="checkbox"
                        checked={mergeSelected.includes(db.id)}
                        onChange={() =>
                          setMergeSelected((prev) =>
                            prev.includes(db.id) ? prev.filter((id) => id !== db.id) : [...prev, db.id]
                          )
                        }
                      />
                    </td>
                    <td className="py-2 px-2">
                      <div className="font-semibold text-slate-900">{db.name}</div>
                      {db.tags.length > 0 && <div className="text-[10px] text-slate-500">{db.tags.join(' · ')}</div>}
                    </td>
                    <td className="py-2 px-2 font-mono-tabular">{db.leadCount}</td>
                    <td className="py-2 px-2 font-mono-tabular">{db.verifiedPhonesCount}</td>
                    <td className="py-2 px-2 font-mono-tabular text-slate-600">{db.replyRatePct}% / {db.reportRatePct}%</td>
                    <td className="py-2 px-2 text-slate-600">{db.legalBasis === 'explicit_consent' ? 'موافقة صريحة' : 'مصلحة مشروعة'}</td>
                    <td className="py-2 px-2">
                      <div className="flex items-center gap-1">
                        <button type="button" onClick={() => handleExportDb(db.id, 'xlsx')} className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-50 text-[11px] flex items-center gap-1">
                          <Download className="w-3 h-3" /> XLSX
                        </button>
                        <button type="button" onClick={() => handleExportDb(db.id, 'csv')} className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-50 text-[11px]">CSV</button>
                        <button type="button" onClick={() => void handleDelete(db)} aria-label={`حذف قاعدة ${db.name}`} className="p-1.5 rounded border border-slate-200 text-rose-600 hover:bg-rose-50">
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Merge / Subtract / Split operations */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
          <h4 className="text-xs font-bold text-slate-900 flex items-center gap-1.5"><GitMerge className="w-3.5 h-3.5 text-sky-600" /> دمج قواعد البيانات ({mergeSelected.length} محددة)</h4>
          <input type="text" value={mergeName} onChange={(e) => setMergeName(e.target.value)} placeholder="اسم القاعدة المدمجة" className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 text-xs" />
          <button type="button" onClick={() => void handleMerge()} className="w-full min-h-[38px] rounded-lg bg-slate-900 text-white text-xs font-semibold">دمج المحدد بدون تكرار</button>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
          <h4 className="text-xs font-bold text-slate-900">طرح قائمة استبعاد</h4>
          <div className="grid grid-cols-2 gap-1.5">
            <select value={subSource} onChange={(e) => setSubSource(e.target.value)} className="min-h-[36px] px-2 rounded-lg border border-slate-300 text-[11px] bg-white">
              <option value="">الأساسية...</option>
              {dbs.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <select value={subExclude} onChange={(e) => setSubExclude(e.target.value)} className="min-h-[36px] px-2 rounded-lg border border-slate-300 text-[11px] bg-white">
              <option value="">الاستبعاد...</option>
              {dbs.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </div>
          <input type="text" value={subName} onChange={(e) => setSubName(e.target.value)} placeholder="اسم النتيجة" className="w-full min-h-[36px] px-3 rounded-lg border border-slate-300 text-xs" />
          <button type="button" onClick={() => void handleSubtract()} className="w-full min-h-[38px] rounded-lg border border-slate-300 hover:bg-slate-50 text-xs font-semibold">تنفيذ الطرح</button>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
          <h4 className="text-xs font-bold text-slate-900 flex items-center gap-1.5"><Scissors className="w-3.5 h-3.5 text-indigo-600" /> تقسيم تلقائي</h4>
          <select value={splitTarget} onChange={(e) => setSplitTarget(e.target.value)} className="w-full min-h-[36px] px-2 rounded-lg border border-slate-300 text-xs bg-white">
            <option value="__all__">كافة السجلات ({leads.length})</option>
            {dbs.map((d) => <option key={d.id} value={d.id}>{d.name} ({d.leadCount})</option>)}
          </select>
          <select value={splitBy} onChange={(e) => setSplitBy(e.target.value as 'language' | 'country')} className="w-full min-h-[36px] px-2 rounded-lg border border-slate-300 text-xs bg-white">
            <option value="language">حسب اللغة (عربي/إنجليزي)</option>
            <option value="country">حسب رمز الدولة</option>
          </select>
          <button type="button" onClick={() => void handleSplit()} className="w-full min-h-[38px] rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold">تقسيم إلى قواعد فرعية</button>
        </div>
      </div>

      {/* Recent Records with Edit Modal Trigger */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <h3 className="text-sm font-bold text-slate-900">تعديل السجلات وإضافة الوسوم والملاحظات (أحدث 20 سجل)</h3>
        {leads.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center">لا توجد سجلات بعد.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-right">
              <thead className="text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-2 px-2">الاسم</th>
                  <th className="py-2 px-2">اليوزر</th>
                  <th className="py-2 px-2">الهاتف</th>
                  <th className="py-2 px-2">الدور</th>
                  <th className="py-2 px-2">الوسوم</th>
                  <th className="py-2 px-2">تعديل</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {leads.slice(0, 20).map((l) => (
                  <tr key={l.id}>
                    <td className="py-2 px-2 font-medium text-slate-900">{l.displayName}</td>
                    <td className="py-2 px-2 font-mono text-slate-600" dir="ltr">{l.username || '—'}</td>
                    <td className="py-2 px-2 font-mono text-slate-600" dir="ltr">{l.phone || '—'}</td>
                    <td className="py-2 px-2 text-slate-600">{l.role || (l.isAdmin ? 'admin' : 'member')}</td>
                    <td className="py-2 px-2 text-slate-500">{(l.tags || []).join(', ') || '—'}</td>
                    <td className="py-2 px-2">
                      <button type="button" onClick={() => openEdit(l)} className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-50 flex items-center gap-1">
                        <Pencil className="w-3 h-3" /> تعديل
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Edit Lead Modal */}
      {editingLead && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-md w-full p-5 space-y-3">
            <h4 className="text-sm font-bold text-slate-900">تعديل سجل: {editingLead.displayName}</h4>
            <input type="text" value={editDisplayName} onChange={(e) => setEditDisplayName(e.target.value)} placeholder="الاسم" className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 text-xs" />
            <input type="text" value={editPhone} onChange={(e) => setEditPhone(e.target.value)} placeholder="الهاتف" className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 text-xs" dir="ltr" />
            <textarea rows={2} value={editBio} onChange={(e) => setEditBio(e.target.value)} placeholder="البايو / النبذة" className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs" />
            <input type="text" value={editTags} onChange={(e) => setEditTags(e.target.value)} placeholder="وسوم (مفصولة بفاصلة)" className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 text-xs" />
            <textarea rows={2} value={editNotes} onChange={(e) => setEditNotes(e.target.value)} placeholder="ملاحظات داخلية" className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs" />
            <select value={editDbId} onChange={(e) => setEditDbId(e.target.value)} className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 text-xs bg-white">
              <option value="">بدون قاعدة مسماة</option>
              {dbs.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setEditingLead(null)} className="min-h-[38px] px-4 rounded-lg border border-slate-200 text-xs">إلغاء</button>
              <button type="button" onClick={() => void saveEdit()} className="min-h-[38px] px-4 rounded-lg bg-slate-900 text-white text-xs font-semibold">حفظ التعديلات</button>
            </div>
          </div>
        </div>
      )}

      {/* Wipe All Double-Confirmation Modal */}
      {wipeOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-rose-200 max-w-md w-full p-5 space-y-3">
            <h4 className="text-sm font-bold text-rose-800">تأكيد مزدوج: مسح جميع السجلات</h4>
            <p className="text-xs text-slate-600">سيتم تحميل نسخة احتياطية JSON تلقائياً قبل المسح النهائي. اكتب <code className="font-mono font-bold">DELETE_ALL</code> للمتابعة:</p>
            <input type="text" value={wipeConfirmText} onChange={(e) => setWipeConfirmText(e.target.value)} placeholder="DELETE_ALL" className="w-full min-h-[40px] px-3 rounded-lg border border-rose-300 text-xs font-mono" dir="ltr" />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => { setWipeOpen(false); setWipeConfirmText(''); }} className="min-h-[38px] px-4 rounded-lg border border-slate-200 text-xs">إلغاء</button>
              <button type="button" onClick={() => void handleWipeAll()} className="min-h-[38px] px-4 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold">نسخ احتياطي ثم مسح الكل</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
