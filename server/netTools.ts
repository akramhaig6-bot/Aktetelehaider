import dns from 'dns/promises';
import net from 'net';

const TELEGRAM_DCS = [
  { dc: 'DC1', host: '149.154.175.53', port: 443 },
  { dc: 'DC2', host: '149.154.167.51', port: 443 },
  { dc: 'DC3', host: '149.154.175.100', port: 443 },
  { dc: 'DC4', host: '149.154.167.91', port: 443 },
  { dc: 'DC5', host: '91.108.56.130', port: 443 },
];

export function isPrivateOrLoopbackIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = parts;
    if (a === 127) return true; // Loopback
    if (a === 10) return true; // RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC6598
    if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking RFC2544
    if (a >= 224) return true; // Multicast & reserved
    if (a === 0) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '::') return true;
    if (ip.startsWith('fe80:') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true;
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('ff')) return true;
    if (ip.startsWith('::ffff:')) {
      return isPrivateOrLoopbackIp(ip.replace('::ffff:', ''));
    }
    return false;
  }
  return true;
}

export async function validatePublicHost(host: string): Promise<{ safe: boolean; reason?: string }> {
  const clean = host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!clean || clean === 'localhost' || clean.endsWith('.local') || clean.endsWith('.internal')) {
    return { safe: false, reason: 'المضيف المحلي أو الداخلي غير مسموح به.' };
  }
  if (net.isIP(clean)) {
    if (isPrivateOrLoopbackIp(clean)) {
      return { safe: false, reason: 'عناوين الشبكة الداخلية أو Loopback محظورة أمنياً.' };
    }
    return { safe: true };
  }
  try {
    const resolved = await dns.lookup(clean, { all: true });
    if (resolved.length === 0) {
      return { safe: false, reason: 'تعذر حل اسم النطاق (DNS).' };
    }
    for (const addr of resolved) {
      if (isPrivateOrLoopbackIp(addr.address)) {
        return { safe: false, reason: 'اسم النطاق يشير إلى عنوان شبكة داخلي محظور.' };
      }
    }
    return { safe: true };
  } catch {
    return { safe: false, reason: 'تعذر الوصول إلى DNS للتحقق من عنوان الخادم.' };
  }
}

export async function measureTcpConnect(
  host: string,
  port: number,
  timeoutMs = 2500
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        ok,
        latencyMs: ok ? Math.max(1, Date.now() - start) : 0,
        error,
      });
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, 'انتهت مهلة الاتصال TCP'));
    socket.once('error', (err) => finish(false, err.message));

    socket.connect(port, host);
  });
}

export async function probeSocks5Proxy(params: {
  host: string;
  port: number;
  username?: string;
  password?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const timeoutMs = params.timeoutMs ?? 3000;
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;
    let stage: 'greeting' | 'auth' = 'greeting';
    let rxBuffer = Buffer.alloc(0);

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        ok,
        latencyMs: ok ? Math.max(1, Date.now() - start) : 0,
        error,
      });
    };

    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => finish(false, 'انتهت مهلة مصافحة SOCKS5'));
    socket.once('error', (err) => finish(false, err.message));

    socket.once('connect', () => {
      const hasAuth = Boolean(params.username);
      const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
      socket.write(greeting);
    });

    socket.on('data', (chunk) => {
      rxBuffer = Buffer.concat([rxBuffer, chunk]);
      if (stage === 'greeting' && rxBuffer.length >= 2) {
        const ver = rxBuffer[0];
        const method = rxBuffer[1];
        rxBuffer = rxBuffer.subarray(2);
        if (ver !== 0x05) {
          finish(false, 'الخادم لا يدعم بروتوكول SOCKS5.');
          return;
        }
        if (method === 0x00) {
          finish(true);
          return;
        }
        if (method === 0x02) {
          if (!params.username) {
            finish(false, 'البروكسي يتطلب اسم مستخدم وكلمة مرور SOCKS5.');
            return;
          }
          stage = 'auth';
          const uBuf = Buffer.from(params.username, 'utf8').subarray(0, 255);
          const pBuf = Buffer.from(params.password || '', 'utf8').subarray(0, 255);
          const authPkt = Buffer.concat([
            Buffer.from([0x01, uBuf.length]),
            uBuf,
            Buffer.from([pBuf.length]),
            pBuf,
          ]);
          socket.write(authPkt);
          return;
        }
        finish(false, 'رفض البروكسي طرق المصادقة المتاحة (0xFF).');
      } else if (stage === 'auth' && rxBuffer.length >= 2) {
        const status = rxBuffer[1];
        if (status === 0x00) {
          finish(true);
        } else {
          finish(false, 'فشل التحقق من اسم المستخدم أو كلمة مرور SOCKS5.');
        }
      }
    });

    socket.connect(params.port, params.host);
  });
}

