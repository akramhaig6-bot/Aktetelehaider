import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyColumnMappingToRows,
  buildBomCsv,
  buildTabularPreview,
  classifyPhoneSyntax,
  compileKeywordMatcher,
  computeDatabaseSplits,
  computeLeadSetDiff,
  detectCsvDelimiter,
  estimateScrapeJob,
  isLeadWithinLastSeenWindow,
  SCRAPE_MODE_CATALOG,
} from './scraperLogic';
import type { AudienceLead } from '../types/omni';

function mkLead(overrides: Partial<AudienceLead>): AudienceLead {
  return {
    id: overrides.id ?? 'lead-1',
    userId: overrides.userId ?? '1',
    username: overrides.username ?? '@user1',
    displayName: overrides.displayName ?? 'أحمد علي',
    bio: overrides.bio ?? '',
    isBot: false,
    isAdmin: false,
    isDeleted: false,
    hasPhoto: true,
    isPremium: false,
    lastSeen: '24h',
    sourceGroup: '@grp',
    inDmFallbackQueue: false,
    ...overrides,
  };
}

test('SCRAPE_MODE_CATALOG exposes all 13 distinct real extraction modes', () => {
  assert.equal(SCRAPE_MODE_CATALOG.length, 13);
  const ids = new Set(SCRAPE_MODE_CATALOG.map((m) => m.id));
  assert.equal(ids.size, 13);
  assert.ok(ids.has('channel_reactions'));
  assert.ok(ids.has('common_members'));
  assert.ok(ids.has('forum_topics'));
  assert.ok(ids.has('my_dialogs'));
  assert.ok(ids.has('bulk_urls'));
});

test('detectCsvDelimiter identifies comma, semicolon, and tab delimiters', () => {
  assert.equal(detectCsvDelimiter('username,phone,name\n@ali,+966501234567,Ali'), ',');
  assert.equal(detectCsvDelimiter('username;phone;name\n@ali;+966501234567;Ali'), ';');
  assert.equal(detectCsvDelimiter('username\tphone\tname\n@ali\t+966501234567\tAli'), '\t');
});

test('buildTabularPreview suggests accurate column mapping and returns up to 4 preview rows', () => {
  const csv = [
    'user_id;username;phone;display_name;bio',
    '101;@ali;+966501112233;علي;مهندس',
    '102;@sara;+971501112233;سارة;مصممة',
    '103;@omar;+201001112233;عمر;مسوق',
    '104;@lina;+965501112233;لينا;محللة',
    '105;@khaled;+966509998877;خالد;مدير',
  ].join('\n');
  const preview = buildTabularPreview(csv);
  assert.equal(preview.delimiter, ';');
  assert.equal(preview.rows.length, 4);
  assert.equal(preview.totalRows, 5);
  assert.equal(preview.suggestedMapping.userId, 0);
  assert.equal(preview.suggestedMapping.username, 1);
  assert.equal(preview.suggestedMapping.phone, 2);
  assert.equal(preview.suggestedMapping.displayName, 3);
  assert.equal(preview.suggestedMapping.bio, 4);
});

test('applyColumnMappingToRows collects line-numbered errors and normalizes t.me URLs', () => {
  const res = applyColumnMappingToRows(
    [
      ['https://t.me/ahmad_dev', '+966501234567', 'أحمد', 'مطور'],
      ['', '123', 'قصير', ''],
      ['', '', '', 'فارغ'],
    ],
    { username: 0, phone: 1, displayName: 2, bio: 3 },
    { hasHeader: true, defaultSourceGroup: '@src', dbId: 'db-1', defaultTags: ['vip'] }
  );
  assert.equal(res.validLeads.length, 1);
  assert.equal(res.validLeads[0].username, '@ahmad_dev');
  assert.equal(res.validLeads[0].dbId, 'db-1');
  assert.deepEqual(res.validLeads[0].tags, ['vip']);
  assert.equal(res.errors.length, 2);
  assert.equal(res.errors[0].lineNumber, 3);
  assert.equal(res.errors[1].lineNumber, 4);
});

