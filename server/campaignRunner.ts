import {
  accountsRepo,
  appendLogEntry,
  createAutoSqliteBackup,
  getAutoWarmerConfig,
  getExecutionMode,
  getFollowUpRule,
  getKillSwitch,
  getSchedule,
  getSetting,
  growthRepo,
  listAccounts,
  listBlacklist,
  listLeads,
  listScheduledPosts,
  listTasks,
  listThreads,
  listWarmingPlans,
  markThreadOutbound,
  opsRepo,
  setSetting,
  updateScheduledPostStatus,
  upsertAccount,
  upsertBlacklistEntryIdempotent,
  upsertLeads,
  upsertTask,
} from './db';
import {
  isAccountLocked,
  releaseAccountLock,
  tryAcquireAccountLock,
} from './accountBusyLock';
import { emitOperationalEvent } from './automationEvents';
import {
  executeLiveForwarderAndInterceptorPass,
  executeWarmingPlanStep,
  inviteSingleLeadToGroup,
  joinOrLeaveTelegramChat,
  runRealMeshChat,
  runRealWarmChannelAction,
  sendBotReplyMessage,
  sendBotRichPost,
  sendRealDirectMessage,
} from './telegramService';
import {
  effectiveWindow,
  getModeDelayRange,
  isLeadBlacklisted,
  resolveSpintax,
  selectNextWorkerAccount,
  shouldSendMultiStepFollowUp,
} from '../src/engine/omniLogic';
import {
  deriveGrowthRoleFromAccountRole,
  isRoleEligibleForModule,
} from '../src/engine/accountVaultLogic';
import {
  evaluateCircuitBreaker,
  evaluateDestinationCapacity,
} from '../src/engine/operationsLogic';
import {
  DEFAULT_ROTATION_EXCLUSION_RULES,
  DEFAULT_ROTATION_NOTIFICATION_SETTINGS,
  computeAdaptiveDelayState,
  computeEffectiveDailyCap,
  detectDeadStalledTasks,
  evaluateDutyCycle,
  evaluateMinorGuardAndConsent,
  parseTelegramInviteError,
  sampleTimingDelayMs,
  shouldAllowRotationNotification,
  shouldForceAccountSwitch,
  type GrowthAccountRole,
  type InviteMethodMode,
  type RotationExclusionRules,
  type RotationNotificationSettings,
  type RotationProfileId,
  type TimingProfileId,
} from '../src/engine/growthLogic';
import { isWarmingPlanDueForDay } from '../src/engine/warmingAndScraperLogic';

export interface RotationRuntimeConfig {
  rotationProfile: RotationProfileId;
  timingProfile: TimingProfileId;
  dutyCycleEnabled: boolean;
  dutyCycleRestRatio: number;
  dutyCycleMinFleetSize?: number;
  forcedSwitchRestMinutes?: number;
  deadStallThresholdMinutes?: number;
  customMinDelaySec?: number;
  customMaxDelaySec?: number;
  customForceSwitchOps?: number;
  microPauseChancePct?: number;
  microPauseBonusSec?: number;
  minHealthScoreOverride?: number;
  minAgeDaysOverride?: number;
  timezone: string;
  exclusionRules: RotationExclusionRules;
  notificationSettings: RotationNotificationSettings;
}

export const DEFAULT_ROTATION_RUNTIME_CONFIG: RotationRuntimeConfig = {
  rotationProfile: 'balanced',
  timingProfile: 'normal',
  dutyCycleEnabled: true,
  dutyCycleRestRatio: 0.3,
  dutyCycleMinFleetSize: 4,
  forcedSwitchRestMinutes: 10,
  deadStallThresholdMinutes: 15,
  customMinDelaySec: 45,
  customMaxDelaySec: 95,
  customForceSwitchOps: 5,
  microPauseChancePct: 12,
  microPauseBonusSec: 25,
  timezone: 'UTC',
  exclusionRules: DEFAULT_ROTATION_EXCLUSION_RULES,
  notificationSettings: DEFAULT_ROTATION_NOTIFICATION_SETTINGS,
};

export interface CampaignTaskConfig {
  kind: 'group_add' | 'dm_outreach';
  targetGroup?: string;
  spintaxTemplate?: string;
  forwardFromChannel?: string;
  forwardMsgId?: number;
  autoJoinTarget?: boolean;
  targetJoinedByAccountIds?: string[];
  leadIds: string[];
  cursorIndex: number;
  workerIndex: number;
  nextRunAt: number;
  minTrustThreshold: number;
  addedCount?: number;
  privacyFallbackCount?: number;
  skippedCount?: number;
  failedCount?: number;
  selectedAccountIds?: string[];
  allowedRoles?: GrowthAccountRole[];
  batchSize?: number;
  waveModeEnabled?: boolean;
  waveSize?: number;
  waveRestMinutes?: number;
  waveProgressCount?: number;
  consecutiveErrors?: number;
  phoneMode?: boolean;
  dmFallbackOnPrivacy?: boolean;
  skipPreviouslyFailed?: boolean;
  scheduledStartAt?: number;
  targetRegionCode?: string;
  sourceLabel?: string;
  deferredLeadIds?: string[];
  // Section D extensions
  inviteMethod?: InviteMethodMode;
  forceSwitchAfterOps?: number;
  opsSinceLastSwitch?: number;
  lastWorkerId?: string | null;
  adaptiveDelayMultiplier?: number;
  cleanOpsSinceFlood?: number;
  speedMultiplier?: number;
  excludedAccountIdsOnce?: string[];
  perLeadExcludedAccountIds?: Record<string, string[]>;
  // Section E extensions
  timingProfile?: TimingProfileId;
  // Tunable inline overrides
  scheduledEndAt?: number;
  operationTimeoutSec?: number;
  adaptiveStepPct?: number;
  adaptiveMaxMultiplier?: number;
  adaptiveDecayCleanOps?: number;
  scoreWeights?: Partial<import('../src/engine/growthLogic').ScoreWeightsConfig>;
}

export interface BackgroundHooks {
  generateWarmerDialogue?: () => Promise<{ line1: string; line2: string }>;
}

let runnerTimer: ReturnType<typeof setInterval> | null = null;
let tickLocked = false;
let lastStallCheckMs = 0;
const lastRotationNotifMs: Record<string, number> = {};
let hooks: BackgroundHooks = {};

function maybeNotifyRotation(
  eventKey: keyof Omit<RotationNotificationSettings, 'minIntervalSec'>,
  settings: RotationNotificationSettings,
  payload: { eventType: string; severity: 'info' | 'warning' | 'critical'; title: string; message: string; entityId?: string }
): void {
  const nowMs = Date.now();
  const prev = lastRotationNotifMs[eventKey] ?? 0;
  if (!shouldAllowRotationNotification({ eventKey, settings, lastSentAtMs: prev, nowMs })) return;
  lastRotationNotifMs[eventKey] = nowMs;
  void emitOperationalEvent({
    eventType: payload.eventType,
    severity: payload.severity,
    category: 'growth',
    title: payload.title,
    message: payload.message,
    entityType: 'rotation',
    entityId: payload.entityId,
  });
}

export function setBackgroundHooks(nextHooks: BackgroundHooks): void {
  hooks = nextHooks;
}