let cachedDcSnapshot: {
  checkedAt: number;
  avgPingMs: number;
  dcs: Array<{ dc: string; host: string; latencyMs: number; ok: boolean }>;
} | null = null;

export async function getRealTelegramDcTelemetry() {
  const now = Date.now();
  if (cachedDcSnapshot && now - cachedDcSnapshot.checkedAt < 15000) {
    return cachedDcSnapshot;
  }

  const results = await Promise.all(
    TELEGRAM_DCS.map(async (item) => {
      const probe = await measureTcpConnect(item.host, item.port, 1800);
      return {
        dc: item.dc,
        host: item.host,
        latencyMs: probe.latencyMs,
        ok: probe.ok,
      };
    })
  );

  const okList = results.filter((r) => r.ok);
  const avgPingMs =
    okList.length > 0 ? Math.round(okList.reduce((sum, r) => sum + r.latencyMs, 0) / okList.length) : 0;

  cachedDcSnapshot = {
    checkedAt: now,
    avgPingMs,
    dcs: results,
  };
  return cachedDcSnapshot;
}

function extractIpv4OrIpv6(body: string): string | undefined {
  const trimmed = body.trim();
  // Try JSON { ip: "..." }
  try {
    const parsed = JSON.parse(trimmed) as { ip?: string; origin?: string; query?: string };
    const candidate = (parsed.ip || parsed.query || parsed.origin || '').split(',')[0]?.trim();
    if (candidate && net.isIP(candidate)) return candidate;
  } catch {
    // fallback regex
  }
  const v4 = trimmed.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
  if (v4 && net.isIP(v4[0])) return v4[0];
  return undefined;
}

