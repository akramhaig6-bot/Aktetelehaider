import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGrowthAlerts,
  computeRampUpDailyCap,
  computeRetentionMetrics,
  detectSilentGhostAdd,
  estimateInviteCampaignEta,
  evaluateAccountEligibilityForInvite,
  evaluateJoinRequestFilters,
  evaluateMinorGuardAndConsent,
  parseTelegramInviteError,
} from './growthLogic';

test('computeRampUpDailyCap follows progressive ramp schedule and health scaling', () => {
  assert.equal(computeRampUpDailyCap({ dayIndex: 1 }), 5);
  assert.equal(computeRampUpDailyCap({ dayIndex: 2 }), 5);
  assert.equal(computeRampUpDailyCap({ dayIndex: 3 }), 10);
  assert.equal(computeRampUpDailyCap({ dayIndex: 4 }), 15);
  assert.equal(computeRampUpDailyCap({ dayIndex: 5 }), 25);
  assert.equal(computeRampUpDailyCap({ dayIndex: 6 }), 35);
  assert.equal(computeRampUpDailyCap({ dayIndex: 12 }), 35);
  assert.equal(computeRampUpDailyCap({ dayIndex: 6, healthScore: 50, scaleByHealth: true }), 17);
  assert.equal(computeRampUpDailyCap({ dayIndex: 6, healthScore: 30, scaleByHealth: true }), 8);
  assert.ok(computeRampUpDailyCap({ dayIndex: 6, isPremium: true }) > 35);
});

test('parseTelegramInviteError extracts exact FloodWait seconds and distinct error codes', () => {
  const fw = parseTelegramInviteError({ errorMessage: 'FLOOD_WAIT_512' });
  assert.equal(fw.code, 'FloodWaitError');
  assert.equal(fw.waitSeconds, 512);
  assert.equal(fw.accountRestriction, true);

  assert.equal(parseTelegramInviteError({ errorMessage: 'PEER_FLOOD' }).code, 'PeerFloodError');
  assert.equal(parseTelegramInviteError({ errorMessage: 'USER_PRIVACY_RESTRICTED' }).code, 'UserPrivacyRestrictedError');
  assert.equal(parseTelegramInviteError({ errorMessage: 'USER_NOT_MUTUAL_CONTACT' }).code, 'UserNotMutualContactError');
  assert.equal(parseTelegramInviteError({ errorMessage: 'USER_CHANNELS_TOO_MUCH' }).code, 'UserChannelsTooMuchError');
  assert.equal(parseTelegramInviteError({ errorMessage: 'USER_BANNED_IN_CHANNEL' }).code, 'UserBannedInChannelError');
  assert.equal(parseTelegramInviteError({ errorMessage: 'USERS_TOO_MUCH' }).code, 'UsersTooMuchError');
  assert.equal(parseTelegramInviteError({ errorMessage: 'CHAT_ADMIN_REQUIRED' }).code, 'ChatAdminRequiredError');
  assert.equal(parseTelegramInviteError({ errorMessage: 'PHONE_NOT_OCCUPIED' }).code, 'PhoneNotOccupiedError');
  assert.equal(parseTelegramInviteError({ errorMessage: 'USER_ALREADY_PARTICIPANT' }).code, 'UserAlreadyParticipantError');
});

test('evaluateJoinRequestFilters detects bots, scam names, disallowed scripts, and avatar/username rules', () => {
  const baseRules = {
    mode: 'rules' as const,
    requireAvatar: true,
    requireUsername: true,
    requireSubscription: true,
    blockObviousBots: true,
    blockScamNames: true,
    blockedWords: ['سبام'],
    allowedScripts: ['arabic' as const, 'latin' as const],
    humanDelayMinSec: 5,
    humanDelayMaxSec: 12,
  };

  assert.equal(
    evaluateJoinRequestFilters({ applicantName: 'أحمد', applicantUsername: '@ahmed_bot', hasAvatar: true, isSubscribed: true }, baseRules).decision,
    'reject'
  );
  assert.equal(
    evaluateJoinRequestFilters({ applicantName: 'Free Crypto Admin', applicantUsername: '@vip', hasAvatar: true, isSubscribed: true }, baseRules).decision,
    'reject'
  );
  assert.equal(
    evaluateJoinRequestFilters({ applicantName: 'Иван', applicantUsername: '@ivan', hasAvatar: true, isSubscribed: true }, baseRules).decision,
    'reject'
  );
  assert.equal(
    evaluateJoinRequestFilters({ applicantName: 'سارة', applicantUsername: '@sara', hasAvatar: true, isSubscribed: false }, baseRules).decision,
    'reject'
  );
  const ok = evaluateJoinRequestFilters({ applicantName: 'خالد علي', applicantUsername: '@khaled', hasAvatar: true, isSubscribed: true }, baseRules);
  assert.equal(ok.decision, 'approve');
  assert.ok(ok.suggestedDelaySec >= 5 && ok.suggestedDelaySec <= 12);
});

test('detectSilentGhostAdd flags when actual member delta lags reported additions', () => {
  const safe = detectSilentGhostAdd({ reportedAddedCount: 10, memberCountBefore: 100, memberCountAfter: 109 });
  assert.equal(safe.isGhostSuspected, false);
  const ghost = detectSilentGhostAdd({ reportedAddedCount: 10, memberCountBefore: 100, memberCountAfter: 102 });
  assert.equal(ghost.isGhostSuspected, true);
  assert.equal(ghost.lossRatioPct, 80);
});