export async function processCampaignTick(): Promise<void> {
  if (tickLocked) return;
  tickLocked = true;
  try {
    const tasks = listTasks(true);
    const killSwitch = getKillSwitch();
    const globalSchedule = getSchedule();
    const now = Date.now();
    const globalWindow = effectiveWindow(null, globalSchedule, new Date(now));
    const inWorkHours = globalWindow.allowed;
    const rotationCfg = getSetting<RotationRuntimeConfig>('rotationConfig', DEFAULT_ROTATION_RUNTIME_CONFIG);

    // E6: Dead-stall detector runs once per minute (excludes scheduled_sleep & waveRest)
    if (!killSwitch && now - lastStallCheckMs >= 60_000) {
      lastStallCheckMs = now;
      const stallMs = Math.max(1, Math.min(240, Number(rotationCfg.deadStallThresholdMinutes ?? 15))) * 60 * 1000;
      const stalled = detectDeadStalledTasks(tasks, now, stallMs);
      for (const s of stalled) {
        growthRepo.appendAudit({
          action: 'dead_stall_detected',
          outcome: 'warning',
          targetId: s.taskId,
          targetName: s.title,
          detailsAr: s.reasonAr,
        });
        maybeNotifyRotation('onDeadStall', rotationCfg.notificationSettings, {
          eventType: 'rotation.dead_stall',
          severity: 'warning',
          title: `توقف صامت محتمل: ${s.title}`,
          message: s.reasonAr,
          entityId: s.taskId,
        });
      }
    }

    for (const task of tasks) {
      if (!task.configJson) continue;

      let cfg: CampaignTaskConfig;
      try {
        cfg = JSON.parse(task.configJson) as CampaignTaskConfig;
      } catch {
        continue;
      }

      if (killSwitch && task.status === 'running') {
        upsertTask({
          ...task,
          status: 'suspended',
          lastEvent: 'متوقفة بسبب الإيقاف الطارئ العام',
        });
        continue;
      }

      if (!inWorkHours && task.status === 'running') {
        upsertTask({
          ...task,
          status: 'scheduled_sleep',
          lastEvent: 'سبات تلقائي خارج ساعات العمل المجدولة',
        });
        continue;
      }

      if (inWorkHours && !killSwitch && task.status === 'scheduled_sleep') {
        upsertTask({
          ...task,
          status: 'running',
          lastEvent: 'استئناف تلقائي ضمن ساعات العمل',
        });
        continue;
      }

      if (task.status !== 'running') continue;
      if (cfg.scheduledStartAt && now < cfg.scheduledStartAt) continue;
      if (cfg.scheduledEndAt && now >= cfg.scheduledEndAt) {
        upsertTask({
          ...task,
          status: 'completed',
          progress: Math.min(task.total, cfg.cursorIndex),
          lastEvent: 'توقفت الحملة تلقائياً لبلوغ تاريخ/وقت النهاية المحدد.',
          configJson: JSON.stringify(cfg),
        });
        continue;
      }
      if (now < (cfg.nextRunAt || 0)) continue;

      const allLeads = listLeads();
      const leadMap = new Map(allLeads.map((l) => [l.id, l]));

      // D1: Hydrate checkpoint to skip already-processed leads safely on resume
      const checkpoint = growthRepo.getCheckpoint(task.id);
      const processedSet = new Set<string>(checkpoint?.processed_lead_ids ?? []);
      if (checkpoint) {
        if (checkpoint.cursor_index > cfg.cursorIndex) cfg.cursorIndex = checkpoint.cursor_index;
        if (checkpoint.adaptive_delay_multiplier > (cfg.adaptiveDelayMultiplier ?? 1)) {
          cfg.adaptiveDelayMultiplier = checkpoint.adaptive_delay_multiplier;
        }
        if ((cfg.opsSinceLastSwitch ?? 0) === 0 && checkpoint.ops_since_last_switch > 0) {
          cfg.opsSinceLastSwitch = checkpoint.ops_since_last_switch;
        }
        if (!cfg.lastWorkerId && checkpoint.last_worker_id) {
          cfg.lastWorkerId = checkpoint.last_worker_id;
        }
      }

      while (
        cfg.cursorIndex < cfg.leadIds.length &&
        (!leadMap.has(cfg.leadIds[cfg.cursorIndex]) || processedSet.has(cfg.leadIds[cfg.cursorIndex]))
      ) {
        cfg.cursorIndex += 1;
      }

      if (cfg.cursorIndex >= cfg.leadIds.length) {
        upsertTask({
          ...task,
          status: 'completed',
          progress: task.total,
          lastEvent: `اكتملت الحملة (${cfg.addedCount ?? task.progress} منجز، ${cfg.privacyFallbackCount ?? 0} محوّل لـ DM، ${cfg.skippedCount ?? 0} متخطّى، ${cfg.failedCount ?? 0} فاشل)`,
          configJson: JSON.stringify(cfg),
        });
        appendLogEntry('System', task.activeAccountPhone || 'CAMPAIGN', `اكتمال المهمة: ${task.title}`, 'success');
        void emitOperationalEvent({
          eventType: 'campaign.completed',
          severity: 'info',
          category: 'campaigns',
          title: `اكتمال الحملة: ${task.title}`,
          message: `أُنجز ${cfg.addedCount ?? task.progress} سجل وتحوّل ${cfg.privacyFallbackCount ?? 0} إلى DM.`,
          entityType: 'task',
          entityId: task.id,
        });
        continue;
      }

      const growthSettings = growthRepo.getSettings();
      let activeDestMatch: Record<string, unknown> | undefined;

      // Enforce Destination Capacity Guard (200 / 200,000 / Channel first 200) + Auto-Rotation
      if (cfg.kind === 'group_add' && cfg.targetGroup) {
        const cleanDest = cfg.targetGroup.trim().toLowerCase().replace(/^@+/, '');
        const allDests = opsRepo.listDestinations() as Array<Record<string, unknown>>;
        activeDestMatch = allDests.find(
          (d) =>
            String(d.handle ?? '').toLowerCase().replace(/^@+/, '') === cleanDest ||
            String(d.title ?? '').toLowerCase() === cfg.targetGroup?.trim().toLowerCase()
        );
        if (activeDestMatch) {
          const chatType = String(activeDestMatch.chat_type ?? 'supergroup');
          const effectiveLimit = chatType === 'channel' ? 200 : Number(activeDestMatch.capacity_limit ?? 200);
          const cap = evaluateDestinationCapacity({
            memberCount: Number(activeDestMatch.member_count ?? 0),
            capacityLimit: effectiveLimit,
            rotateAfterMembers: Number(activeDestMatch.rotate_after_members ?? 0),
          });
          if (!cap.canAdd || (cap.shouldRotate && activeDestMatch.rotate_target_id)) {
            const nextDest = activeDestMatch.rotate_target_id
              ? allDests.find((d) => String(d.id) === String(activeDestMatch!.rotate_target_id))
              : undefined;
            if (nextDest && (nextDest.handle || nextDest.title)) {
              const oldTarget = cfg.targetGroup;
              cfg.targetGroup = String(nextDest.handle || nextDest.title);
              cfg.targetJoinedByAccountIds = [];
              growthRepo.appendAudit({
                destinationHandle: cfg.targetGroup,
                action: 'destination_rotated',
                outcome: 'rotated',
                detailsAr: `تم تدوير الوجهة تلقائياً من ${oldTarget} إلى ${cfg.targetGroup} (${cap.reasonAr}).`,
              });
              activeDestMatch = nextDest;
            } else if (!cap.canAdd) {
              upsertTask({
                ...task,
                status: 'paused',
                lastEvent: cap.reasonAr,
                configJson: JSON.stringify(cfg),
              });
              void emitOperationalEvent({
                eventType: 'destination.capacity_reached',
                severity: 'warning',
                category: 'growth',
                title: `بلوغ سقف سعة الوجهة: ${cfg.targetGroup}`,
                message: cap.reasonAr,
                entityType: 'task',
                entityId: task.id,
              });
              continue;
            }
          }
        }
      }

      // Enforce Scoped Unified Blacklist & Minor Guard (Decision #2 & #3)
      const targetLead = leadMap.get(cfg.leadIds[cfg.cursorIndex])!;
      const unifiedBlacklist = listBlacklist();
      const targetScope = cfg.kind === 'group_add' ? 'adder' : 'dm';
      if (isLeadBlacklisted(targetLead, unifiedBlacklist, targetScope)) {
        cfg.cursorIndex += 1;
        cfg.skippedCount = (cfg.skippedCount ?? 0) + 1;
        if (cfg.kind === 'group_add') {
          growthRepo.addOutcome({
            taskId: task.id,
            destinationId: activeDestMatch ? String(activeDestMatch.id) : undefined,
            destinationHandle: cfg.targetGroup || '',
            leadId: targetLead.id,
            targetName: targetLead.displayName,
            targetHandle: targetLead.username || targetLead.userId,
            sourceList: cfg.sourceLabel || targetLead.sourceGroup || 'عام',
            status: 'skipped',
            errorCode: 'SuppressedDoNotAdd',
            reasonAr: `محجوب في القائمة السوداء الموحدة (نطاق ${targetScope})`,
          });
        }
        upsertTask({
          ...task,
          progress: Math.min(task.total, cfg.cursorIndex),
          lastEvent: `تخطٍ (${targetLead.displayName}): محجوب في القائمة السوداء (${targetScope})`,
          configJson: JSON.stringify(cfg),
        });
        continue;
      }

      if (cfg.kind === 'group_add') {
        const suppressedValues = (opsRepo.listSuppressionEntries() as Array<{ match_value?: string; scope?: string }>)
          .filter((e) => {
            const s = String(e.scope ?? 'global');
            return s === 'global' || s === 'adder' || s === 'adder_only';
          })
          .map((e) => String(e.match_value ?? ''));
        const guard = evaluateMinorGuardAndConsent({
          displayName: targetLead.displayName,
          bio: targetLead.bio,
          username: targetLead.username,
          userId: targetLead.userId,
          minorKeywords: growthSettings.minorKeywords,
          suppressedValues,
          excludeMinorKeywords: growthSettings.defaultFilters.excludeMinorKeywords,
        });
        if (!guard.allowed) {
          cfg.cursorIndex += 1;
          cfg.skippedCount = (cfg.skippedCount ?? 0) + 1;
          growthRepo.addOutcome({
            taskId: task.id,
            destinationId: activeDestMatch ? String(activeDestMatch.id) : undefined,
            destinationHandle: cfg.targetGroup || '',
            leadId: targetLead.id,
            targetName: targetLead.displayName,
            targetHandle: targetLead.username || targetLead.userId,
            sourceList: cfg.sourceLabel || targetLead.sourceGroup || 'عام',
            status: 'skipped',
            errorCode: guard.reasonCode,
            reasonAr: guard.reasonAr,
          });
          upsertTask({
            ...task,
            progress: Math.min(task.total, cfg.cursorIndex),
            lastEvent: `تخطٍ (${targetLead.displayName}): ${guard.reasonAr}`,
            configJson: JSON.stringify(cfg),
          });
          continue;
        }

        if (cfg.skipPreviouslyFailed ?? growthSettings.defaultFilters.skipPreviouslyFailed) {
          const prevFailed = growthRepo.getPreviouslyFailedOrRejectedHandles();
          const key = (targetLead.username || targetLead.userId || '').trim().toLowerCase().replace(/^@+/, '');
          if (key && prevFailed.has(key)) {
            cfg.cursorIndex += 1;
            cfg.skippedCount = (cfg.skippedCount ?? 0) + 1;
            upsertTask({
              ...task,
              progress: Math.min(task.total, cfg.cursorIndex),
              lastEvent: `تخطٍ (${targetLead.displayName}): مرفوض أو فاشل سابقاً`,
              configJson: JSON.stringify(cfg),
            });
            continue;
          }
        }
      }

      const healthPolicy = opsRepo.getHealthPolicy();
      const roleMatrix = accountsRepo.getRoleMatrix();
      const moduleForKind = cfg.kind === 'group_add' ? 'adder' : 'messaging';
      const nowDate = new Date(now);
      const connectedWorkers = listAccounts(false).filter((a) => {
        if (!a.hasConnectedSession) return false;
        if (cfg.selectedAccountIds && cfg.selectedAccountIds.length > 0 && !cfg.selectedAccountIds.includes(a.id)) {
          return false;
        }
        // A1: Unified Role Source of Truth (AccountRole + reserve isolation)
        if (!isRoleEligibleForModule(a.role, moduleForKind, roleMatrix)) return false;

        // A6: Lightweight in-memory account busy lock
        if (isAccountLocked(a.id)) {
          growthRepo.appendAudit({
            actorAccountId: a.id,
            actorPhone: a.phone,
            destinationHandle: cfg.targetGroup || '',
            action: 'busy_lock_skip',
            outcome: 'skipped',
            detailsAr: `تم تخطي الحساب مؤقتاً لوجود عملية ثقيلة جارية (account_busy_lock).`,
          });
          return false;
        }

        const meta = growthRepo.getAccountMeta(a.id);
        if (meta.is_retired || meta.paused_in_growth) return false;
        if (meta.peer_flood_until && new Date(meta.peer_flood_until).getTime() > now) return false;
        if (meta.flood_wait_until && new Date(meta.flood_wait_until).getTime() > now) return false;

        // A1: Synced derived growth role check
        const effectiveGrowthRole = deriveGrowthRoleFromAccountRole(a.role);
        if (cfg.allowedRoles && cfg.allowedRoles.length > 0 && !cfg.allowedRoles.includes(effectiveGrowthRole)) return false;
        if (cfg.targetRegionCode && meta.region_code && meta.region_code !== cfg.targetRegionCode) return false;

        // A5: Unified Effective Window (global + night lock + optional per-account custom window)
        let customWindow: { startHour: string; endHour: string; activeDays?: string[]; timezone?: string } | null = null;
        if (meta.custom_window_json) {
          try {
            customWindow = JSON.parse(meta.custom_window_json);
          } catch {
            customWindow = null;
          }
        }
        const winCheck = effectiveWindow({ customWindow }, globalSchedule, nowDate);
        if (!winCheck.allowed) return false;

        if (cfg.kind === 'group_add') {
          if (meta.age_days < growthSettings.minAccountAgeDays) return false;
          if (meta.mutual_contacts_only) return false;
          if (meta.attempts_today >= growthSettings.pacing.attemptsCapPerAccount) return false;
          // A4: Unified Daily Cap = Math.min(manualCap, ageTierCap, rampUpCap)
          const capInfo = computeEffectiveDailyCap({
            manualCap: a.dailyAddsCap,
            ageDays: meta.age_days,
            dayIndex: meta.invite_day_index,
            schedule: growthSettings.pacing.dailyCapRampSchedule,
            hardMax: growthSettings.pacing.dailyCapHardMax,
            healthScore: a.healthScore ?? a.trustScore ?? 0,
            scaleByHealth: growthSettings.pacing.scaleQuotaByHealth,
            isPremium: Boolean(meta.is_premium),
          });
          if (a.dailyAddsUsed >= capInfo.effectiveCap) return false;
        }
        const breaker = evaluateCircuitBreaker({
          state: a.state,
          healthScore: a.healthScore ?? a.trustScore ?? 0,
          consecutiveErrors: meta.consecutive_errors,
          floodWaitsInHour: a.floodWaitEvents24h ?? 0,
          policy: healthPolicy,
        });
        return breaker !== 'open';
      });
      // E1 (Decision #4): Conditional Duty Cycle — active ONLY when fleet >= dutyCycleMinFleetSize (default 4)
      const minFleetSize = Math.max(2, Math.min(50, Math.round(Number(rotationCfg.dutyCycleMinFleetSize ?? 4))));
      const restMinutes = Math.max(1, Math.min(240, Math.round(Number(rotationCfg.forcedSwitchRestMinutes ?? 10))));
      let dutyPool = connectedWorkers;
      if (rotationCfg.dutyCycleEnabled && connectedWorkers.length >= minFleetSize) {
        const duty = evaluateDutyCycle({
          activeAccountCount: connectedWorkers.length,
          restRatio: rotationCfg.dutyCycleRestRatio,
          minFleetSize,
        });
        if (duty.active) {
          const notResting = connectedWorkers.filter((a) => {
            const m = growthRepo.getAccountMeta(a.id);
            return !(m.duty_rest_until && new Date(m.duty_rest_until).getTime() > now);
          });
          if (notResting.length >= 1) {
            dutyPool = notResting;
          }
        }
      }

      // D2: Per-lead excluded account IDs (retry failed targets with different accounts)
      const leadExcludedAccounts = new Set<string>(cfg.perLeadExcludedAccountIds?.[targetLead.id] ?? []);
      let selectionPool = dutyPool.filter((a) => !leadExcludedAccounts.has(a.id));
      if (selectionPool.length === 0) selectionPool = dutyPool;

      // D3 (3.5) & D10: Forced switch after opsSinceLastSwitch threshold or manual force_switch
      const effectiveForceSwitchOps =
        (cfg.forceSwitchAfterOps ?? 0) > 0
          ? (cfg.forceSwitchAfterOps ?? 0)
          : Math.max(0, Math.floor(Number(rotationCfg.customForceSwitchOps ?? 0)));
      const forcedByThreshold = shouldForceAccountSwitch({
        opsSinceLastSwitch: cfg.opsSinceLastSwitch ?? 0,
        threshold: effectiveForceSwitchOps,
        eligibleAccountCount: selectionPool.length,
      });
      const onceExcluded = new Set<string>(cfg.excludedAccountIdsOnce ?? []);
      if ((forcedByThreshold && cfg.lastWorkerId) || onceExcluded.size > 0) {
        const altPool = selectionPool.filter(
          (a) => (!forcedByThreshold || a.id !== cfg.lastWorkerId) && !onceExcluded.has(a.id)
        );
        if (altPool.length > 0) {
          selectionPool = altPool;
          if (forcedByThreshold) {
            const switchMsg = `تبديل إجباري للحساب بعد ${cfg.opsSinceLastSwitch} عملية متتالية (العتبة: ${effectiveForceSwitchOps}).`;
            growthRepo.appendAudit({
              actorAccountId: cfg.lastWorkerId ?? undefined,
              destinationHandle: cfg.targetGroup || '',
              action: 'forced_switch',
              outcome: 'rotated',
              detailsAr: switchMsg,
            });
            maybeNotifyRotation('onForcedSwitch', rotationCfg.notificationSettings, {
              eventType: 'rotation.forced_switch',
              severity: 'info',
              title: 'تبديل حساب إجباري',
              message: switchMsg,
              entityId: task.id,
            });
            // E1: Place switched-out account on duty rest when fleet >= minFleetSize
            if (rotationCfg.dutyCycleEnabled && connectedWorkers.length >= minFleetSize && cfg.lastWorkerId) {
              growthRepo.upsertAccountMeta(cfg.lastWorkerId, {
                last_switch_at: new Date(now).toISOString(),
                duty_rest_until: new Date(now + restMinutes * 60 * 1000).toISOString(),
              });
              maybeNotifyRotation('onDutyCycleRest', rotationCfg.notificationSettings, {
                eventType: 'rotation.duty_rest',
                severity: 'info',
                title: 'دخول حساب في استراحة Duty Cycle',
                message: `أُدخل الحساب السابق في راحة مؤقتة (${restMinutes} دقيقة) ضمن دورة ${Math.round(rotationCfg.dutyCycleRestRatio * 100)}%.`,
                entityId: cfg.lastWorkerId,
              });
            }
          }
        }
        cfg.excludedAccountIdsOnce = [];
      }

      const { account: worker, nextIndex } = selectNextWorkerAccount(
        selectionPool,
        task.algorithm || 'weighted-health',
        cfg.workerIndex || 0,
        cfg.minTrustThreshold ?? growthSettings.minHealthScore ?? 65
      );

      if (!worker) {
        upsertTask({
          ...task,
          status: 'paused',
          lastEvent: 'توقف مؤقت: لا توجد حسابات متصلة مؤهلة (تحقق من السقف التصاعدي وقاطع الدائرة والـ PeerFlood والصحة والبروكسي)',
          configJson: JSON.stringify(cfg),
        });
        appendLogEntry('DailyCap', 'ALL', `إيقاف مؤقت للحملة "${task.title}" لعدم توفر عامل مؤهل`, 'warning');
        void emitOperationalEvent({
          eventType: 'campaign.workers_exhausted',
          severity: 'warning',
          category: 'campaigns',
          title: `توقف الحملة مؤقتاً: ${task.title}`,
          message: 'لا توجد حسابات متصلة مؤهلة (تحقق من قاطع الدائرة أو السقف التصاعدي أو البروكسيات).',
          entityType: 'task',
          entityId: task.id,
        });
        continue;
      }

      const delayRange = getModeDelayRange(getExecutionMode());
      const pMin = cfg.kind === 'group_add' ? growthSettings.pacing.pauseBetweenBatchesMinSec : delayRange.minSec;
      const pMax = cfg.kind === 'group_add' ? growthSettings.pacing.pauseBetweenBatchesMaxSec : delayRange.maxSec;
      // E3: Human-like timing profile sampler
      const activeTimingProfile: TimingProfileId = cfg.timingProfile ?? rotationCfg.timingProfile ?? 'normal';
      const baseCooldownMs = sampleTimingDelayMs({
        profile: activeTimingProfile,
        minSec: activeTimingProfile === 'custom' && rotationCfg.customMinDelaySec ? rotationCfg.customMinDelaySec : pMin,
        maxSec: activeTimingProfile === 'custom' && rotationCfg.customMaxDelaySec ? rotationCfg.customMaxDelaySec : pMax,
        microPauseChancePct: rotationCfg.microPauseChancePct,
        microPauseBonusSec: rotationCfg.microPauseBonusSec,
      });
      // D4: Adaptive delay multiplier + D10 user speed multiplier
      const cfgMaxMult = Math.max(1.0, Math.min(10.0, Number(cfg.adaptiveMaxMultiplier ?? 3.0)));
      const adaptiveMult = Math.max(1.0, Math.min(cfgMaxMult, Number(cfg.adaptiveDelayMultiplier ?? 1.0)));
      const userSpeedMult = Math.max(0.5, Math.min(3.0, Number(cfg.speedMultiplier ?? 1.0)));
      const cooldownMs = Math.round(baseCooldownMs * adaptiveMult * userSpeedMult);

      // A6: Acquire in-memory account busy lock for the duration of this operation
      const lockOwner = `campaign:${task.id}`;
      if (!tryAcquireAccountLock(worker.id, { owner: lockOwner, module: cfg.kind === 'group_add' ? 'adder' : 'dm' })) {
        growthRepo.appendAudit({
          actorAccountId: worker.id,
          actorPhone: worker.phone,
          destinationHandle: cfg.targetGroup || '',
          action: 'busy_lock_skip',
          outcome: 'skipped',
          detailsAr: `تخطٍ بسبب انشغال الحساب (${worker.phone}) بعملية أخرى.`,
        });
        cfg.workerIndex = nextIndex;
        upsertTask({ ...task, configJson: JSON.stringify(cfg) });
        continue;
      }

      try {
        if (cfg.kind === 'group_add') {
          if (!cfg.targetGroup) {
            upsertTask({
              ...task,
              status: 'paused',
              lastEvent: 'معرف المجموعة الهدف غير محدد',
            });
            continue;
          }

          if (cfg.autoJoinTarget) {
            const joinedSet = new Set(cfg.targetJoinedByAccountIds ?? []);
            if (!joinedSet.has(worker.id)) {
              try {
                await joinOrLeaveTelegramChat({
                  accountId: worker.id,
                  targetGroup: cfg.targetGroup,
                  action: 'join',
                });
              } catch {
                // Non-fatal if already member or private invite already accepted
              }
              joinedSet.add(worker.id);
              cfg.targetJoinedByAccountIds = Array.from(joinedSet);
            }
          }

          const isBasicGroup = String(activeDestMatch?.chat_type ?? '') === 'basic_group';
          const countBefore = activeDestMatch ? Number(activeDestMatch.member_count ?? 0) : undefined;
          // E5 (Conflict #13): 30s latency switch timeout — marks deferred and switches worker without skipping target
          const opTimeoutSec = Math.max(5, Math.min(180, Math.round(Number(cfg.operationTimeoutSec ?? 30))));
          let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
          let timedOut = false;
          let result: Awaited<ReturnType<typeof inviteSingleLeadToGroup>>;
          try {
            result = await Promise.race([
              inviteSingleLeadToGroup({
                accountId: worker.id,
                targetGroup: cfg.targetGroup,
                lead: targetLead,
                dmFallbackOnPrivacy: cfg.dmFallbackOnPrivacy !== false,
                isBasicGroup,
                phoneMode: Boolean(cfg.phoneMode),
              }),
              new Promise<never>((_, reject) => {
                timeoutHandle = setTimeout(() => {
                  timedOut = true;
                  reject(new Error(`LATENCY_TIMEOUT_${opTimeoutSec}S`));
                }, opTimeoutSec * 1000);
              }),
            ]);
          } catch (raceErr) {
            if (timedOut) {
              cfg.workerIndex = nextIndex;
              cfg.deferredLeadIds = Array.from(new Set([...(cfg.deferredLeadIds ?? []), targetLead.id]));
              cfg.nextRunAt = Date.now() + 2000;
              growthRepo.addOutcome({
                taskId: task.id,
                destinationId: activeDestMatch ? String(activeDestMatch.id) : undefined,
                destinationHandle: cfg.targetGroup,
                accountId: worker.id,
                accountPhone: worker.phone,
                leadId: targetLead.id,
                targetName: targetLead.displayName,
                targetHandle: targetLead.username || targetLead.userId,
                sourceList: cfg.sourceLabel || targetLead.sourceGroup || 'عام',
                status: 'deferred',
                errorCode: 'SoftFailError',
                reasonAr: `تأخر استجابة الشبكة (أكثر من ${opTimeoutSec} ثانية) — أُجّل الهدف وتم تبديل الحساب دون تخطٍ دائم.`,
              });
              growthRepo.appendAudit({
                actorAccountId: worker.id,
                actorPhone: worker.phone,
                targetId: targetLead.id,
                targetName: targetLead.displayName,
                destinationHandle: cfg.targetGroup,
                action: 'latency_timeout',
                outcome: 'deferred',
                detailsAr: `تجاوز ${opTimeoutSec} ثانية — تم التأجيل وتبديل الحساب العامل.`,
              });
              upsertTask({
                ...task,
                activeAccountPhone: worker.phone,
                lastEvent: `تبديل تلقائي بسبب تأخر الاستجابة (>${opTimeoutSec}ث): أُجّل ${targetLead.displayName} دون تخطٍ دائم.`,
                configJson: JSON.stringify(cfg),
              });
              continue;
            }
            throw raceErr;
          } finally {
            if (timeoutHandle) clearTimeout(timeoutHandle);
          }
          growthRepo.recordAccountAttempt(worker.id, { resetErrors: result.status === 'added' });
          cfg.consecutiveErrors = 0;
          cfg.cursorIndex += 1;
          cfg.workerIndex = nextIndex;
          cfg.waveProgressCount = (cfg.waveProgressCount ?? 0) + 1;

          // D3: Track opsSinceLastSwitch
          if (cfg.lastWorkerId === worker.id) {
            cfg.opsSinceLastSwitch = (cfg.opsSinceLastSwitch ?? 0) + 1;
          } else {
            cfg.lastWorkerId = worker.id;
            cfg.opsSinceLastSwitch = 1;
          }

          // D4: Clean operation progresses adaptive delay decay toward 1.0x
          const cleanDelay = computeAdaptiveDelayState({
            currentMultiplier: cfg.adaptiveDelayMultiplier ?? 1.0,
            cleanOpsSinceFlood: cfg.cleanOpsSinceFlood ?? 0,
            event: 'clean',
            maxMultiplier: cfg.adaptiveMaxMultiplier ?? 3.0,
            decayEveryCleanOps: cfg.adaptiveDecayCleanOps ?? 50,
            stepMultiplierPct: cfg.adaptiveStepPct ?? 30,
          });
          cfg.adaptiveDelayMultiplier = cleanDelay.multiplier;
          cfg.cleanOpsSinceFlood = cleanDelay.cleanOpsSinceFlood;

          // Wave Mode Rest
          const waveSize = cfg.waveSize ?? growthSettings.pacing.waveSize;
          const waveEnabled = cfg.waveModeEnabled ?? growthSettings.pacing.waveModeEnabled;
          const waveRestMs =
            waveEnabled && waveSize > 0 && cfg.waveProgressCount >= waveSize
              ? Math.max(1, cfg.waveRestMinutes ?? growthSettings.pacing.waveRestMinutes) * 60 * 1000
              : 0;
          if (waveRestMs > 0) cfg.waveProgressCount = 0;
          cfg.nextRunAt = Date.now() + (waveRestMs > 0 ? waveRestMs : cooldownMs);

          let outcomeStatus: 'added' | 'invited' | 'skipped' | 'deferred' = 'added';
          if (result.status === 'added') {
            cfg.addedCount = (cfg.addedCount ?? 0) + 1;
            opsRepo.bumpDestinationMemberCount(cfg.targetGroup, 1);
            outcomeStatus = 'added';
          } else if (result.status === 'privacy_restricted') {
            // A3: Protect DM Fallback verbatim + add to unified blacklist as scope='adder_only'
            cfg.privacyFallbackCount = (cfg.privacyFallbackCount ?? 0) + 1;
            const privacyVal = (targetLead.username || targetLead.userId || '').trim();
            if (privacyVal) {
              const privacyType = targetLead.username ? 'username' : 'userId';
              upsertBlacklistEntryIdempotent({
                type: privacyType,
                value: privacyVal,
                reason: 'privacy_restricted',
                scope: 'adder_only',
                addedBy: 'auto',
              });
              opsRepo.addSuppressionEntry({
                matchType: privacyType,
                matchValue: privacyVal,
                reason: 'privacy_restricted',
                consentSource: 'auto_privacy_handler',
                scope: 'adder_only',
                addedBy: 'auto',
                notes: 'مقيّد بالخصوصية — ممنوع من الإضافة فقط ومتاح لمسار DM Fallback.',
              });
            }
            outcomeStatus = 'skipped';
          } else if (result.status === 'soft_fail') {
            cfg.deferredLeadIds = [...(cfg.deferredLeadIds ?? []), targetLead.id];
            outcomeStatus = 'deferred';
          } else {
            cfg.skippedCount = (cfg.skippedCount ?? 0) + 1;
            outcomeStatus = 'skipped';
          }

          growthRepo.addOutcome({
            taskId: task.id,
            destinationId: activeDestMatch ? String(activeDestMatch.id) : undefined,
            destinationHandle: cfg.targetGroup,
            accountId: worker.id,
            accountPhone: worker.phone,
            leadId: targetLead.id,
            targetName: targetLead.displayName,
            targetHandle: targetLead.username || targetLead.userId,
            sourceList: cfg.sourceLabel || targetLead.sourceGroup || 'عام',
            consentSource: targetLead.inDmFallbackQueue ? 'dm_fallback' : 'direct_invite',
            status: outcomeStatus,
            errorCode: result.errorCode as import('../src/engine/growthLogic').GrowthErrorCode | undefined,
            reasonAr: result.message,
            memberCountBefore: countBefore,
            memberCountAfter: result.status === 'added' && countBefore !== undefined ? countBefore + 1 : countBefore,
          });
          growthRepo.appendAudit({
            actorAccountId: worker.id,
            actorPhone: worker.phone,
            targetId: targetLead.id,
            targetName: targetLead.displayName,
            targetHandle: targetLead.username || targetLead.userId,
            destinationHandle: cfg.targetGroup,
            action: 'invite_member',
            outcome: outcomeStatus,
            errorCode: result.errorCode,
            detailsAr: result.message,
          });

          // D1: Persist checkpoint above configJson after each processed target
          processedSet.add(targetLead.id);
          growthRepo.upsertCheckpoint(task.id, {
            cursorIndex: cfg.cursorIndex,
            processedLeadIds: Array.from(processedSet),
            addedCount: cfg.addedCount ?? 0,
            skippedCount: cfg.skippedCount ?? 0,
            failedCount: cfg.failedCount ?? 0,
            privacyFallbackCount: cfg.privacyFallbackCount ?? 0,
            lastLeadId: targetLead.id,
            adaptiveDelayMultiplier: cfg.adaptiveDelayMultiplier ?? 1.0,
            cleanOpsSinceFlood: cfg.cleanOpsSinceFlood ?? 0,
            opsSinceLastSwitch: cfg.opsSinceLastSwitch ?? 0,
            lastWorkerId: cfg.lastWorkerId ?? worker.id,
          });

          const doneCount = Math.min(task.total, cfg.cursorIndex);
          const isFinished = cfg.cursorIndex >= cfg.leadIds.length;
          upsertTask({
            ...task,
            status: isFinished ? 'completed' : 'running',
            progress: doneCount,
            activeAccountPhone: worker.phone,
            lastEvent: `${targetLead.displayName}: ${result.message} (${worker.phone})${waveRestMs > 0 ? ' · استراحة موجة' : ''}`,
            configJson: JSON.stringify(cfg),
          });
        } else {
          const peer = targetLead.username || targetLead.userId;
          const text = resolveSpintax(
            cfg.spintaxTemplate || '{مرحباً|أهلاً بك} {الاسم}',
            { الاسم: targetLead.displayName },
            cfg.cursorIndex
          );
          await sendRealDirectMessage({
            accountId: worker.id,
            peer,
            text,
            leadDisplayName: targetLead.displayName,
            forwardFromChannel: cfg.forwardFromChannel,
            forwardMsgId: cfg.forwardMsgId,
          });
          if (targetLead.inDmFallbackQueue) {
            upsertLeads([{ ...targetLead, inDmFallbackQueue: false }]);
          }
          cfg.cursorIndex += 1;
          cfg.workerIndex = nextIndex;
          cfg.nextRunAt = Date.now() + cooldownMs;
          cfg.addedCount = (cfg.addedCount ?? 0) + 1;

          const doneCount = Math.min(task.total, cfg.cursorIndex);
          const isFinished = cfg.cursorIndex >= cfg.leadIds.length;
          upsertTask({
            ...task,
            status: isFinished ? 'completed' : 'running',
            progress: doneCount,
            activeAccountPhone: worker.phone,
            lastEvent: `أُرسلت رسالة DM إلى ${targetLead.displayName} عبر ${worker.phone}`,
            configJson: JSON.stringify(cfg),
          });
        }
      } catch (err) {
        const parsed = parseTelegramInviteError(err);
        const policyAction = growthSettings.errorPolicies[parsed.code] ?? 'retry';
        cfg.workerIndex = nextIndex;
        cfg.consecutiveErrors = (cfg.consecutiveErrors ?? 0) + 1;

        if (parsed.code === 'FloodWaitError') {
          // D4: +30% adaptive delay capped at 3.0x on FloodWait
          const floodDelay = computeAdaptiveDelayState({
            currentMultiplier: cfg.adaptiveDelayMultiplier ?? 1.0,
            cleanOpsSinceFlood: cfg.cleanOpsSinceFlood ?? 0,
            event: 'flood',
            maxMultiplier: cfg.adaptiveMaxMultiplier ?? 3.0,
            decayEveryCleanOps: cfg.adaptiveDecayCleanOps ?? 50,
            stepMultiplierPct: cfg.adaptiveStepPct ?? 30,
          });
          cfg.adaptiveDelayMultiplier = floodDelay.multiplier;
          cfg.cleanOpsSinceFlood = 0;
          growthRepo.recordAccountAttempt(worker.id, {
            restricted: true,
            error: true,
            floodWaitSec: parsed.waitSeconds,
            quarantineThreshold: growthSettings.pacing.quarantineAfterRestrictions,
            autoRetireThreshold: growthSettings.autoRetireAfterRestrictions,
          });
          upsertAccount({ ...worker, state: 'FloodWait', floodWaitEvents24h: (worker.floodWaitEvents24h ?? 0) + 1 });
        } else if (parsed.code === 'PeerFloodError') {
          growthRepo.recordAccountAttempt(worker.id, {
            restricted: true,
            error: true,
            peerFloodHours: growthSettings.pacing.peerFloodCooldownHours,
            quarantineThreshold: growthSettings.pacing.quarantineAfterRestrictions,
            autoRetireThreshold: growthSettings.autoRetireAfterRestrictions,
          });
          upsertAccount({ ...worker, state: 'PeerFlood' });
        } else if (parsed.code === 'UserNotMutualContactError') {
          growthRepo.upsertAccountMeta(worker.id, { mutual_contacts_only: 1 });
          growthRepo.recordAccountAttempt(worker.id, { error: true });
        } else {
          growthRepo.recordAccountAttempt(worker.id, { error: true });
        }

        if (parsed.permanentSkip || policyAction === 'skip') {
          cfg.cursorIndex += 1;
          cfg.skippedCount = (cfg.skippedCount ?? 0) + 1;
        } else if (policyAction === 'dm_fallback') {
          upsertLeads([{ ...targetLead, inDmFallbackQueue: true }]);
          // A3: Register in unified blacklist with scope='adder_only' so DM Fallback stays completely unblocked
          const privacyVal = (targetLead.username || targetLead.userId || '').trim();
          if (privacyVal) {
            const privacyType = targetLead.username ? 'username' : 'userId';
            upsertBlacklistEntryIdempotent({
              type: privacyType,
              value: privacyVal,
              reason: 'privacy_restricted',
              scope: 'adder_only',
              addedBy: 'auto',
            });
            opsRepo.addSuppressionEntry({
              matchType: privacyType,
              matchValue: privacyVal,
              reason: 'privacy_restricted',
              consentSource: 'auto_privacy_handler',
              scope: 'adder_only',
              addedBy: 'auto',
              notes: 'مقيّد بالخصوصية — ممنوع من الإضافة فقط ومتاح لمسار DM Fallback.',
            });
          }
          cfg.cursorIndex += 1;
          cfg.privacyFallbackCount = (cfg.privacyFallbackCount ?? 0) + 1;
        } else {
          cfg.failedCount = (cfg.failedCount ?? 0) + 1;
        }

        if (cfg.kind === 'group_add') {
          growthRepo.addOutcome({
            taskId: task.id,
            destinationId: activeDestMatch ? String(activeDestMatch.id) : undefined,
            destinationHandle: cfg.targetGroup || '',
            accountId: worker.id,
            accountPhone: worker.phone,
            leadId: targetLead.id,
            targetName: targetLead.displayName,
            targetHandle: targetLead.username || targetLead.userId,
            sourceList: cfg.sourceLabel || targetLead.sourceGroup || 'عام',
            status: parsed.permanentSkip || policyAction === 'skip' ? 'skipped' : 'failed',
            errorCode: parsed.code,
            reasonAr: parsed.messageAr,
          });
          growthRepo.appendAudit({
            actorAccountId: worker.id,
            actorPhone: worker.phone,
            targetId: targetLead.id,
            targetName: targetLead.displayName,
            targetHandle: targetLead.username || targetLead.userId,
            destinationHandle: cfg.targetGroup || '',
            action: 'invite_error',
            outcome: policyAction,
            errorCode: parsed.code,
            detailsAr: parsed.messageAr,
          });
        }

        const shouldStopTask =
          policyAction === 'stop_task' ||
          cfg.consecutiveErrors >= Math.max(1, growthSettings.pacing.consecutiveErrorsStopLimit);

        cfg.nextRunAt = Date.now() + (parsed.waitSeconds > 0 && connectedWorkers.length <= 1 ? parsed.waitSeconds * 1000 : cooldownMs);
        upsertTask({
          ...task,
          status: shouldStopTask ? 'paused' : task.status,
          activeAccountPhone: worker.phone,
          progress: Math.min(task.total, cfg.cursorIndex),
          lastEvent: shouldStopTask
            ? `إيقاف تلقائي للحملة (${worker.phone}): ${parsed.messageAr}`
            : `تنبيه (${worker.phone}): ${parsed.messageAr}`,
          configJson: JSON.stringify(cfg),
        });
      } finally {
        releaseAccountLock(worker.id, lockOwner);
      }
    }

    // Multi-step Automatic Follow-Up Sequence Execution (Module 7.2)
    if (!killSwitch && inWorkHours) {
      const rule = getFollowUpRule();
      if (rule.enabled) {
        const threads = listThreads();
        for (const t of threads) {
          const check = shouldSendMultiStepFollowUp(t, rule, now);
          if (!check.due || !t.accountId || !t.peerId) continue;

          const text = resolveSpintax(check.message, { الاسم: t.leadName }, now % 13);
          try {
            if (t.accountId.startsWith('bot-')) {
              await sendBotReplyMessage(
                t.accountId,
                t.peerId,
                text,
                t.id,
                check.isFinalStep,
                check.nextStepIndex
              );
            } else {
              await sendRealDirectMessage({
                accountId: t.accountId,
                peer: t.peerId,
                text,
                threadId: t.id,
                markFollowUpSent: check.isFinalStep,
                followUpStep: check.nextStepIndex,
              });
            }
            appendLogEntry(
              'System',
              t.accountPhone,
              `إرسال المتابعة التلقائية (الخطوة ${check.nextStepIndex}) إلى ${t.leadName}`,
              'success'
            );
          } catch (err) {
            markThreadOutbound(t.id, new Date().toISOString(), check.isFinalStep, check.nextStepIndex);
            appendLogEntry(
              'System',
              t.accountPhone,
              `تعذر إرسال المتابعة إلى ${t.leadName}: ${err instanceof Error ? err.message : 'خطأ'}`,
              'warning'
            );
          }
          break; // 1 follow-up per tick to keep rate-limits safe
        }
      }
    }

    // Scheduled Bot Rich Posts Execution (Module 8.1)
    if (!killSwitch) {
      const duePosts = listScheduledPosts()
        .filter((p) => {
          if (p.status !== 'pending') return false;
          const ts = Date.parse(p.scheduleAtIso);
          return Number.isFinite(ts) && ts <= now;
        })
        .slice(0, 2);

      for (const post of duePosts) {
        try {
          await sendBotRichPost({
            botId: post.botId,
            chatId: post.chatId,
            text: post.text,
            mediaUrl: post.mediaUrl,
            buttonText: post.buttonText,
            buttonUrl: post.buttonUrl,
          });
          updateScheduledPostStatus(post.id, 'sent');
        } catch (err) {
          updateScheduledPostStatus(post.id, 'failed', err instanceof Error ? err.message : 'فشل النشر المجدول');
        }
      }
    }

    // Background Auto-Warmer Scheduler (Module 3.1 / 3.2)
    if (!killSwitch && inWorkHours) {
      const warmerCfg = getAutoWarmerConfig();
      const lastRunMs = warmerCfg.lastRunIso ? Date.parse(warmerCfg.lastRunIso) : 0;
      const intervalMs = Math.max(5, warmerCfg.intervalMinutes) * 60 * 1000;

      if (warmerCfg.enabled && (!lastRunMs || now - lastRunMs >= intervalMs)) {
        setSetting('autoWarmerConfig', {
          ...warmerCfg,
          lastRunIso: new Date(now).toISOString(),
        });

        const warmCandidates = listAccounts(false)
          .filter((a) => a.hasConnectedSession && (a.state === 'Active' || a.state === 'Warming'))
          .sort((a, b) => a.warmingHours - b.warmingHours);

        if (warmCandidates.length > 0 && warmerCfg.channels.length > 0) {
          const acc = warmCandidates[0];
          try {
            await runRealWarmChannelAction({
              accountId: acc.id,
              channels: warmerCfg.channels,
              reactEmoji: warmerCfg.reactEmoji || undefined,
            });
          } catch (err) {
            appendLogEntry(
              'System',
              acc.phone,
              `تعذر جولة التسخين المجدولة: ${err instanceof Error ? err.message : 'خطأ'}`,
              'warning'
            );
          }

          if (warmerCfg.enableP2pAiChat && warmCandidates.length >= 2) {
            const partner = warmCandidates[1];
            try {
              const pair = hooks.generateWarmerDialogue
                ? await hooks.generateWarmerDialogue()
                : {
                    line1: 'السلام عليكم، كيف الأمور اليوم؟',
                    line2: 'وعليكم السلام، كل شيء ممتاز ولله الحمد!',
                  };
              await runRealMeshChat({
                fromAccountId: acc.id,
                toAccountId: partner.id,
                message: pair.line1,
                twoWayReplyText: pair.line2,
              });
            } catch {
              // ignore non-fatal mesh chat glitch
            }
          }
        }
      }

      // Gradual Warming Plans daily progression (DB-21) + Auto-Graduation to Active
      const duePlan = listWarmingPlans().find((p) => !p.isCompleted && isWarmingPlanDueForDay(p.lastExecutedAt, now, p.cooldownHours ?? 23));
      if (duePlan) {
        const planAccount = listAccounts(false).find((a) => a.id === duePlan.accountId);
        if (planAccount?.hasConnectedSession && (planAccount.state === 'Active' || planAccount.state === 'Warming')) {
          try {
            await executeWarmingPlanStep(duePlan.accountId, false);
          } catch (err) {
            appendLogEntry(
              'System',
              planAccount.phone,
              `تعذر تنفيذ خطوة خطة التسخين (${duePlan.planType}): ${err instanceof Error ? err.message : 'خطأ'}`,
              'warning'
            );
          }
        }
      }

      // Auto-graduate completed warming plans to Active when enabled
      const runtimeNotif = opsRepo.getNotificationSettings();
      if (runtimeNotif.autoGraduateWarming) {
        const completedPlans = listWarmingPlans().filter((p) => p.isCompleted);
        for (const cp of completedPlans) {
          const acc = listAccounts(false).find((a) => a.id === cp.accountId);
          if (acc && acc.state === 'Warming') {
            upsertAccount({
              ...acc,
              state: 'Active',
              spamBotSummary: 'تخرّج تلقائي من خطة التسخين وتحوّل إلى حالة نشط.',
            });
            appendLogEntry('System', acc.phone, 'ترقية تلقائية للحساب من Warming إلى Active بعد اكتمال خطة التسخين.', 'success');
            void emitOperationalEvent({
              eventType: 'account.warming_completed',
              severity: 'info',
              category: 'health',
              title: `اكتمال تسخين الحساب ${acc.displayName}`,
              message: `تمت ترقية الحساب (${acc.phone}) تلقائياً إلى الحالة النشطة (Active).`,
              entityType: 'account',
              entityId: acc.id,
            });
          }
        }
      }

      // Periodic Retention Auto-Pruning (every 12h) & Auto-Backup marker
      const lastPruneMs = runtimeNotif.lastRetentionPruneAt ? Date.parse(runtimeNotif.lastRetentionPruneAt) : 0;
      if (!lastPruneMs || now - lastPruneMs >= 12 * 3_600_000) {
        const pruned = opsRepo.pruneExpiredOperationalRows(runtimeNotif.retentionDays);
        const totalDeleted =
          pruned.deletedAlerts +
          pruned.deletedWebhookDeliveries +
          pruned.deletedProxyChecks +
          pruned.deletedHealthSnapshots;
        if (totalDeleted > 0) {
          appendLogEntry('System', 'retention', `تنظيف السجلات المنتهية تلقائياً (أكثر من ${runtimeNotif.retentionDays} يوماً): أُزيل ${totalDeleted} سجل.`, 'info');
        }
      }

      if (runtimeNotif.autoBackupEnabled) {
        const lastBkMs = runtimeNotif.lastAutoBackupAt ? Date.parse(runtimeNotif.lastAutoBackupAt) : 0;
        const bkIntervalMs = Math.max(1, runtimeNotif.autoBackupIntervalHours) * 3_600_000;
        if (!lastBkMs || now - lastBkMs >= bkIntervalMs) {
          const bkResult = await createAutoSqliteBackup();
          if (bkResult.ok) {
            opsRepo.markAutoBackupTimestamp(new Date(now).toISOString());
            appendLogEntry(
              'System',
              'backup',
              `تم إنشاء نسخة احتياطية تلقائية فعلية (${bkResult.filePath}).`,
              'info'
            );
          } else {
            appendLogEntry(
              'System',
              'backup',
              `فشل إنشاء النسخة الاحتياطية التلقائية: ${bkResult.error ?? 'خطأ غير معروف'}.`,
              'critical'
            );
          }
        }
      }

      if (runtimeNotif.autoPollForwarders) {
        const lastPollMs = Number(getSetting<number>('last_forwarder_poll_ms', 0) || 0);
        if (!lastPollMs || now - lastPollMs >= 5 * 60_000) {
          const hasEnabledRules =
            (opsRepo.listForwarderLinks() as Array<{ enabled?: unknown }>).some((f) => Boolean(f.enabled)) ||
            (opsRepo.listInterceptorRules() as Array<{ enabled?: unknown }>).some((r) => Boolean(r.enabled));
          if (hasEnabledRules) {
            const candidate = listAccounts(false).find(
              (a) => a.hasConnectedSession && !a.isDisabled && !a.isArchived && a.state === 'Active' && !isAccountLocked(a.id)
            );
            if (!candidate) {
              const lastSkipMs = Number(getSetting<number>('last_forwarder_skip_log_ms', 0) || 0);
              if (!lastSkipMs || now - lastSkipMs >= 3_600_000) {
                setSetting('last_forwarder_skip_log_ms', now);
                appendLogEntry(
                  'System',
                  'forwarders',
                  'تم تجاوز الجولة التلقائية لتحويل المنشورات: لا توجد جلسة MTProto نشطة ومتصلة حالياً.',
                  'info'
                );
              }
            } else if (tryAcquireAccountLock(candidate.id, { owner: 'auto_forwarder_poll', module: 'other' })) {
              setSetting('last_forwarder_poll_ms', now);
              try {
                await executeLiveForwarderAndInterceptorPass({
                  accountId: candidate.id,
                  messagesPerSource: 3,
                  kind: 'both',
                  deduplicate: true,
                });
              } catch (err) {
                appendLogEntry(
                  'System',
                  candidate.phone,
                  `تعذر تنفيذ الجولة التلقائية للمحولات: ${err instanceof Error ? err.message : 'خطأ غير معروف'}.`,
                  'warning'
                );
              } finally {
                releaseAccountLock(candidate.id);
              }
            }
          }
        }
      }
    }
  } finally {
    tickLocked = false;
  }
}

export function startCampaignRunner(): void {
  if (runnerTimer) return;
  runnerTimer = setInterval(() => {
    void processCampaignTick();
  }, 2000);
}

export function triggerImmediateCampaignTick(): void {
  void processCampaignTick();
}
