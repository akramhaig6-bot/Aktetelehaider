import type {
  AiProvider,
  CaptchaProvider,
  ExtendedSystemSettings,
  ExtendedSystemSettingsUpdatePayload,
  ProxyPoolCheckSummary,
  ProxyPoolProbeEntry,
} from '../types/omni';

export interface ParsedPoolProxy {
  id: string;
  rawLine: string;
  canonicalKey: string;
  protocol: 'SOCKS5' | 'HTTP';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface SingleProxyProbeResult {
  ok: boolean;
  exitIp?: string;
  latencyMs: number;
  error?: string;
}

export function formatProxyExportLine(p: Pick<ParsedPoolProxy, 'host' | 'port' | 'username' | 'password'>): string {
  if (p.username && p.password) {
    return `${p.host}:${p.port}:${p.username}:${p.password}`;
  }
  if (p.username) {
    return `${p.host}:${p.port}:${p.username}`;
  }
  return `${p.host}:${p.port}`;
}

export function parseProxyPoolEntries(
  rawText: string,
  defaultProtocol: 'SOCKS5' | 'HTTP' = 'SOCKS5',
  maxItems = 50
): {
  uniqueInputs: ParsedPoolProxy[];
  duplicateInputs: ParsedPoolProxy[];
  invalidLinesCount: number;
} {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !l.startsWith('#'))
    .slice(0, maxItems);

  const seenKeys = new Set<string>();
  const uniqueInputs: ParsedPoolProxy[] = [];
  const duplicateInputs: ParsedPoolProxy[] = [];
  let invalidLinesCount = 0;