export async function probeSocks5ExitIp(params: {
  host: string;
  port: number;
  username?: string;
  password?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; exitIp?: string; latencyMs: number; error?: string }> {
  const timeoutMs = params.timeoutMs ?? 4000;
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;
    let stage: 'greeting' | 'auth' | 'connect' | 'http' = 'greeting';
    let rxBuffer = Buffer.alloc(0);
    let handshakeOk = false;

    const finish = (ok: boolean, exitIp?: string, error?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        ok,
        exitIp,
        latencyMs: ok ? Math.max(1, Date.now() - start) : 0,
        error,
      });
    };

    const sendSocksConnect = () => {
      stage = 'connect';
      const targetHost = Buffer.from('api.ipify.org', 'utf8');
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(80, 0);
      const req = Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, targetHost.length]),
        targetHost,
        portBuf,
      ]);
      socket.write(req);
    };

    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => {
      if (handshakeOk) {
        finish(true, undefined, 'نجحت مصافحة SOCKS5 وانتهت مهلة جلب الـ IP الخارجي');
      } else {
        finish(false, undefined, 'انتهت مهلة اتصال SOCKS5');
      }
    });
    socket.once('error', (err) => finish(false, undefined, err.message));
    socket.once('end', () => {
      if (!settled) {
        const bodyIdx = rxBuffer.indexOf('\r\n\r\n');
        if (stage === 'http' && bodyIdx !== -1) {
          const body = rxBuffer.subarray(bodyIdx + 4).toString('utf8');
          const ip = extractIpv4OrIpv6(body);
          finish(true, ip);
        } else if (handshakeOk) {
          finish(true, undefined);
        } else {
          finish(false, undefined, 'أغلق البروكسي الاتصال مبكراً');
        }
      }
    });

    socket.once('connect', () => {
      const hasAuth = Boolean(params.username);
      const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
      socket.write(greeting);
    });

    socket.on('data', (chunk) => {
      rxBuffer = Buffer.concat([rxBuffer, chunk]);

      if (stage === 'greeting' && rxBuffer.length >= 2) {
        const ver = rxBuffer[0];
        const method = rxBuffer[1];
        rxBuffer = rxBuffer.subarray(2);
        if (ver !== 0x05) {
          finish(false, undefined, 'الخادم لا يدعم SOCKS5');
          return;
        }
        if (method === 0x00) {
          handshakeOk = true;
          sendSocksConnect();
          return;
        }
        if (method === 0x02) {
          if (!params.username) {
            finish(false, undefined, 'يتطلب البروكسي اسم مستخدم وكلمة مرور');
            return;
          }
          stage = 'auth';
          const uBuf = Buffer.from(params.username, 'utf8').subarray(0, 255);
          const pBuf = Buffer.from(params.password || '', 'utf8').subarray(0, 255);
          socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
          return;
        }
        finish(false, undefined, 'رفض البروكسي طريقة المصادقة');
        return;
      }

      if (stage === 'auth' && rxBuffer.length >= 2) {
        const status = rxBuffer[1];
        rxBuffer = rxBuffer.subarray(2);
        if (status !== 0x00) {
          finish(false, undefined, 'فشل مصادقة SOCKS5');
          return;
        }
        handshakeOk = true;
        sendSocksConnect();
        return;
      }

      if (stage === 'connect' && rxBuffer.length >= 4) {
        const rep = rxBuffer[1];
        if (rep !== 0x00) {
          finish(true, undefined, `نجحت المصافحة لكن تعذر التوجيه (REP=${rep})`);
          return;
        }
        stage = 'http';
        rxBuffer = Buffer.alloc(0);
        socket.write('GET /?format=json HTTP/1.1\r\nHost: api.ipify.org\r\nConnection: close\r\n\r\n');
        return;
      }

      if (stage === 'http') {
        const text = rxBuffer.toString('utf8');
        const bodyIdx = text.indexOf('\r\n\r\n');
        if (bodyIdx !== -1) {
          const body = text.slice(bodyIdx + 4);
          const ip = extractIpv4OrIpv6(body);
          if (ip) {
            finish(true, ip);
          }
        }
      }
    });

    socket.connect(params.port, params.host);
  });
}

