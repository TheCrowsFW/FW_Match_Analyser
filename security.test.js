'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CONTRACT_VERSION,
  ContractError,
  FLOW_TTL_MS,
  LIMITS,
  canonicalMatchUrl,
  isAllowedMatchUrl,
  validateMessageRequest,
  validateMessageSender,
  validateWorkerResponse,
  validateScrapeResult,
  validateFlowRecord,
  escapeHtml,
} = require('./contracts.js');

const MATCH_URL = 'https://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000';
const FLOW_ID = '1'.repeat(32);
const NONCE = '2'.repeat(32);
const RUNTIME_ID = 'abcdefghijklmnopabcdefghijklmnop';

function result(overrides = {}) {
  return {
    version: CONTRACT_VERSION,
    ok: true,
    stage: 'complete',
    errors: [],
    warnings: [],
    narrative: 'Minute 1\n[0-0]\nOpportunity for Home.',
    telemetry: "1' - H - O_MID_START",
    statistics: null,
    initialTactics: null,
    homeTeam: 'Home',
    awayTeam: 'Away',
    url: MATCH_URL,
    scrapedAt: Date.now(),
    ...overrides,
  };
}

test('match URL policy accepts only the exact HTTPS production match-report route', () => {
  assert.equal(isAllowedMatchUrl(MATCH_URL), true);
  assert.equal(canonicalMatchUrl(MATCH_URL + '/?view=telemetry#end'), MATCH_URL);
  for (const url of [
    'http://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://www.finalwhistle.org.evil/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://www.finalwhistle.org:444/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://user@www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://www.finalwhistle.org/en/api/match/123e4567-e89b-12d3-a456-426614174000',
    'https://www.finalwhistle.org/en/player/123',
    'https://www.finalwhistle.org/en/match/not-a-uuid',
  ]) assert.equal(isAllowedMatchUrl(url), false, url);
});

test('runtime requests reject missing, extra, or malformed fields', () => {
  const valid = { version: CONTRACT_VERSION, type: 'FLOW_GET', flowId: FLOW_ID, nonce: NONCE };
  assert.deepEqual(validateMessageRequest(valid), valid);
  assert.throws(() => validateMessageRequest({ ...valid, extra: true }), ContractError);
  assert.throws(() => validateMessageRequest({ ...valid, type: 'SCRAPE_PAGE' }), ContractError);
  assert.throws(() => validateMessageRequest({ ...valid, nonce: '__proto__' }), ContractError);
});

test('runtime senders must be the exact bound packaged viewer tab', () => {
  for (const packagedViewerUrl of [
    `chrome-extension://${RUNTIME_ID}/viewer.html`,
    'moz-extension://9f470a1b-3c62-4e8d-973d-d195eeaba001/viewer.html',
  ]) {
    const packaged = new URL(packagedViewerUrl);
    const viewerOrigin = `${packaged.protocol}//${packaged.host}`;
    const sender = {
      id: RUNTIME_ID,
      tab: { id: 42 },
      url: `${packagedViewerUrl}?flow=${FLOW_ID}&nonce=${NONCE}`,
    };
    assert.equal(validateMessageSender(sender, RUNTIME_ID, 42, packagedViewerUrl), true);
    assert.throws(
      () => validateMessageSender({ ...sender, id: 'other' }, RUNTIME_ID, 42, packagedViewerUrl),
      ContractError,
    );
    assert.throws(
      () => validateMessageSender({ ...sender, tab: { id: 43 } }, RUNTIME_ID, 42, packagedViewerUrl),
      ContractError,
    );
    for (const hostileUrl of [
      `${viewerOrigin}/other.html`,
      `${viewerOrigin}/viewer.html.evil`,
      `${viewerOrigin}.evil/viewer.html`,
      `${packagedViewerUrl}#forged`,
    ]) {
      assert.throws(
        () => validateMessageSender({ ...sender, url: hostileUrl }, RUNTIME_ID, 42, packagedViewerUrl),
        ContractError,
      );
    }
  }
});

test('scrape result validates and preserves prototype-key statistic labels safely', () => {
  const statistics = Object.create(null);
  Object.defineProperty(statistics, '__proto__', {
    value: { home: '<img src=x onerror=alert(1)>', away: '0' },
    enumerable: true,
  });
  Object.defineProperty(statistics, 'constructor', {
    value: { home: '1', away: '2' },
    enumerable: true,
  });
  const clean = validateScrapeResult(result({ statistics }), MATCH_URL);
  assert.equal(Object.getPrototypeOf(clean.statistics), null);
  assert.equal(Object.hasOwn(clean.statistics, '__proto__'), true);
  assert.equal(clean.statistics.__proto__.home, '<img src=x onerror=alert(1)>');
  assert.equal(Object.prototype.home, undefined);
});