  lines.forEach((line, idx) => {
    let protocol: 'SOCKS5' | 'HTTP' = defaultProtocol;
    let host = '';
    let port = 0;
    let username: string | undefined;
    let password: string | undefined;

    if (/^(socks5|socks|http|https):\/\//i.test(line)) {
      try {
        const u = new URL(line.replace(/^socks:\/\//i, 'socks5://'));
        protocol = u.protocol.toLowerCase().startsWith('http') ? 'HTTP' : 'SOCKS5';
        host = u.hostname;
        port = Number(u.port || (protocol === 'HTTP' ? 8080 : 1080));
        username = u.username ? decodeURIComponent(u.username) : undefined;
        password = u.password ? decodeURIComponent(u.password) : undefined;
      } catch {
        invalidLinesCount += 1;
        return;
      }
    } else if (line.includes('@')) {
      // Support user:pass@ip:port
      const [credsPart, addrPart] = line.split('@');
      const addrPieces = (addrPart || '').split(':').map((s) => s.trim());
      const credPieces = (credsPart || '').split(':');
      host = addrPieces[0] || '';
      port = Number(addrPieces[1]);
      username = credPieces[0] || undefined;
      password = credPieces.slice(1).join(':') || undefined;
    } else {
      const parts = line.split(':').map((p) => p.trim());
      if (parts.length >= 2) {
        host = parts[0];
        port = Number(parts[1]);
        username = parts[2] || undefined;
        password = parts.slice(3).join(':') || undefined;
      }
    }

    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      invalidLinesCount += 1;
      return;
    }

    const canonicalKey = `${protocol.toLowerCase()}://${host.toLowerCase()}:${port}:${username ?? ''}`;
    const entry: ParsedPoolProxy = {
      id: `pool-${idx}-${host}-${port}`,
      rawLine: formatProxyExportLine({ host, port, username, password }),
      canonicalKey,
      protocol,
      host,
      port,
      username,
      password,
    };

    if (seenKeys.has(canonicalKey)) {
      duplicateInputs.push(entry);
    } else {
      seenKeys.add(canonicalKey);
      uniqueInputs.push(entry);
    }
  });

  return { uniqueInputs, duplicateInputs, invalidLinesCount };
}

export function classifyProxyRotation(probes: SingleProxyProbeResult[]): {
  ok: boolean;
  proxyType: 'rotational' | 'sticky' | 'unknown';
  exitIps: string[];
  probesSent: number;
  probesSucceeded: number;
  rotationRatePct: number;
  avgLatencyMs: number;
  probeMode: 'exit_ip_verified' | 'handshake_only' | 'error';
  lastError?: string;
} {
  const probesSent = probes.length;
  const succeeded = probes.filter((p) => p.ok);
  const probesSucceeded = succeeded.length;

  if (probesSucceeded === 0) {
    return {
      ok: false,
      proxyType: 'unknown',
      exitIps: [],
      probesSent,
      probesSucceeded: 0,
      rotationRatePct: 0,
      avgLatencyMs: 0,
      probeMode: 'error',
      lastError: probes.find((p) => p.error)?.error || 'تعذر الاتصال بالبروكسي',
    };
  }

  const avgLatencyMs = Math.round(
    succeeded.reduce((sum, p) => sum + Math.max(1, p.latencyMs), 0) / probesSucceeded
  );

  const exitIps = Array.from(
    new Set(
      succeeded
        .map((p) => p.exitIp?.trim())
        .filter((ip): ip is string => Boolean(ip))
    )
  );

  if (exitIps.length === 0) {
    return {
      ok: true,
      proxyType: 'unknown',
      exitIps: [],
      probesSent,
      probesSucceeded,
      rotationRatePct: 0,
      avgLatencyMs,
      probeMode: 'handshake_only',
    };
  }

  if (exitIps.length > 1) {
    const denom = Math.max(1, probesSucceeded - 1);
    const rotationRatePct = Math.min(100, Math.round(((exitIps.length - 1) / denom) * 100));
    return {
      ok: true,
      proxyType: 'rotational',
      exitIps,
      probesSent,
      probesSucceeded,
      rotationRatePct,
      avgLatencyMs,
      probeMode: 'exit_ip_verified',
    };
  }

  return {
    ok: true,
    proxyType: 'sticky',
    exitIps,
    probesSent,
    probesSucceeded,
    rotationRatePct: 0,
    avgLatencyMs,
    probeMode: 'exit_ip_verified',
  };
}

export function summarizeProxyPool(
  probedEntries: ProxyPoolProbeEntry[],
  duplicateInputs: ParsedPoolProxy[]
): ProxyPoolCheckSummary {
  const seenExitIps = new Set<string>();
  const finalResults: ProxyPoolProbeEntry[] = [];

  for (const item of probedEntries) {
    if (item.status === 'error' || item.probeMode === 'error') {
      finalResults.push({ ...item, status: 'error' });
      continue;
    }

    if (item.proxyType === 'sticky' && item.exitIps.length === 1) {
      const exitIp = item.exitIps[0];
      if (seenExitIps.has(exitIp)) {
        finalResults.push({
          ...item,
          status: 'duplicate',
          error: `IP خارجي مكرر (${exitIp})`,
        });
        continue;
      }
      seenExitIps.add(exitIp);
    }

    finalResults.push({ ...item, status: 'unique' });
  }

  for (const dup of duplicateInputs) {
    finalResults.push({
      id: `${dup.id}-dup`,
      rawLine: dup.rawLine,
      canonicalKey: dup.canonicalKey,
      protocol: dup.protocol,
      host: dup.host,
      port: dup.port,
      username: dup.username,
      password: dup.password,
      status: 'duplicate',
      proxyType: 'unknown',
      exitIps: [],
      probesSent: 0,
      probesSucceeded: 0,
      rotationRatePct: 0,
      avgLatencyMs: 0,
      probeMode: 'error',
      error: 'إدخال مكرر في القائمة النصية',
    });
  }

  const uniqueEntries = finalResults.filter((r) => r.status === 'unique');
  const duplicateCount = finalResults.filter((r) => r.status === 'duplicate').length;
  const errorCount = finalResults.filter((r) => r.status === 'error').length;
  const rotationalCount = uniqueEntries.filter((r) => r.proxyType === 'rotational').length;
  const stickyCount = uniqueEntries.filter((r) => r.proxyType === 'sticky').length;
  const totalInputCount = finalResults.length;
  const uniquenessRatio = totalInputCount > 0 ? Math.round((uniqueEntries.length / totalInputCount) * 100) : 0;

  return {
    totalInputCount,
    uniqueCount: uniqueEntries.length,
    duplicateCount,
    errorCount,
    rotationalCount,
    stickyCount,
    uniquenessRatio,
    results: finalResults,
    uniqueExportLines: uniqueEntries.map((r) => r.rawLine),
  };
}

const VALID_CAPTCHA_PROVIDERS = new Set<CaptchaProvider>(['2captcha', 'anti-captcha', 'capmonster']);
const VALID_AI_PROVIDERS = new Set<AiProvider>(['gemini', 'openai', 'anthropic', 'custom']);

export function sanitizeLogsPath(rawPath: string | undefined, fallback = 'data/logs'): string {
  const cleaned = (rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\.{2,}/g, '')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned || !/^[a-zA-Z0-9_.\-/]+$/.test(cleaned)) {
    return fallback;
  }
  return cleaned.slice(0, 120);
}

