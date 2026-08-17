'use strict';

/**
 * Shared trust-boundary contracts for the service worker and viewer.
 *
   * This file is deliberately dependency-free and usable from Chrome, Firefox,
   * and Node's built-in test runner. It validates structure and budgets; it does not
 * interpret or alter any match-analysis formula.
 */
(function exposeContracts(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FWAnalyserContracts = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildContracts() {
  // Version 2 adds the bounded pre-match initialTactics field to the exact scrape
  // envelope. Old session records fail closed and are removed by the worker cleanup.
  const CONTRACT_VERSION = 2;
  const FLOW_TTL_MS = 30 * 60 * 1000;
  const STALE_AFTER_MS = 5 * 60 * 1000;
  const FLOW_ID_RE = /^[0-9a-f]{32}$/;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const MATCH_PATH_RE = new RegExp(`^/en/match/(${UUID_RE.source.slice(1, -1)})/?$`, 'i');

  const LIMITS = Object.freeze({
    narrativeChars: 250_000,
    telemetryChars: 250_000,
    teamNameChars: 160,
    urlChars: 400,
    statisticRows: 250,
    statisticLabelChars: 160,
    statisticValueChars: 80,
    tacticValueChars: 40,
    messages: 24,
    messageChars: 500,
  });

  const RESULT_KEYS = Object.freeze([
    'version', 'ok', 'stage', 'errors', 'warnings', 'narrative',
    'telemetry', 'statistics', 'initialTactics', 'homeTeam', 'awayTeam', 'url', 'scrapedAt',
  ]);
  const RESULT_STAGES = new Set([
    'complete', 'scrape-failed', 'wrong-page', 'stale-page',
    'expired', 'permission-denied', 'internal-error',
  ]);
  const REQUEST_KEYS = Object.freeze(['version', 'type', 'flowId', 'nonce']);
  const REQUEST_TYPES = new Set(['FLOW_GET', 'FLOW_SCRAPE', 'FLOW_CLEAR']);
  const RESPONSE_TYPES = new Set(['FLOW_RESULT', 'FLOW_CLEARED', 'FLOW_ERROR']);

  class ContractError extends Error {
    constructor(code, message) {
      super(`${code}: ${message}`);
      this.name = 'ContractError';
      this.code = code;
    }
  }

  function fail(code, message) {
    throw new ContractError(code, message);
  }

  function isPlainRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }

  function hasExactKeys(value, expected) {
    if (!isPlainRecord(value)) return false;
    const actual = Object.keys(value).sort();
    const wanted = [...expected].sort();
    return actual.length === wanted.length && actual.every((key, i) => key === wanted[i]);
  }

  function boundedString(value, field, max, { nullable = false, empty = true } = {}) {
    if (value === null && nullable) return null;
    if (typeof value !== 'string') fail('INVALID_SHAPE', `${field} must be a string${nullable ? ' or null' : ''}.`);
    if (!empty && value.length === 0) fail('INVALID_SHAPE', `${field} must not be empty.`);
    if (value.length > max) fail('INPUT_LIMIT', `${field} exceeds ${max.toLocaleString()} characters.`);
    return value;
  }

  function safeSet(target, key, value) {
    Object.defineProperty(target, key, {
      value, enumerable: true, configurable: true, writable: true,
    });
  }

  function canonicalMatchUrl(value) {
    if (typeof value !== 'string' || value.length > LIMITS.urlChars) return null;
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.protocol !== 'https:' || url.hostname !== 'www.finalwhistle.org' || url.port ||
        url.username || url.password) return null;
    const match = MATCH_PATH_RE.exec(url.pathname);
    if (!match) return null;
    return `https://www.finalwhistle.org/en/match/${match[1].toLowerCase()}`;
  }

  function isAllowedMatchUrl(value) {
    return canonicalMatchUrl(value) !== null;
  }

  function validateMessageRequest(message) {
    if (!hasExactKeys(message, REQUEST_KEYS)) {
      fail('INVALID_REQUEST', 'Runtime request has missing or unexpected fields.');
    }
    if (message.version !== CONTRACT_VERSION || !REQUEST_TYPES.has(message.type)) {
      fail('INVALID_REQUEST', 'Unsupported request version or type.');
    }
    if (!FLOW_ID_RE.test(message.flowId) || !FLOW_ID_RE.test(message.nonce)) {
      fail('INVALID_REQUEST', 'Flow identifier or nonce is invalid.');
    }
    return Object.freeze({
      version: CONTRACT_VERSION,
      type: message.type,
      flowId: message.flowId,
      nonce: message.nonce,
    });
  }

  function validateMessageSender(sender, runtimeId, expectedViewerTabId, packagedViewerUrl) {
    if (!sender || sender.id !== runtimeId || !Number.isSafeInteger(sender.tab?.id)) {
      fail('INVALID_SENDER', 'Request did not originate from this extension viewer.');
    }
    if (sender.tab.id !== expectedViewerTabId) {
      fail('INVALID_SENDER', 'Request came from a viewer tab not bound to this flow.');
    }
    let senderUrl;
    let viewerUrl;
    try { senderUrl = new URL(sender.url); } catch {
      fail('INVALID_SENDER', 'Viewer sender URL is invalid.');
    }
    try { viewerUrl = new URL(packagedViewerUrl); } catch {
      fail('INVALID_SENDER', 'Packaged viewer URL is invalid.');
    }
    if (viewerUrl.search || viewerUrl.hash || viewerUrl.username || viewerUrl.password ||
        senderUrl.hash || senderUrl.username || senderUrl.password ||
        senderUrl.protocol !== viewerUrl.protocol ||
        senderUrl.hostname !== viewerUrl.hostname ||
        senderUrl.port !== viewerUrl.port || senderUrl.pathname !== viewerUrl.pathname) {
      fail('INVALID_SENDER', 'Request did not originate from the packaged viewer page.');
    }
    return true;
  }

  function validateWorkerResponse(value, expectedUrl = null, now = Date.now()) {
    if (!isPlainRecord(value) || value.version !== CONTRACT_VERSION ||
        typeof value.ok !== 'boolean' || !RESPONSE_TYPES.has(value.type)) {
      fail('INVALID_RESPONSE', 'Service-worker response envelope is invalid.');
    }
    if (value.type === 'FLOW_RESULT') {
      if (!value.ok || !hasExactKeys(value, ['version', 'ok', 'type', 'result'])) {
        fail('INVALID_RESPONSE', 'Flow result envelope is invalid.');
      }
      return Object.freeze({ ...value, result: validateScrapeResult(value.result, expectedUrl, now) });
    }
    if (value.type === 'FLOW_CLEARED') {
      if (!value.ok || !hasExactKeys(value, ['version', 'ok', 'type'])) {
        fail('INVALID_RESPONSE', 'Flow-cleared envelope is invalid.');
      }
      return Object.freeze({ ...value });
    }
    if (value.ok || !hasExactKeys(value, ['version', 'ok', 'type', 'error']) ||
        !hasExactKeys(value.error, ['code', 'message'])) {
      fail('INVALID_RESPONSE', 'Flow-error envelope is invalid.');
    }
    return Object.freeze({
      ...value,
      error: Object.freeze({
        code: boundedString(value.error.code, 'error code', 80, { empty: false }),
        message: boundedString(value.error.message, 'error message', LIMITS.messageChars, { empty: false }),
      }),
    });
  }

  function validateStringArray(value, field) {
    if (!Array.isArray(value) || value.length > LIMITS.messages) {
      fail('INVALID_SHAPE', `${field} must contain at most ${LIMITS.messages} messages.`);
    }
    return value.map((entry, index) =>
      boundedString(entry, `${field}[${index}]`, LIMITS.messageChars));
  }

  function validateStatistics(value) {
    if (value === null) return null;
    if (!isPlainRecord(value)) fail('INVALID_SHAPE', 'statistics must be a record or null.');
    const keys = Object.keys(value);
    if (keys.length > LIMITS.statisticRows) {
      fail('INPUT_LIMIT', `statistics exceeds ${LIMITS.statisticRows} rows.`);
    }
    const clean = Object.create(null);
    for (const key of keys) {
      boundedString(key, 'statistics label', LIMITS.statisticLabelChars, { empty: false });
      const row = value[key];
      if (!hasExactKeys(row, ['home', 'away'])) {
        fail('INVALID_SHAPE', `statistics[${JSON.stringify(key)}] must contain home and away only.`);
      }
      const copy = Object.create(null);
      safeSet(copy, 'home', boundedString(row.home, 'statistics home value', LIMITS.statisticValueChars));
      safeSet(copy, 'away', boundedString(row.away, 'statistics away value', LIMITS.statisticValueChars));
      safeSet(clean, key, copy);
    }
    return clean;
  }

  const INITIAL_TACTIC_FIELDS = Object.freeze([
    'mentality', 'style', 'marking', 'defenceFocus', 'preferredSide',
  ]);

  function validateTacticSide(value, field) {
    if (!isPlainRecord(value)) fail('INVALID_SHAPE', `${field} must be a record.`);
    const keys = Object.keys(value);
    if (keys.some(key => !INITIAL_TACTIC_FIELDS.includes(key))) {
      fail('INVALID_SHAPE', `${field} contains an unexpected tactic field.`);
    }
    const clean = Object.create(null);
    for (const key of keys) {
      safeSet(clean, key, boundedString(
        value[key], `${field}.${key}`, LIMITS.tacticValueChars, { empty: false },
      ));
    }
    return clean;
  }

  function validateInitialTactics(value) {
    if (value === null) return null;
    if (!hasExactKeys(value, ['home', 'away'])) {
      fail('INVALID_SHAPE', 'initialTactics must contain home and away only.');
    }
    return Object.freeze({
      home: validateTacticSide(value.home, 'initialTactics.home'),
      away: validateTacticSide(value.away, 'initialTactics.away'),
    });
  }

  function validateScrapeResult(value, expectedUrl = null, now = Date.now()) {
    if (!hasExactKeys(value, RESULT_KEYS)) {
      fail('INVALID_SHAPE', 'Scrape result has missing or unexpected fields.');
    }
    if (value.version !== CONTRACT_VERSION || typeof value.ok !== 'boolean' ||
        !RESULT_STAGES.has(value.stage)) {
      fail('INVALID_SHAPE', 'Scrape result version, ok flag, or stage is invalid.');
    }

    const errors = validateStringArray(value.errors, 'errors');
    const warnings = validateStringArray(value.warnings, 'warnings');
    if (value.ok !== (errors.length === 0)) {
      fail('INVALID_SHAPE', 'Scrape result ok flag does not agree with errors.');
    }

    const canonicalUrl = canonicalMatchUrl(value.url);
    if (!canonicalUrl) fail('WRONG_PAGE', 'Scrape result URL is not a legitimate match-report URL.');
    if (expectedUrl && canonicalUrl !== canonicalMatchUrl(expectedUrl)) {
      fail('STALE_PAGE', 'Scrape result came from a different match-report URL.');
    }
    if (!Number.isSafeInteger(value.scrapedAt) || value.scrapedAt <= 0 || value.scrapedAt > now + 60_000) {
      fail('INVALID_SHAPE', 'scrapedAt is invalid.');
    }

    return Object.freeze({
      version: CONTRACT_VERSION,
      ok: value.ok,
      stage: value.stage,
      errors,
      warnings,
      narrative: boundedString(value.narrative, 'narrative', LIMITS.narrativeChars, { nullable: true }),
      telemetry: boundedString(value.telemetry, 'telemetry', LIMITS.telemetryChars, { nullable: true }),
      statistics: validateStatistics(value.statistics),
      initialTactics: validateInitialTactics(value.initialTactics),
      homeTeam: boundedString(value.homeTeam, 'homeTeam', LIMITS.teamNameChars, { nullable: true }),
      awayTeam: boundedString(value.awayTeam, 'awayTeam', LIMITS.teamNameChars, { nullable: true }),
      url: canonicalUrl,
      scrapedAt: value.scrapedAt,
    });
  }

  function makeFailureResult(stage, message, url, now = Date.now()) {
    if (!RESULT_STAGES.has(stage) || stage === 'complete') {
      fail('INVALID_SHAPE', 'Failure stage is invalid.');
    }
    const canonicalUrl = canonicalMatchUrl(url);
    if (!canonicalUrl) fail('WRONG_PAGE', 'Failure result requires the bound match URL.');
    return validateScrapeResult({
      version: CONTRACT_VERSION,
      ok: false,
      stage,
      errors: [boundedString(String(message), 'failure message', LIMITS.messageChars)],
      warnings: [],
      narrative: null,
      telemetry: null,
      statistics: null,
      initialTactics: null,
      homeTeam: null,
      awayTeam: null,
      url: canonicalUrl,
      scrapedAt: now,
    }, canonicalUrl, now);
  }

  function validateFlowRecord(value, now = Date.now(), { allowExpired = false } = {}) {
    const keys = [
      'version', 'flowId', 'nonce', 'targetTabId', 'viewerTabId', 'targetUrl',
      'createdAt', 'expiresAt', 'result',
    ];
    if (!hasExactKeys(value, keys) || value.version !== CONTRACT_VERSION ||
        !FLOW_ID_RE.test(value.flowId) || !FLOW_ID_RE.test(value.nonce) ||
        !Number.isSafeInteger(value.targetTabId) || !Number.isSafeInteger(value.viewerTabId)) {
      fail('INVALID_FLOW', 'Stored flow record is malformed.');
    }
    const targetUrl = canonicalMatchUrl(value.targetUrl);
    if (!targetUrl || !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt) ||
        value.expiresAt <= value.createdAt || value.expiresAt - value.createdAt > FLOW_TTL_MS) {
      fail('INVALID_FLOW', 'Stored flow timing or target URL is invalid.');
    }
    if (!allowExpired && value.expiresAt <= now) fail('EXPIRED_FLOW', 'Stored scrape data has expired.');
    const result = value.result === null ? null : validateScrapeResult(value.result, targetUrl, now);
    return Object.freeze({ ...value, targetUrl, result });
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  return Object.freeze({
    CONTRACT_VERSION,
    ContractError,
    FLOW_TTL_MS,
    STALE_AFTER_MS,
    LIMITS,
    canonicalMatchUrl,
    isAllowedMatchUrl,
    validateMessageRequest,
    validateMessageSender,
    validateWorkerResponse,
    validateScrapeResult,
    validateFlowRecord,
    makeFailureResult,
    escapeHtml,
    isPlainRecord,
  });
});
