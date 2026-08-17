'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function stubElement() {
  return {
    style: {}, dataset: {}, children: [], textContent: '', innerHTML: '', value: '',
    disabled: false, hidden: false,
    classList: {
      add() {}, remove() {}, toggle() {}, contains() { return false; },
    },
    addEventListener() {}, replaceChildren() {}, appendChild() {}, append() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    focus() {}, select() {}, remove() {}, click() {}, scrollIntoView() {},
  };
}

function loadViewer(namespace = 'chrome') {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, stubElement());
    return elements.get(id);
  };
  const scheme = namespace === 'browser' ? 'moz-extension' : 'chrome-extension';
  const extensionApi = {
    storage: {
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    runtime: {
      id: 'test-extension',
      getURL: file => `${scheme}://test-extension/${file}`,
      getManifest: () => ({ version: '0.8.1' }),
      sendMessage: async () => ({}),
      onMessage: { addListener() {} },
    },
    tabs: { query: async () => [] },
  };
  const body = stubElement();
  const sandbox = {
    console,
    navigator: {},
    document: {
      body,
      getElementById: element,
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      createElement() { return stubElement(); },
      execCommand() { return true; },
    },
    location: {
      search: '', href: `${scheme}://test-extension/viewer.html`,
      protocol: `${scheme}:`, origin: 'null',
    },
    URL,
    URLSearchParams,
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
  sandbox[namespace] = extensionApi;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  for (const file of ['contracts.js', 'parser.js', 'analytics.js', 'presentation.js', 'viewer.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), context, { filename: file });
  }
  return context;
}

test('compact diagnostics include exact nearby context but exclude unrelated full narrative', () => {
  const context = loadViewer();
  context.__scrape = {
    url: 'https://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000',
    scrapedAt: Date.UTC(2026, 7, 16, 12, 30),
    errors: [], warnings: ['Scrape warning'],
    narrative: [
      'UNRELATED OPENING', 'Minute 9', 'Opportunity for Home Team.',
      'Known action', 'New FinalWhistle wording', 'Goal Attempt',
      'Nearby aftermath', 'Minute 10', 'Opportunity for Away Team.',
      'UNRELATED ENDING',
    ].join('\n'),
  };
  context.__match = {
    meta: { homeTeam: 'Home Team', awayTeam: 'Away Team', finalScore: { home: 2, away: 1 } },
    warnings: ['Parser warning'],
    validation: {
      confidence: 'degraded', narrativeOpportunityCount: 1,
      telemetryOpportunityCount: 1, matchedBlocks: [{}],
      unknownNarrativeLines: [{ minute: 9, line: 'New FinalWhistle wording' }],
      unmatchedNarrativeBlocks: [], unusedTelemetryBlocks: [],
      phaseMismatches: [{
        minute: 9, narrativePhaseCount: 1, streamPhaseCount: 2,
        narrativePhases: [{ index: 0, phaseType: 'PB', outcome: 'FUMBLED' }],
        streamPhases: [{ index: 0, valueKeys: ['pass', 'shot'], events: ['E_FUMBLE'] }],
      }],
      unresolvedTacticalEvents: [],
    },
  };
  const report = vm.runInContext('buildDiagnosticReport(__scrape, __match)', context);
  assert.match(report, /extensionVersion: 0\.8\.1/);
  assert.match(report, /New FinalWhistle wording/);
  assert.match(report, /Known action/);
  assert.match(report, /"unrecognized": true/);
  assert.match(report, /"phaseType": "PB"/);
  assert.doesNotMatch(report, /UNRELATED OPENING/);
  assert.doesNotMatch(report, /UNRELATED ENDING/);
});

test('viewer runtime boundary works with Firefox browser namespace and moz-extension URL', () => {
  const context = loadViewer('browser');
  assert.equal(vm.runInContext('_hasRuntime', context), true);
  assert.equal(vm.runInContext("extensionApi.runtime.getURL('viewer.html')", context),
    'moz-extension://test-extension/viewer.html');
});

test('viewer wording normalizes narrow misses and exposes offside', () => {
  const context = loadViewer();
  assert.equal(context.outcomeLabel('MISSED', 'narrow'), 'missed narrowly');
  assert.equal(context.outcomeLabel('MISSED', 'wide'), 'missed wide');
  assert.equal(context.outcomeLabel('OFFSIDE'), 'offside');
});

test('step and export summaries preserve exact shot angles and rushed-pass context', () => {
  const context = loadViewer();
  const person = name => ({ name, position: name === 'Keeper' ? 'GK' : 'FW' });
  for (const angle of ['weak', 'poor', 'good']) {
    context.__step = {
      stepType: 'SHOT', shooter: person('Shooter'), gk: person('Keeper'),
      shotAngle: angle, values: {}, outcome: 'SAVED',
    };
    const detail = vm.runInContext('renderStepDetail({ minute: 20, steps: [__step] })', context);
    const summary = vm.runInContext('exportStepSummary(__step)', context);
    assert.match(detail, new RegExp(`>${angle} angle<`));
    assert.match(summary.metrics, new RegExp(`${angle} angle`));
    if (angle !== 'weak') assert.doesNotMatch(summary.metrics, /weak angle/);
  }

  context.__step = {
    stepType: 'PB_PASS', from: { name: 'Creator', position: 'LW' },
    to: { name: 'Target', position: 'FW' },
    passerUnderPressure: { name: 'Creator', position: 'LW' },
    values: { pass: { value: 65, label: 'good' } },
  };
  assert.match(vm.runInContext('renderStepDetail({ minute: 20, steps: [__step] })', context), />rushed</);
  assert.match(vm.runInContext('exportStepSummary(__step).metrics', context), /rushed/);
});

test('extra-time breaks clear displayed tiredness while preserving injuries', () => {
  const context = loadViewer();
  context.__events = [
    { minute: 20, type: 'INJURY', player: { name: 'Player A' }, severity: 'LIGHT' },
    { minute: 85, type: 'TIREDNESS', player: { name: 'Player A' }, level: 'VERY_TIRED' },
    { minute: 90, type: 'EXTRA_TIME_BREAK', period: 'start' },
  ];
  const before = vm.runInContext("playerStatusAt(__events, 'Player A', 89)", context);
  const after = vm.runInContext("playerStatusAt(__events, 'Player A', 95)", context);
  assert.equal(before.tiredness, 'VERY_TIRED');
  assert.equal(after.injury, 'LIGHT');
  assert.equal(after.tiredness, null);
  assert.match(context.renderTacticalRow({ type: 'EXTRA_TIME_BREAK', period: 'start' }), /EXTRA TIME/);
  assert.match(context.renderTacticalRow({ type: 'EXTRA_TIME_BREAK', period: 'halfway' }), /END OF FIRST EXTRA TIME/);
});

test('tactical phase cards keep explicit Style of Play separate from ambiguous middle order', () => {
  const context = loadViewer();
  context.__match = {
    tacticalPhases: {
      home: [{
        id: 'home-phase-0', startMinute: 0, endMinute: null, triggeredBy: [],
        state: { teamState: {
          mentality: 'NORMAL', style: 'THROUGH_BALLS', middleOrder: 'SHORT_PASSES',
          marking: 'ZONE', defenceFocus: 'CENTER', preferredSide: 'LEFT_RIGHT',
        } },
      }],
    },
  };
  const html = vm.runInContext("renderTacticalPhasesSection(__match, 'home', '#4da3ff')", context);
  assert.match(html, /<b>Style of Play:<\/b> THROUGH_BALLS/);
  assert.match(html, /<b>Middle order:<\/b> SHORT_PASSES/);
  assert.match(html, /<b>Preferred Side:<\/b> LEFT_RIGHT/);
  assert.match(context.renderTacticalRow({
    type: 'PREFERRED_SIDE_CHANGE', preferredSide: 'LEFT_RIGHT', teamSide: 'home', minute: 78,
  }), /Preferred side/);
});

test('recovered pass chains use the successful route and retain earlier failure context', () => {
  const context = loadViewer();
  context.__path = {
    kind: 'primary', side: 'home', steps: [
      { stepType: 'START_PASS', from: { name: 'First', position: 'RB' }, to: { name: 'Blocked', position: 'CM' }, values: { pass: { value: 30 } } },
      { stepType: 'MID_DUEL', attacker: { name: 'Blocked', position: 'CM' }, defender: { name: 'Marker', position: 'DM' }, outcome: 'BLOCKED' },
      { stepType: 'START_PASS', from: { name: 'Recovery', position: 'DM' }, to: { name: 'Runner', position: 'LW' }, values: { pass: { value: 70 } } },
      { stepType: 'MID_DUEL', attacker: { name: 'Runner', position: 'LW' }, defender: { name: 'Cover', position: 'RB' }, outcome: 'POSSESSION' },
      { stepType: 'SHOT', shooter: { name: 'Runner', position: 'LW' }, gk: { name: 'Keeper', position: 'GK' }, values: { shot: { value: 65 } }, outcome: 'SAVED' },
    ],
  };
  const summary = vm.runInContext('summarizePath(__path)', context);
  assert.equal(summary.sName, 'Recovery');
  assert.equal(summary.mName, 'Runner');
  assert.equal(summary.earlierFailedPasses.length, 1);

  context.__opp = { teamSide: 'home', steps: context.__path.steps };
  vm.runInContext("_match = { meta: { homeTeam: 'Home Team', awayTeam: 'Away Team' } }", context);
  const html = vm.runInContext('buildPassSummary(__opp)', context);
  assert.match(html, />Start</);
  assert.match(html, />Recovery</);
  assert.match(html, /First/);
  assert.match(html, /Runner/);
});