export function sanitizeExtendedSettingsInput(
  payload: ExtendedSystemSettingsUpdatePayload,
  current: ExtendedSystemSettings
) {
  const clamp = (val: unknown, min: number, max: number, fb: number) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fb;
    return Math.min(max, Math.max(min, Math.round(n)));
  };

  const connectionTimeoutMs = clamp(payload.connectionTimeoutMs, 1000, 60000, current.connectionTimeoutMs);
  const proxyRetryCount = clamp(payload.proxyRetryCount, 0, 10, current.proxyRetryCount);
  const maxParallelWorkers = clamp(payload.maxParallelWorkers, 1, 64, current.maxParallelWorkers);
  const minDelay = clamp(payload.globalDelayMinMs, 100, 120000, current.globalDelayMinMs);
  const maxDelayRaw = clamp(payload.globalDelayMaxMs, 100, 120000, current.globalDelayMaxMs);
  const globalDelayMinMs = Math.min(minDelay, maxDelayRaw);
  const globalDelayMaxMs = Math.max(minDelay, maxDelayRaw);
  const floodWaitErrorCap = clamp(payload.floodWaitErrorCap, 1, 100, current.floodWaitErrorCap);

  const clientVersion =
    typeof payload.clientVersion === 'string' && payload.clientVersion.trim()
      ? payload.clientVersion.trim().slice(0, 40)
      : current.clientVersion;

  const captchaProvider: CaptchaProvider =
    payload.captchaProvider && VALID_CAPTCHA_PROVIDERS.has(payload.captchaProvider)
      ? payload.captchaProvider
      : current.captchaProvider;

  const aiProvider: AiProvider =
    payload.aiProvider && VALID_AI_PROVIDERS.has(payload.aiProvider)
      ? payload.aiProvider
      : current.aiProvider;

  const aiModel =
    typeof payload.aiModel === 'string' && payload.aiModel.trim()
      ? payload.aiModel.trim().slice(0, 80)
      : current.aiModel;

  const aiBaseUrl =
    typeof payload.aiBaseUrl === 'string' ? payload.aiBaseUrl.trim().slice(0, 200) : current.aiBaseUrl || '';

  return {
    connectionTimeoutMs,
    proxyRetryCount,
    maxParallelWorkers,
    globalDelayMinMs,
    globalDelayMaxMs,
    clientVersion,
    autoUpdateCheck:
      payload.autoUpdateCheck !== undefined ? Boolean(payload.autoUpdateCheck) : current.autoUpdateCheck,
    autoProxyRotation:
      payload.autoProxyRotation !== undefined ? Boolean(payload.autoProxyRotation) : current.autoProxyRotation,
    floodWaitErrorCap,
    logsSavePath: sanitizeLogsPath(payload.logsSavePath, current.logsSavePath),
    captchaProvider,
    aiProvider,
    aiModel,
    aiBaseUrl,
  };
}