test('evaluateMinorGuardAndConsent blocks suppressed users and minor keywords', () => {
  const blockedSup = evaluateMinorGuardAndConsent({
    username: '@BlockedUser',
    minorKeywords: ['قاصر'],
    suppressedValues: ['blockeduser'],
    excludeMinorKeywords: true,
  });
  assert.equal(blockedSup.allowed, false);
  assert.equal(blockedSup.reasonCode, 'SuppressedDoNotAdd');

  const blockedMinor = evaluateMinorGuardAndConsent({
    displayName: 'طالب مدرسة ابتدائي',
    minorKeywords: ['مدرسة ابتدائي'],
    suppressedValues: [],
    excludeMinorKeywords: true,
  });
  assert.equal(blockedMinor.allowed, false);
  assert.equal(blockedMinor.reasonCode, 'MinorGuardBlocked');

  const allowed = evaluateMinorGuardAndConsent({
    displayName: 'مهندس برمجيات',
    username: '@dev_ali',
    minorKeywords: ['قاصر'],
    suppressedValues: ['other'],
    excludeMinorKeywords: true,
  });
  assert.equal(allowed.allowed, true);
});

test('estimateInviteCampaignEta calculates batches, waves, and duration range', () => {
  const eta = estimateInviteCampaignEta({
    targetCount: 60,
    eligibleAccountCount: 2,
    pacing: {
      batchSize: 3,
      pauseBetweenBatchesMinSec: 60,
      pauseBetweenBatchesMaxSec: 120,
      waveModeEnabled: true,
      waveSize: 20,
      waveRestMinutes: 15,
    },
  });
  assert.equal(eta.totalBatches, 20);
  assert.equal(eta.wavesCount, 3);
  assert.ok(eta.estimatedMinutesMin >= 30);
  assert.ok(eta.estimatedMinutesMax >= eta.estimatedMinutesMin);
});

test('evaluateAccountEligibilityForInvite enforces age, region, role, lock, and attempt caps', () => {
  const res = evaluateAccountEligibilityForInvite(
    {
      id: 'acc-1',
      state: 'Active',
      hasConnectedSession: true,
      proxyId: 'px-1',
      healthScore: 80,
      dailyAddsUsed: 5,
      dailyAddsLimit: 25,
      ageDays: 3,
      regionCode: 'EG',
      role: 'backup',
      attemptsUsedToday: 10,
    },
    {
      minHealthScore: 65,
      minAgeDays: 7,
      targetRegionCode: 'SA',
      allowedRoles: ['inviter'],
      attemptsCapPerAccount: 100,
    }
  );
  assert.equal(res.eligible, false);
  assert.ok(res.reasonsAr.length >= 3);
});

test('computeRetentionMetrics computes D1/D7 retention, churn, and flags bad sources', () => {
  const out = computeRetentionMetrics([
    { sourceList: 'good', status: 'added', createdAtIso: '2026-12-10T10:00:00Z', retainedDay1: true, retainedDay7: true },
    { sourceList: 'good', status: 'added', createdAtIso: '2026-12-10T10:05:00Z', retainedDay1: true, retainedDay7: true },
    { sourceList: 'bad', status: 'added', createdAtIso: '2026-12-10T12:00:00Z', retainedDay1: false, retainedDay7: false, leftAtIso: '2026-12-11T00:00:00Z' },
    { sourceList: 'bad', status: 'added', createdAtIso: '2026-12-10T12:00:00Z', retainedDay1: false, retainedDay7: false, leftAtIso: '2026-12-11T00:00:00Z' },
    { sourceList: 'bad', status: 'added', createdAtIso: '2026-12-10T12:00:00Z', retainedDay1: false, retainedDay7: false, leftAtIso: '2026-12-11T00:00:00Z' },
    { sourceList: 'bad', status: 'added', createdAtIso: '2026-12-10T12:00:00Z', retainedDay1: false, retainedDay7: false, leftAtIso: '2026-12-11T00:00:00Z' },
    { sourceList: 'bad', status: 'added', createdAtIso: '2026-12-10T12:00:00Z', retainedDay1: false, retainedDay7: false, leftAtIso: '2026-12-11T00:00:00Z' },
  ]);
  const bad = out.sources.find((s) => s.sourceList === 'bad')!;
  const good = out.sources.find((s) => s.sourceList === 'good')!;
  assert.equal(good.retentionD7Pct, 100);
  assert.equal(bad.shouldPauseSource, true);
  assert.equal(out.bestHours[0]?.hour, 10);
});

test('buildGrowthAlerts emits alerts for PeerFlood, ghost adds, and expired links', () => {
  const alerts = buildGrowthAlerts({
    peerFloodAccounts: 2,
    floodWaitAccounts: 1,
    fullDestinations: ['@full_grp'],
    ghostAddSuspectedCount: 1,
    highChurnSources: ['bad_list'],
    expiredOrFullLinks: 3,
  });
  assert.equal(alerts.length, 6);
  assert.ok(alerts.some((a) => a.code === 'peer_flood' && a.severity === 'danger'));
  assert.ok(alerts.some((a) => a.code === 'ghost_add'));
});