test('scrape result preserves only bounded, observed kickoff tactics', () => {
  const initialTactics = {
    home: {
      mentality: 'NORMAL', style: 'THROUGH_BALLS', marking: 'ZONE',
      defenceFocus: 'NORMAL', preferredSide: 'LEFT_RIGHT',
    },
    away: { mentality: 'ATTACKING', style: 'SHORT_PASSES' },
  };
  const clean = validateScrapeResult(result({ initialTactics }), MATCH_URL);
  assert.equal(Object.getPrototypeOf(clean.initialTactics.home), null);
  assert.deepEqual({ ...clean.initialTactics.home }, initialTactics.home);
  assert.deepEqual({ ...clean.initialTactics.away }, initialTactics.away);

  assert.throws(
    () => validateScrapeResult(result({ initialTactics: {
      home: { mentality: 'NORMAL', unexpected: 'HOSTILE' }, away: {},
    } })),
    error => error instanceof ContractError && error.code === 'INVALID_SHAPE',
  );
  assert.throws(
    () => validateScrapeResult(result({ initialTactics: {
      home: { mentality: 'x'.repeat(LIMITS.tacticValueChars + 1) }, away: {},
    } })),
    error => error instanceof ContractError && error.code === 'INPUT_LIMIT',
  );
});

test('scrape result rejects hostile shape changes and practical size overflows', () => {
  assert.throws(
    () => validateScrapeResult(result({ narrative: 'x'.repeat(LIMITS.narrativeChars + 1) })),
    error => error instanceof ContractError && error.code === 'INPUT_LIMIT',
  );
  assert.throws(() => validateScrapeResult({ ...result(), unexpected: true }), ContractError);
  assert.throws(() => validateScrapeResult(result({ url: MATCH_URL.replace('/en/match/', '/en/player/') })), ContractError);
  assert.throws(() => validateScrapeResult(result({ ok: true, errors: ['failure'] })), ContractError);
});

test('flow records are nonce-bound, expiring, and session-sized', () => {
  const now = Date.now();
  const flow = {
    version: CONTRACT_VERSION,
    flowId: FLOW_ID,
    nonce: NONCE,
    targetTabId: 7,
    viewerTabId: 8,
    targetUrl: MATCH_URL,
    createdAt: now,
    expiresAt: now + FLOW_TTL_MS,
    result: result({ scrapedAt: now }),
  };
  assert.equal(validateFlowRecord(flow, now).targetUrl, MATCH_URL);
  assert.throws(
    () => validateFlowRecord({ ...flow, expiresAt: now + FLOW_TTL_MS + 1 }, now),
    ContractError,
  );
  assert.throws(() => validateFlowRecord(flow, now + FLOW_TTL_MS), ContractError);
});

test('worker responses validate their exact envelope and nested scrape data', () => {
  const valid = {
    version: CONTRACT_VERSION,
    ok: true,
    type: 'FLOW_RESULT',
    result: result(),
  };
  assert.equal(validateWorkerResponse(valid, MATCH_URL).result.homeTeam, 'Home');
  assert.throws(() => validateWorkerResponse({ ...valid, extra: true }, MATCH_URL), ContractError);
  assert.throws(() => validateWorkerResponse({
    version: CONTRACT_VERSION,
    ok: false,
    type: 'FLOW_ERROR',
    error: { code: 'X', message: '<img src=x onerror=alert(1)>', extra: true },
  }), ContractError);
});

test('HTML escaping neutralizes every text/attribute delimiter', () => {
  assert.equal(
    escapeHtml(`<img src="x" onerror='alert(1)'>&`),
    '&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt;&amp;',
  );
});

test('manifest is least-privilege and declares the hardened local display version', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage']);
  assert.equal(Object.hasOwn(manifest, 'host_permissions'), false);
  assert.deepEqual(manifest.background.scripts, ['contracts.js', 'background.js']);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.version, '0.8.1');
  assert.equal(manifest.version_name, '0.8.1-local');
  assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/);
  assert.match(manifest.content_security_policy.extension_pages, /object-src 'none'/);
  assert.match(manifest.content_security_policy.extension_pages, /img-src 'self' blob:/);
  assert.match(manifest.content_security_policy.extension_pages, /connect-src 'none'/);
});
