import React, { useState } from 'react';
import {
  ArrowLeftRight,
  Bot,
  CheckCircle2,
  Copy,
  Download,
  Edit,
  FileArchive,
  Lock,
  Send,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import { ACCOUNT_ROLES_META } from '../../../engine/accountVaultLogic';
import { convertSessionInputToGramJs } from '../../../engine/omniLogic';
import { apiFetch } from '../../../lib/apiClient';
import type {
  AccountFolder,
  AccountPool,
  AccountRole,
  BotTokenSummary,
  SessionFormat,
  TelegramAccount,
} from '../../../types/omni';

interface AccountConverterBotsPanelProps {
  accounts: TelegramAccount[];
  selectedIds: string[];
  folders: AccountFolder[];
  pools: AccountPool[];
  botTokens: BotTokenSummary[];
  onAddBotToken: (token: string) => Promise<void>;
  onDeleteBotToken: (id: string) => Promise<void>;
  onRefreshState: () => Promise<void>;
}

interface ConvertedSessionItem {
  phone: string;
  displayName: string;
  sourceFormat: string;
  targetFormat: string;
  convertedPayload: string;
  twoFaPreserved: boolean;
  twoFaPassword?: string;
}

export const AccountConverterBotsPanel: React.FC<AccountConverterBotsPanelProps> = ({
  accounts,
  selectedIds,
  folders,
  pools,
  botTokens,
  onAddBotToken,
  onDeleteBotToken,
  onRefreshState,
}) => {
  // 1. Bidirectional Session Converter
  const [convSourceFormat, setConvSourceFormat] = useState<SessionFormat>('Telethon');
  const [convTargetFormat, setConvTargetFormat] = useState<SessionFormat>('JSON');
  const [convRawInput, setConvRawInput] = useState('');
  const [convertedItems, setConvertedItems] = useState<ConvertedSessionItem[]>([]);
  const [exportPoolId, setExportPoolId] = useState('');
  const [zipPassword, setZipPassword] = useState('');

  // 2. Bulk Data Editor
  const [editAddsCap, setEditAddsCap] = useState<string>('');
  const [editDmsCap, setEditDmsCap] = useState<string>('');
  const [editJoinsCap, setEditJoinsCap] = useState<string>('');
  const [editRole, setEditRole] = useState<string>('');
  const [editPoolId, setEditPoolId] = useState<string>('');
  const [editFolderId, setEditFolderId] = useState<string>('');

  // 3. Bulk Telegram Actions Studio
  const [tgAction, setTgAction] = useState<
    | 'join_channels'
    | 'leave_channels'
    | 'create_group'
    | 'create_channel'
    | 'build_folder'
    | 'search_chats'
    | 'manage_admin'
    | 'edit_message'
    | 'read_chats'
    | 'clone_channel'
    | 'copy_stories'
  >('join_channels');
  const [tgTargetsText, setTgTargetsText] = useState('');
  const [tgTitle, setTgTitle] = useState('');
  const [tgAbout, setTgAbout] = useState('');
  const [tgFolderName, setTgFolderName] = useState('مجلد العمل');
  const [tgQuery, setTgQuery] = useState('');
  const [tgTargetChat, setTgTargetChat] = useState('');
  const [tgTargetUser, setTgTargetUser] = useState('');
  const [tgAdminPromote, setTgAdminPromote] = useState(true);
  const [tgMessageId, setTgMessageId] = useState('');
  const [tgNewText, setTgNewText] = useState('');
  const [tgActionResults, setTgActionResults] = useState<
    Array<{ accountId: string; ok: boolean; detail: string }>
  >([]);

  // 4. Encrypted Backup & Restore (AES-256-GCM)
  const [backupExportPassphrase, setBackupExportPassphrase] = useState('');
  const [backupRestorePassphrase, setBackupRestorePassphrase] = useState('');
  const [backupFileName, setBackupFileName] = useState('');
  const [backupEnvelopeJson, setBackupEnvelopeJson] = useState<Record<string, unknown> | null>(null);

  // 5. BotFather Tokens
  const [botTokenInput, setBotTokenInput] = useState('');

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const effectiveAccountIds = selectedIds.length > 0 ? selectedIds : accounts.map((a) => a.id);

  const handleConvertBatch = async () => {
    setBusy(true);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch('/api/accounts-hub/convert-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawInput: convRawInput.trim() || undefined,
          sourceFormat: convSourceFormat,
          targetFormat: convTargetFormat,
          accountIds: convRawInput.trim() ? undefined : effectiveAccountIds,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تحويل الجلسات.');
      setConvertedItems(data.items ?? []);
      setNotice(`تم تحويل ${data.items?.length ?? 0} جلسة مع الحفاظ على بيانات التحقق بخطوتين.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل التحويل.');
    } finally {
      setBusy(false);
    }
  };

  const handleStructuredExport = async (format: 'csv' | 'json') => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await apiFetch('/api/accounts-hub/export-structured', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountIds: selectedIds.length > 0 ? selectedIds : undefined, format }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر التصدير.');
      const blob = new Blob([data.content], { type: data.mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = data.filename;
      a.click();
      URL.revokeObjectURL(url);
      setNotice(`تم تنزيل ملف التصدير ${data.filename}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذر التصدير.');
    } finally {
      setBusy(false);
    }
  };

  const handleExportSessionsZip = async () => {
    setBusy(true);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch('/api/accounts-hub/export-sessions-zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountIds: selectedIds.length > 0 ? selectedIds : undefined,
          poolId: exportPoolId || undefined,
          password: zipPassword.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تصدير حزمة الجلسات ZIP.');
      const binStr = atob(data.base64Content || '');
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i += 1) {
        bytes[i] = binStr.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: data.mime || 'application/zip' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = data.filename || 'ak-telehup-sessions.zip';
      a.click();
      URL.revokeObjectURL(url);
      setNotice(
        data.encrypted
          ? `تم تصدير حزمة ZIP مشفرة بكلمة مرور (${data.exportedCount ?? 0} جلسة).`
          : `تم تصدير حزمة الجلسات الكاملة (${data.exportedCount ?? 0} جلسة) بصيغة ZIP.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل تصدير حزمة ZIP.');
    } finally {
      setBusy(false);
    }
  };

  const handleExportStringSessionsTxt = async () => {
    setBusy(true);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch('/api/accounts-hub/export-string-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountIds: selectedIds.length > 0 ? selectedIds : undefined,
          poolId: exportPoolId || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تصدير String Sessions.');
      const blob = new Blob([data.content], { type: data.mime || 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = data.filename || 'ak-string-sessions.txt';
      a.click();
      URL.revokeObjectURL(url);
      setNotice(`تم تصدير ${data.exportedCount ?? 0} StringSession في ملف نصي مستقل.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل التصدير النصي.');
    } finally {
      setBusy(false);
    }
  };

  const liveLinePreviews = convRawInput
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((line, i) => {
      try {
        const res = convertSessionInputToGramJs(line, convSourceFormat);
        return { index: i + 1, ok: true, format: res.detectedFormat, dcId: res.dcId };
      } catch {
        return { index: i + 1, ok: false, format: 'غير معروف' };
      }
    });

  const handleEncryptedBackupExport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (backupExportPassphrase.trim().length < 6) {
      setErrorMsg('يرجى إدخال عبارة مرور للتشفير لا تقل عن 6 أحرف.');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch('/api/accounts-hub/backup/encrypted-export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: backupExportPassphrase }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر إنشاء النسخة الاحتياطية المشفرة.');
      const blob = new Blob([JSON.stringify(data.backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = data.filename || 'ak-telehup-accounts-backup.akbackup.json';
      a.click();
      URL.revokeObjectURL(url);
      setBackupExportPassphrase('');
      setNotice(`تم تنزيل النسخة الاحتياطية المشفرة AES-256-GCM: ${data.filename}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل تصدير النسخة الاحتياطية المشفرة.');
    } finally {
      setBusy(false);
    }
  };

  const handleBackupFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg('');
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || !parsed.ciphertextBase64) {
        throw new Error('ملف النسخة الاحتياطية غير صالح أو لا يحتوي على حزمة مشفرة.');
      }
      setBackupEnvelopeJson(parsed);
      setBackupFileName(file.name);
      setNotice(`تم تحميل ملف النسخة المشفرة (${file.name}) بنجاح.`);
    } catch (err) {
      setBackupEnvelopeJson(null);
      setBackupFileName('');
      setErrorMsg(err instanceof Error ? err.message : 'تعذر قراءة ملف النسخة الاحتياطية.');
    }
  };

  const handleEncryptedBackupRestore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!backupEnvelopeJson) {
      setErrorMsg('يرجى اختيار ملف نسخة احتياطية (.akbackup.json) أولاً.');
      return;
    }
    if (backupRestorePassphrase.trim().length < 6) {
      setErrorMsg('يرجى إدخال عبارة المرور لفك التشفير (6 أحرف على الأقل).');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch('/api/accounts-hub/backup/encrypted-restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          envelope: backupEnvelopeJson,
          passphrase: backupRestorePassphrase,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر فك التشفير واستعادة النسخة.');
      await onRefreshState();
      setBackupRestorePassphrase('');
      setBackupEnvelopeJson(null);
      setBackupFileName('');
      setNotice(`تمت استعادة ${data.restoredAccounts ?? 0} حساب من النسخة الاحتياطية المشفرة بنجاح.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشلت استعادة النسخة المشفرة.');
    } finally {
      setBusy(false);
    }
  };

  const handleBulkDataEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (effectiveAccountIds.length === 0) return;
    setBusy(true);
    setErrorMsg('');
    setNotice('');
    try {
      const payload: Record<string, unknown> = { accountIds: effectiveAccountIds };
      if (editAddsCap) payload.dailyAddsCap = Number(editAddsCap);
      if (editDmsCap) payload.dailyDmsCap = Number(editDmsCap);
      if (editJoinsCap) payload.dailyJoinsCap = Number(editJoinsCap);
      if (editRole) payload.role = editRole as AccountRole;
      if (editPoolId) payload.poolId = editPoolId === '__none__' ? null : editPoolId;
      if (editFolderId) payload.folderId = Number(editFolderId);

      const res = await apiFetch('/api/accounts-hub/bulk-data-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تعديل البيانات جماعياً.');
      await onRefreshState();
      setNotice(`تم تحديث بيانات وقيود ${data.updated ?? 0} حساب.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل التعديل الجماعي.');
    } finally {
      setBusy(false);
    }
  };

  const handleRunTelegramAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (effectiveAccountIds.length === 0) return;
    setBusy(true);
    setErrorMsg('');
    setNotice('');
    try {
      const targets = tgTargetsText
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await apiFetch('/api/accounts-hub/telegram-actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountIds: effectiveAccountIds,
          action: tgAction,
          targets,
          title: tgTitle.trim() || undefined,
          about: tgAbout.trim() || undefined,
          folderName: tgFolderName.trim() || undefined,
          query: tgQuery.trim() || undefined,
          targetChat: tgTargetChat.trim() || undefined,
          targetUser: tgTargetUser.trim() || undefined,
          adminPromote: tgAdminPromote,
          messageId: tgMessageId ? Number(tgMessageId) : undefined,
          newText: tgNewText.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تنفيذ إجراءات تيليغرام.');
      setTgActionResults(data.results ?? []);
      setNotice(`تم تنفيذ إجراء تيليغرام على ${data.results?.length ?? 0} حساب.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل التنفيذ.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {notice && (
        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}
      {errorMsg && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* 1. Bidirectional Session Converter */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <ArrowLeftRight className="w-5 h-5 text-sky-700" />
              <span>محوّل الجلسات ثنائي الاتجاه (Session Converter)</span>
            </h2>
            <p className="text-slate-600">
              تحويل بين StringSession وTelethon وPyrogram وJSON وTData مع تضمين كلمة مرور 2FA وبصمة الجهاز
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="نطاق المجمع للتصدير"
              value={exportPoolId}
              onChange={(e) => setExportPoolId(e.target.value)}
              className="min-h-[36px] px-2.5 rounded-lg border border-slate-300 bg-white text-xs"
            >
              <option value="">كل الحسابات / المحددة</option>
              {pools.map((p) => (
                <option key={p.id} value={p.id}>
                  مجمع: {p.name}
                </option>
              ))}
            </select>
            <input
              type="password"
              dir="ltr"
              aria-label="كلمة مرور اختيارية لحزمة ZIP"
              placeholder="كلمة مرور ZIP (اختياري)"
              value={zipPassword}
              onChange={(e) => setZipPassword(e.target.value)}
              className="w-40 min-h-[36px] px-2.5 rounded-lg border border-slate-300 font-mono-tabular text-left"
            />
            <button
              type="button"
              disabled={busy}
              onClick={handleExportSessionsZip}
              className="min-h-[36px] px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-semibold flex items-center gap-1"
            >
              <FileArchive className="w-3.5 h-3.5" />
              <span>{zipPassword.trim() ? 'تصدير ZIP مشفر' : 'تصدير حزمة ZIP'}</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleExportStringSessionsTxt}
              className="min-h-[36px] px-3 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold flex items-center gap-1"
            >
              <Download className="w-3.5 h-3.5" />
              <span>String Sessions (.txt)</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => handleStructuredExport('csv')}
              className="min-h-[36px] px-3 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold flex items-center gap-1"
            >
              <Download className="w-3.5 h-3.5" />
              <span>تصدير الحسابات CSV</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => handleStructuredExport('json')}
              className="min-h-[36px] px-3 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold flex items-center gap-1"
            >
              <Download className="w-3.5 h-3.5" />
              <span>تصدير JSON</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label htmlFor="conv-src" className="block font-semibold text-slate-700 mb-1">
              صيغة المصدر (عند لصق جلسة يدوية)
            </label>
            <select
              id="conv-src"
              value={convSourceFormat}
              onChange={(e) => setConvSourceFormat(e.target.value as SessionFormat)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white"
            >
              <option value="Telethon">Telethon</option>
              <option value="Pyrogram">Pyrogram</option>
              <option value="StringSession">StringSession (GramJS)</option>
              <option value="JSON">JSON</option>
              <option value="TData">TData</option>
            </select>
          </div>
          <div>
            <label htmlFor="conv-tgt" className="block font-semibold text-slate-700 mb-1">
              الصيغة الهدف للتحويل
            </label>
            <select
              id="conv-tgt"
              value={convTargetFormat}
              onChange={(e) => setConvTargetFormat(e.target.value as SessionFormat)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white"
            >
              <option value="JSON">JSON + 2FA + Fingerprint</option>
              <option value="TData">TData Bundle</option>
              <option value="StringSession">GramJS StringSession</option>
              <option value="Telethon">Telethon StringSession</option>
              <option value="Pyrogram">Pyrogram Compatible</option>
            </select>
          </div>
          <div className="flex items-end">
            <button
              type="button"
              disabled={busy}
              onClick={handleConvertBatch}
              className="w-full min-h-[38px] px-4 rounded-lg bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white font-semibold"
            >
              {convRawInput.trim()
                ? 'تحويل النص الملصق'
                : `تحويل الحسابات (${effectiveAccountIds.length})`}
            </button>
          </div>
        </div>

        <textarea
          rows={2}
          dir="ltr"
          aria-label="نص الجلسة للتحويل اليدوي (اختياري)"
          placeholder="اختياري: الصق جلسة أو عدة جلسات Telethon/Pyrogram/JSON (سطر لكل جلسة)..."
          value={convRawInput}
          onChange={(e) => setConvRawInput(e.target.value)}
          className="w-full p-2.5 rounded-lg border border-slate-300 font-mono-tabular text-left"
        />

        {liveLinePreviews.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {liveLinePreviews.map((p) => (
              <span
                key={p.index}
                className={`px-2 py-0.5 rounded border font-mono-tabular ${
                  p.ok
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-rose-50 text-rose-700 border-rose-200'
                }`}
              >
                {p.ok ? '✅' : '❌'} #{p.index} {p.format}
                {p.dcId ? ` DC${p.dcId}` : ''}
              </span>
            ))}
          </div>
        )}

        {convertedItems.length > 0 && (
          <div className="border border-slate-200 rounded-xl divide-y divide-slate-200 max-h-64 overflow-y-auto">
            {convertedItems.map((item, idx) => (
              <div key={idx} className="p-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="font-semibold text-slate-900">
                    {item.displayName}{' '}
                    <span className="font-mono-tabular text-slate-500" dir="ltr">
                      ({item.phone})
                    </span>
                    {item.twoFaPreserved && (
                      <span className="text-emerald-700 font-semibold"> · يشمل 2FA</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => navigator.clipboard.writeText(item.convertedPayload)}
                    className="px-2.5 py-1 rounded border border-slate-200 hover:bg-slate-50 flex items-center gap-1"
                  >
                    <Copy className="w-3 h-3" />
                    <span>نسخ</span>
                  </button>
                </div>
                <pre
                  dir="ltr"
                  className="p-2 rounded bg-slate-50 border border-slate-200 text-[11px] font-mono-tabular overflow-x-auto max-h-24"
                >
                  {item.convertedPayload}
                </pre>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Bulk Data Editor */}
      <form
        onSubmit={handleBulkDataEdit}
        className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4 text-xs"
      >
        <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <Edit className="w-4 h-4 text-sky-700" />
          <span>محرر البيانات الجماعي ({effectiveAccountIds.length} حساب مستهدف)</span>
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <div>
            <label htmlFor="be-adds" className="block font-semibold text-slate-700 mb-1">
              حد الدعوات اليومي
            </label>
            <input
              id="be-adds"
              type="number"
              min={1}
              max={200}
              placeholder="بدون تغيير"
              value={editAddsCap}
              onChange={(e) => setEditAddsCap(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="be-dms" className="block font-semibold text-slate-700 mb-1">
              حد DM اليومي
            </label>
            <input
              id="be-dms"
              type="number"
              min={1}
              max={200}
              placeholder="بدون تغيير"
              value={editDmsCap}
              onChange={(e) => setEditDmsCap(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="be-joins" className="block font-semibold text-slate-700 mb-1">
              حد الانضمام اليومي
            </label>
            <input
              id="be-joins"
              type="number"
              min={1}
              max={100}
              placeholder="بدون تغيير"
              value={editJoinsCap}
              onChange={(e) => setEditJoinsCap(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="be-role" className="block font-semibold text-slate-700 mb-1">
              الدور
            </label>
            <select
              id="be-role"
              value={editRole}
              onChange={(e) => setEditRole(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white"
            >
              <option value="">بدون تغيير</option>
              {Object.entries(ACCOUNT_ROLES_META).map(([k, m]) => (
                <option key={k} value={k}>
                  {m.labelAr}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="be-pool" className="block font-semibold text-slate-700 mb-1">
              المجمع
            </label>
            <select
              id="be-pool"
              value={editPoolId}
              onChange={(e) => setEditPoolId(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white"
            >
              <option value="">بدون تغيير</option>
              <option value="__none__">إزالة المجمع</option>
              {pools.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="be-folder" className="block font-semibold text-slate-700 mb-1">
              المجلد
            </label>
            <select
              id="be-folder"
              value={editFolderId}
              onChange={(e) => setEditFolderId(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white"
            >
              <option value="">بدون تغيير</option>
              {folders.map((f) => (
                <option key={f.id} value={String(f.id)}>
                  {f.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={busy || effectiveAccountIds.length === 0}
            className="min-h-[38px] px-5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white font-semibold"
          >
            تطبيق التعديلات الجماعية
          </button>
        </div>
      </form>

      {/* 3. Bulk Telegram Actions Studio */}
      <form
        onSubmit={handleRunTelegramAction}
        className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4 text-xs"
      >
        <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <Send className="w-4 h-4 text-sky-700" />
          <span>منفّذ إجراءات تيليغرام الجماعي ({effectiveAccountIds.length} حساب مستهدف)</span>
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label htmlFor="tga-act" className="block font-semibold text-slate-700 mb-1">
              نوع الإجراء الفعلي على تيليغرام
            </label>
            <select
              id="tga-act"
              value={tgAction}
              onChange={(e) => setTgAction(e.target.value as typeof tgAction)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 bg-white"
            >
              <option value="join_channels">انضمام لقنوات / مجموعات</option>
              <option value="leave_channels">مغادرة قنوات / مجموعات</option>
              <option value="create_channel">إنشاء قناة جديدة</option>
              <option value="create_group">إنشاء مجموعة فائقة</option>
              <option value="build_folder">بناء مجلد محادثات داخل تيليغرام</option>
              <option value="search_chats">بحث عن قنوات ومجموعات</option>
              <option value="read_chats">قراءة أحدث المحادثات والرسائل غير المقروءة</option>
              <option value="clone_channel">استنساخ قناة (Clone Channel)</option>
              <option value="copy_stories">نقل/نسخ القصص (Copy Stories)</option>
              <option value="manage_admin">ترقية / سحب إشراف مستخدم</option>
              <option value="edit_message">تعديل رسالة منشورة</option>
            </select>
          </div>

          {(tgAction === 'join_channels' || tgAction === 'leave_channels' || tgAction === 'build_folder') && (
            <div className="sm:col-span-2">
              <label htmlFor="tga-targets" className="block font-semibold text-slate-700 mb-1">
                القنوات / المجموعات المستهدفة (سطر لكل هدف أو مفصولة بفاصلة)
              </label>
              <input
                id="tga-targets"
                type="text"
                dir="ltr"
                placeholder="@channel_one, https://t.me/channel_two"
                value={tgTargetsText}
                onChange={(e) => setTgTargetsText(e.target.value)}
                className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 font-mono-tabular text-left"
              />
            </div>
          )}

          {tgAction === 'build_folder' && (
            <div>
              <label htmlFor="tga-fld" className="block font-semibold text-slate-700 mb-1">
                اسم مجلد تيليغرام
              </label>
              <input
                id="tga-fld"
                type="text"
                value={tgFolderName}
                onChange={(e) => setTgFolderName(e.target.value)}
                className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300"
              />
            </div>
          )}

          {(tgAction === 'create_channel' || tgAction === 'create_group') && (
            <>
              <div>
                <label htmlFor="tga-title" className="block font-semibold text-slate-700 mb-1">
                  اسم القناة / المجموعة
                </label>
                <input
                  id="tga-title"
                  type="text"
                  value={tgTitle}
                  onChange={(e) => setTgTitle(e.target.value)}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300"
                />
              </div>
              <div>
                <label htmlFor="tga-about" className="block font-semibold text-slate-700 mb-1">
                  الوصف
                </label>
                <input
                  id="tga-about"
                  type="text"
                  value={tgAbout}
                  onChange={(e) => setTgAbout(e.target.value)}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300"
                />
              </div>
            </>
          )}

          {tgAction === 'search_chats' && (
            <div>
              <label htmlFor="tga-q" className="block font-semibold text-slate-700 mb-1">
                عبارة البحث
              </label>
              <input
                id="tga-q"
                type="text"
                value={tgQuery}
                onChange={(e) => setTgQuery(e.target.value)}
                className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300"
              />
            </div>
          )}

          {tgAction === 'read_chats' && (
            <div className="sm:col-span-2 flex items-center px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-slate-600">
              يقرأ الخادم أحدث 10 محادثات وعدد الرسائل غير المقروءة وآخر رسالة من كل حساب محدد.
            </div>
          )}

          {tgAction === 'clone_channel' && (
            <>
              <div>
                <label htmlFor="tga-clone-src" className="block font-semibold text-slate-700 mb-1">
                  القناة المصدر للاستنساخ
                </label>
                <input
                  id="tga-clone-src"
                  type="text"
                  dir="ltr"
                  placeholder="@source_channel"
                  value={tgTargetChat}
                  onChange={(e) => setTgTargetChat(e.target.value)}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 font-mono-tabular text-left"
                />
              </div>
              <div>
                <label htmlFor="tga-clone-title" className="block font-semibold text-slate-700 mb-1">
                  عنوان بديل للقناة المستنسخة (اختياري)
                </label>
                <input
                  id="tga-clone-title"
                  type="text"
                  placeholder="يترك فارغاً لنسخ عنوان المصدر"
                  value={tgTitle}
                  onChange={(e) => setTgTitle(e.target.value)}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300"
                />
              </div>
              <div className="sm:col-span-3">
                <label htmlFor="tga-clone-about" className="block font-semibold text-slate-700 mb-1">
                  وصف بديل للقناة المستنسخة (اختياري)
                </label>
                <input
                  id="tga-clone-about"
                  type="text"
                  placeholder="يترك فارغاً لنسخ وصف القناة المصدر + أحدث المنشورات النصية"
                  value={tgAbout}
                  onChange={(e) => setTgAbout(e.target.value)}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300"
                />
              </div>
            </>
          )}

          {tgAction === 'copy_stories' && (
            <>
              <div>
                <label htmlFor="tga-story-src" className="block font-semibold text-slate-700 mb-1">
                  المصدر (مستخدم / قناة القصص)
                </label>
                <input
                  id="tga-story-src"
                  type="text"
                  dir="ltr"
                  placeholder="@source_username"
                  value={tgTargetChat}
                  onChange={(e) => setTgTargetChat(e.target.value)}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 font-mono-tabular text-left"
                />
              </div>
              <div>
                <label htmlFor="tga-story-dest" className="block font-semibold text-slate-700 mb-1">
                  الوجهة لإعادة التوجيه (اختياري)
                </label>
                <input
                  id="tga-story-dest"
                  type="text"
                  dir="ltr"
                  placeholder="@destination_chat"
                  value={tgQuery}
                  onChange={(e) => setTgQuery(e.target.value)}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 font-mono-tabular text-left"
                />
              </div>
            </>
          )}

          {(tgAction === 'manage_admin' || tgAction === 'edit_message') && (
            <>
              <div>
                <label htmlFor="tga-chat" className="block font-semibold text-slate-700 mb-1">
                  القناة / المجموعة
                </label>
                <input
                  id="tga-chat"
                  type="text"
                  dir="ltr"
                  placeholder="@my_channel"
                  value={tgTargetChat}
                  onChange={(e) => setTgTargetChat(e.target.value)}
                  className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 font-mono-tabular text-left"
                />
              </div>
              {tgAction === 'manage_admin' ? (
                <div>
                  <label htmlFor="tga-usr" className="block font-semibold text-slate-700 mb-1">
                    المستخدم المستهدف + الحالة
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="tga-usr"
                      type="text"
                      dir="ltr"
                      placeholder="@user"
                      value={tgTargetUser}
                      onChange={(e) => setTgTargetUser(e.target.value)}
                      className="flex-1 min-h-[38px] px-2.5 rounded-lg border border-slate-300 font-mono-tabular text-left"
                    />
                    <select
                      aria-label="صلاحية المشرف"
                      value={tgAdminPromote ? 'promote' : 'demote'}
                      onChange={(e) => setTgAdminPromote(e.target.value === 'promote')}
                      className="min-h-[38px] px-2 rounded-lg border border-slate-300 bg-white"
                    >
                      <option value="promote">ترقية</option>
                      <option value="demote">سحب</option>
                    </select>
                  </div>
                </div>
              ) : (
                <>
                  <div>
                    <label htmlFor="tga-msgid" className="block font-semibold text-slate-700 mb-1">
                      معرف الرسالة (Message ID)
                    </label>
                    <input
                      id="tga-msgid"
                      type="number"
                      value={tgMessageId}
                      onChange={(e) => setTgMessageId(e.target.value)}
                      className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 font-mono-tabular"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label htmlFor="tga-msgtxt" className="block font-semibold text-slate-700 mb-1">
                      النص الجديد للرسالة
                    </label>
                    <input
                      id="tga-msgtxt"
                      type="text"
                      value={tgNewText}
                      onChange={(e) => setTgNewText(e.target.value)}
                      className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300"
                    />
                  </div>
                </>
              )}
            </>
          )}
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={busy || effectiveAccountIds.length === 0}
            className="min-h-[38px] px-5 rounded-lg bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white font-semibold"
          >
            تنفيذ الإجراء الفعلي الآن
          </button>
        </div>

        {tgActionResults.length > 0 && (
          <div className="border border-slate-200 rounded-xl divide-y divide-slate-200">
            {tgActionResults.map((r, i) => (
              <div key={i} className="p-2.5 flex items-center justify-between gap-2">
                <span className="font-mono-tabular text-slate-600">{r.accountId}</span>
                <span className={r.ok ? 'text-emerald-700 font-semibold' : 'text-rose-700'}>{r.detail}</span>
              </div>
            ))}
          </div>
        )}
      </form>

      {/* 4. AES-256-GCM Encrypted Backup & Restore */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4 text-xs">
        <div>
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Lock className="w-4 h-4 text-sky-700" />
            <span>النسخ الاحتياطي المشفر AES-256-GCM والاستعادة (Encrypted Backup & Restore)</span>
          </h3>
          <p className="text-slate-600 mt-0.5">
            تشفير شامل لبيانات الحسابات والجلسات وكلمات مرور 2FA وبصمات الأجهزة بعبارة مرور خاصة بك
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <form onSubmit={handleEncryptedBackupExport} className="p-3.5 rounded-xl border border-slate-200 space-y-3">
            <div className="font-semibold text-slate-900">تصدير نسخة مشفرة (.akbackup.json)</div>
            <div>
              <label htmlFor="bk-exp-pass" className="block text-slate-600 mb-1">
                عبارة مرور التشفير (6 أحرف فأكثر)
              </label>
              <input
                id="bk-exp-pass"
                type="password"
                dir="ltr"
                minLength={6}
                placeholder="Passphrase..."
                value={backupExportPassphrase}
                onChange={(e) => setBackupExportPassphrase(e.target.value)}
                className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 font-mono-tabular text-left"
              />
            </div>
            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[38px] px-4 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white font-semibold flex items-center justify-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              <span>تشفير وتنزيل النسخة الاحتياطية</span>
            </button>
          </form>

          <form onSubmit={handleEncryptedBackupRestore} className="p-3.5 rounded-xl border border-slate-200 space-y-3">
            <div className="font-semibold text-slate-900">استعادة من نسخة مشفرة</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label className="min-h-[38px] px-3 rounded-lg border border-dashed border-slate-300 hover:bg-slate-50 flex items-center justify-center gap-1.5 cursor-pointer font-semibold text-slate-700">
                <Upload className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{backupFileName || 'اختيار ملف .akbackup.json'}</span>
                <input
                  type="file"
                  accept=".json,.akbackup.json"
                  onChange={handleBackupFilePick}
                  className="hidden"
                />
              </label>
              <input
                type="password"
                dir="ltr"
                aria-label="عبارة مرور فك التشفير"
                placeholder="عبارة مرور فك التشفير"
                value={backupRestorePassphrase}
                onChange={(e) => setBackupRestorePassphrase(e.target.value)}
                className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 font-mono-tabular text-left"
              />
            </div>
            <button
              type="submit"
              disabled={busy || !backupEnvelopeJson}
              className="w-full min-h-[38px] px-4 rounded-lg bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white font-semibold"
            >
              فك التشفير واستعادة الحسابات
            </button>
          </form>
        </div>
      </div>

      {/* 5. Official BotFather Tokens CRUD (Preserved) */}
      <div className="space-y-4">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setErrorMsg('');
            try {
              await onAddBotToken(botTokenInput);
              setBotTokenInput('');
              setNotice('تم التحقق من توكن البوت وربطه بنجاح.');
            } catch (err) {
              setErrorMsg(err instanceof Error ? err.message : 'فشل التحقق من التوكن.');
            }
          }}
          className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3"
        >
          <div className="flex items-center gap-2 text-base font-semibold text-slate-900">
            <Bot className="w-5 h-5 text-sky-600" />
            <span>ربط بوت رسمي عبر Telegram Bot API (@BotFather)</span>
          </div>
          <p className="text-xs text-slate-600">
            يتحقق الخادم فعلياً من التوكن عبر api.telegram.org/getMe لإتاحة النشر والاستطلاعات وفحص القنوات
          </p>
          <div className="flex flex-col sm:flex-row gap-3">
            <input
              type="password"
              aria-label="توكن البوت من BotFather"
              placeholder="123456789:ABCdefGhIjKlmNoPqRsTuVwXyZ..."
              value={botTokenInput}
              onChange={(e) => setBotTokenInput(e.target.value)}
              className="flex-1 min-h-[42px] px-3 rounded-lg border border-slate-300 text-sm font-mono-tabular"
            />
            <button
              type="submit"
              className="min-h-[42px] px-5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold shrink-0"
            >
              تحقق وربط البوت
            </button>
          </div>
        </form>

        <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
          {botTokens.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">لا توجد بوتات مربوطة حتى الآن.</div>
          ) : (
            botTokens.map((b) => (
              <div key={b.id} className="p-4 flex items-center justify-between gap-2 text-xs">
                <div>
                  <div className="font-semibold text-sm text-slate-900">
                    {b.botName} <span className="font-mono-tabular text-sky-700">{b.botUsername}</span>
                  </div>
                  <div className="font-mono-tabular text-slate-500 mt-0.5">
                    Token: {b.maskedToken} · أُضيف {b.createdAt}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onDeleteBotToken(b.id)}
                  aria-label={`حذف البوت ${b.botUsername}`}
                  className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg text-slate-500 hover:text-rose-700 hover:bg-rose-50"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