export async function probeHttpProxyExitIp(params: {
  host: string;
  port: number;
  username?: string;
  password?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; exitIp?: string; latencyMs: number; error?: string }> {
  const timeoutMs = params.timeoutMs ?? 4000;
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;
    let rxText = '';
    let tcpConnected = false;

    const finish = (ok: boolean, exitIp?: string, error?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        ok,
        exitIp,
        latencyMs: ok ? Math.max(1, Date.now() - start) : 0,
        error,
      });
    };

    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => {
      if (tcpConnected) {
        finish(true, undefined, 'اتصال TCP ناجح لكن انتهت مهلة استجابة HTTP');
      } else {
        finish(false, undefined, 'انتهت مهلة الاتصال بالبروكسي HTTP');
      }
    });
    socket.once('error', (err) => finish(false, undefined, err.message));

    socket.once('connect', () => {
      tcpConnected = true;
      const authHeader =
        params.username !== undefined
          ? `Proxy-Authorization: Basic ${Buffer.from(`${params.username}:${params.password || ''}`).toString('base64')}\r\n`
          : '';
      socket.write(
        `GET http://api.ipify.org/?format=json HTTP/1.1\r\nHost: api.ipify.org\r\n${authHeader}Connection: close\r\n\r\n`
      );
    });

    socket.on('data', (chunk) => {
      rxText += chunk.toString('utf8');
      const idx = rxText.indexOf('\r\n\r\n');
      if (idx !== -1) {
        const headers = rxText.slice(0, idx);
        const body = rxText.slice(idx + 4);
        if (headers.includes('407')) {
          finish(false, undefined, 'فشل مصادقة بروكسي HTTP (407)');
          return;
        }
        const ip = extractIpv4OrIpv6(body);
        if (ip) {
          finish(true, ip);
        }
      }
    });

    socket.once('end', () => {
      if (!settled) {
        const idx = rxText.indexOf('\r\n\r\n');
        const body = idx !== -1 ? rxText.slice(idx + 4) : rxText;
        const ip = extractIpv4OrIpv6(body);
        if (ip) {
          finish(true, ip);
        } else if (tcpConnected) {
          finish(true, undefined);
        } else {
          finish(false, undefined, 'انقطع الاتصال بالبروكسي HTTP');
        }
      }
    });

    socket.connect(params.port, params.host);
  });
}

export async function probeProxyMultipleTimes(params: {
  protocol: 'SOCKS5' | 'HTTP';
  host: string;
  port: number;
  username?: string;
  password?: string;
  probesCount: number;
  timeoutMs?: number;
}) {
  const results = [];
  const count = Math.min(5, Math.max(1, params.probesCount));
  for (let i = 0; i < count; i++) {
    const res =
      params.protocol === 'SOCKS5'
        ? await probeSocks5ExitIp({
            host: params.host,
            port: params.port,
            username: params.username,
            password: params.password,
            timeoutMs: params.timeoutMs,
          })
        : await probeHttpProxyExitIp({
            host: params.host,
            port: params.port,
            username: params.username,
            password: params.password,
            timeoutMs: params.timeoutMs,
          });
    results.push(res);
    // Short-circuit if first attempt completely fails TCP/handshake
    if (i === 0 && !res.ok) {
      break;
    }
  }
  return results;
}

export async function checkCaptchaProviderBalance(
  provider: '2captcha' | 'anti-captcha' | 'capmonster',
  apiKey: string
): Promise<{ ok: boolean; provider: string; balance?: number; currency?: string; error?: string }> {
  if (!apiKey.trim()) {
    return { ok: false, provider, error: 'مفتاح API للكابتشا غير مضبوط.' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    if (provider === '2captcha') {
      const url = new URL('https://api.2captcha.com/getBalance');
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientKey: apiKey.trim() }),
        signal: controller.signal,
      });
      const data = (await resp.json()) as { errorId?: number; errorDescription?: string; balance?: number };
      if (data.errorId && data.errorId !== 0) {
        return { ok: false, provider, error: data.errorDescription || 'رفض مزود 2captcha المفتاح.' };
      }
      return { ok: true, provider, balance: Number(data.balance ?? 0), currency: 'USD' };
    }

    const endpoint =
      provider === 'anti-captcha'
        ? 'https://api.anti-captcha.com/getBalance'
        : 'https://api.capmonster.cloud/getBalance';

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientKey: apiKey.trim() }),
      signal: controller.signal,
    });
    const data = (await resp.json()) as { errorId?: number; errorDescription?: string; balance?: number };
    if (data.errorId && data.errorId !== 0) {
      return { ok: false, provider, error: data.errorDescription || `رفض مزود ${provider} المفتاح.` };
    }
    return { ok: true, provider, balance: Number(data.balance ?? 0), currency: 'USD' };
  } catch (err) {
    return {
      ok: false,
      provider,
      error: err instanceof Error ? err.message : 'تعذر الاتصال بمزود الكابتشا.',
    };
  } finally {
    clearTimeout(timer);
  }
}
