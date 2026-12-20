import type {
  AudienceLead,
  WarmingDaySpec,
  WarmingPlanProgress,
  WarmingPlanType,
} from '../types/omni';
import { normalizeTelegramHandle } from './omniLogic';

export function getWarmingPlanTotalDays(planType: WarmingPlanType): number {
  switch (planType) {
    case '14d':
      return 14;
    case '21d':
      return 21;
    case '30d':
      return 30;
  }
}

export function buildGradualWarmingMatrix(planType: WarmingPlanType, customTotalDays?: number): WarmingDaySpec[] {
  const totalDays =
    typeof customTotalDays === 'number' && Number.isFinite(customTotalDays) && customTotalDays >= 1
      ? Math.max(1, Math.min(90, Math.round(customTotalDays)))
      : getWarmingPlanTotalDays(planType);
  const matrix: WarmingDaySpec[] = [];

  for (let day = 1; day <= totalDays; day++) {
    const ratio = day / totalDays;
    let phase: WarmingDaySpec['phase'] = 'passive_read';
    let channelReads = 2;
    let reactions = 0;
    let meshChats = 0;
    let joinTargets = 0;

    if (ratio <= 0.25) {
      phase = 'passive_read';
      channelReads = Math.min(4, 2 + Math.floor(day / 2));
      reactions = day >= 2 ? 1 : 0;
      meshChats = 0;
      joinTargets = 0;
    } else if (ratio <= 0.55) {
      phase = 'light_social';
      channelReads = 4;
      reactions = 2;
      meshChats = 1;
      joinTargets = day % 2 === 0 ? 1 : 0;
    } else if (ratio <= 0.85) {
      phase = 'mesh_join';
      channelReads = 5;
      reactions = 3;
      meshChats = 2;
      joinTargets = 1;
    } else {
      phase = 'production_ready';
      channelReads = 5;
      reactions = 4;
      meshChats = 2;
      joinTargets = 2;
    }

    matrix.push({
      day,
      phase,
      channelReads,
      reactions,
      meshChats,
      joinTargets,
      maxActions: channelReads + reactions + meshChats + joinTargets,
    });
  }

  return matrix;
}

export function getWarmingDaySpec(
  plan: Pick<WarmingPlanProgress, 'currentDay' | 'totalDays' | 'dailyMatrix' | 'planType'>
): WarmingDaySpec {
  const matrix =
    Array.isArray(plan.dailyMatrix) && plan.dailyMatrix.length > 0
      ? plan.dailyMatrix
      : buildGradualWarmingMatrix(plan.planType, plan.totalDays);
  const clampedDay = Math.max(1, Math.min(matrix.length, plan.currentDay || 1));
  return matrix[clampedDay - 1] ?? matrix[0];
}

export function isWarmingPlanDueForDay(
  lastExecutedAtIso: string | null | undefined,
  nowMs = Date.now(),
  cooldownHours = 23
): boolean {
  if (!lastExecutedAtIso) return true;
  const ts = Date.parse(lastExecutedAtIso);
  if (!Number.isFinite(ts)) return true;
  const clampedHours = Math.max(1, Math.min(168, Number(cooldownHours) || 23));
  const cooldownMs = clampedHours * 60 * 60 * 1000;
  return nowMs - ts >= cooldownMs;
}

export function calculateWarmingCompletionPct(
  plan: Pick<WarmingPlanProgress, 'currentDay' | 'totalDays' | 'isCompleted'>
): number {
  if (plan.isCompleted) return 100;
  const total = Math.max(1, plan.totalDays);
  const completedDays = Math.max(0, Math.min(total, (plan.currentDay || 1) - 1));
  return Math.round((completedDays / total) * 100);
}

export function getWarmingPhaseLabelAr(phase: WarmingDaySpec['phase']): string {
  switch (phase) {
    case 'passive_read':
      return 'قراءة سلبية وتصفح آمن';
    case 'light_social':
      return 'تفاعلات خفيفة ورسالة بينية';
    case 'mesh_join':
      return 'ربط بيني متدرج وانضمام';
    case 'production_ready':
      return 'جاهزية قصوى للإنتاج';
  }
}

export function parseBatchChatTargets(rawText: string, maxTargets = 25): string[] {
  const lines = rawText
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !s.startsWith('#'));

  const seen = new Set<string>();
  const targets: string[] = [];

  for (const line of lines) {
    const normalized = normalizeTelegramHandle(line);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(normalized);
    if (targets.length >= maxTargets) break;
  }

  return targets;
}

export function filterScrapedLeads(
  leads: AudienceLead[],
  opts: {
    excludeBots?: boolean;
    onlyWithUsername?: boolean;
    minMessageLength?: number;
  }
): AudienceLead[] {
  return leads.filter((l) => {
    if (opts.excludeBots && (l.isBot || l.isDeleted)) return false;
    if (opts.onlyWithUsername && !l.username.trim()) return false;
    if (opts.minMessageLength && opts.minMessageLength > 0) {
      const len = (l.recentMessage ?? '').trim().length;
      if (len < opts.minMessageLength) return false;
    }
    return true;
  });
}

export function computeTrustBreakdown(acc: {
  sessionAgeDays: number;
  has2FA: boolean;
  hasAvatar: boolean;
  hasBio: boolean;
  warmingHours: number;
}) {
  const agePts = Math.min(25, Math.round(acc.sessionAgeDays * 0.5));
  const twoFaPts = acc.has2FA ? 20 : 0;
  const avatarPts = acc.hasAvatar ? 10 : 0;
  const bioPts = acc.hasBio ? 10 : 0;
  const warmPts = Math.min(20, Math.round(acc.warmingHours * 1.25));
  return {
    basePts: 15,
    agePts,
    twoFaPts,
    avatarPts,
    bioPts,
    warmPts,
  };
}