test('buildBomCsv prepends UTF-8 BOM, supports semicolon delimiter, and appends profile links', () => {
  const csv = buildBomCsv([mkLead({ username: '@saleh', phone: '+966501234567' })], {
    delimiter: ';',
    includeLinks: true,
    includePhone: true,
    withBom: true,
  });
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.ok(csv.includes('profileLink'));
  assert.ok(csv.includes('https://t.me/saleh'));
  assert.ok(csv.includes(';'));
});

test('estimateScrapeJob warns for high limit and multi-target requirements', () => {
  const high = estimateScrapeJob({
    mode: 'public_list',
    targetCount: 1,
    limitPerTarget: 800,
    accountCount: 1,
    delayMs: 400,
  });
  assert.ok(high.estimatedDurationSec >= 2);
  assert.ok(Boolean(high.warning));

  const common = estimateScrapeJob({
    mode: 'common_members',
    targetCount: 1,
    limitPerTarget: 100,
    accountCount: 2,
    delayMs: 300,
  });
  assert.ok(Boolean(common.warning));
});

test('compileKeywordMatcher handles both comma keywords and regex safely', () => {
  const plain = compileKeywordMatcher('تسويق, برمجة', false)!;
  assert.equal(plain('مهندس برمجة'), true);
  assert.equal(plain('طباخ'), false);

  const rx = compileKeywordMatcher('\\b(dev|eng)\\b', true)!;
  assert.equal(rx('Senior Dev'), true);
  assert.equal(rx('developer'), false);

  assert.equal(compileKeywordMatcher('[invalid', true), null);
});

test('computeDatabaseSplits splits by language and country code', () => {
  const leads = [
    mkLead({ id: '1', displayName: 'أحمد', phone: '+966501112233' }),
    mkLead({ id: '2', displayName: 'John', phone: '+971501112233' }),
    mkLead({ id: '3', displayName: 'علي', phone: '' }),
  ];
  const byLang = computeDatabaseSplits(leads, 'language');
  assert.equal(byLang.Arabic.length, 2);
  assert.equal(byLang.English.length, 1);

  const byCountry = computeDatabaseSplits(leads, 'country');
  assert.equal(byCountry['+966 السعودية'].length, 1);
  assert.equal(byCountry['+971 الإمارات'].length, 1);
  assert.equal(byCountry['بدون رقم'].length, 1);
});

test('computeLeadSetDiff subtracts matching userId, username, or phone', () => {
  const src = [
    mkLead({ id: '1', userId: '10', username: '@keep', phone: '' }),
    mkLead({ id: '2', userId: '20', username: '@drop_u', phone: '' }),
    mkLead({ id: '3', userId: '30', username: '@drop_p', phone: '+966500001111' }),
  ];
  const excl = [
    mkLead({ id: 'x1', userId: '99', username: 'drop_u' }),
    mkLead({ id: 'x2', userId: '98', username: '', phone: '966500001111' }),
  ];
  const diff = computeLeadSetDiff(src, excl);
  assert.equal(diff.length, 1);
  assert.equal(diff[0].username, '@keep');
});

test('classifyPhoneSyntax and isLeadWithinLastSeenWindow validate correctly', () => {
  assert.equal(classifyPhoneSyntax('+966501234567'), 'valid');
  assert.equal(classifyPhoneSyntax('12345'), 'invalid');
  assert.equal(isLeadWithinLastSeenWindow('24h', '3d'), true);
  assert.equal(isLeadWithinLastSeenWindow('month', '3d'), false);
  assert.equal(isLeadWithinLastSeenWindow('month', 'month'), true);
  assert.equal(isLeadWithinLastSeenWindow('hidden', 'hidden'), true);
});
