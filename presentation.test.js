'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_DISPLAY_CHARS,
  PHASE_WINDOWS,
  PresentationInputError,
  oppositeSide,
  getPossessionPaths,
  escapeXmlText,
  truncateDisplay,
  matchUuid,
  buildExportFilename,
  clampMinute,
  phaseWindowIndex,
  computePhaseWindows,
  buildTimelineMarkers,
  timelineScaleMax,
  groupTirednessByPlayer,
} = require('./presentation.js');

const MATCH_URL = 'https://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000';

test('oppositeSide accepts only trusted home and away values', () => {
  assert.equal(oppositeSide('home'), 'away');
  assert.equal(oppositeSide('away'), 'home');
  for (const value of ['Home', 'visitor', '__proto__', '', null, undefined, 1]) {
    assert.equal(oppositeSide(value), null);
  }
});

test('possession paths retain both primary and counter steps from one opportunity', () => {
  const first = { id: 'first', isCA: false };
  const second = { id: 'second' };
  const counterOne = { id: 'counter-one', isCA: true };
  const counterTwo = { id: 'counter-two', isCA: true };
  const opportunity = {
    teamSide: 'home',
    steps: [first, counterOne, null, 'hostile', second, counterTwo],
  };

  const paths = getPossessionPaths(opportunity);
  assert.deepEqual(paths.map(path => ({ kind: path.kind, side: path.side })), [
    { kind: 'primary', side: 'home' },
    { kind: 'counterattack', side: 'away' },
  ]);
  assert.deepEqual(paths[0].steps, [first, second]);
  assert.deepEqual(paths[1].steps, [counterOne, counterTwo]);
  assert.equal(paths[0].steps[0], first);
  assert.equal(Object.isFrozen(paths), true);
  assert.equal(Object.isFrozen(paths[0]), true);
  assert.equal(Object.isFrozen(paths[0].steps), true);
  assert.deepEqual(opportunity.steps, [first, counterOne, null, 'hostile', second, counterTwo]);
});

test('possession path partition never pairs steps across opportunities', () => {
  const primaryA = { opportunity: 'A', isCA: false };
  const counterA = { opportunity: 'A', isCA: true };
  const primaryB = { opportunity: 'B', isCA: false };
  const pathsA = getPossessionPaths({ teamSide: 'away', steps: [primaryA, counterA] });
  const pathsB = getPossessionPaths({ teamSide: 'home', steps: [primaryB] });

  assert.deepEqual(pathsA[0].steps, [primaryA]);
  assert.deepEqual(pathsA[1].steps, [counterA]);
  assert.deepEqual(pathsA.map(path => path.side), ['away', 'home']);
  assert.deepEqual(pathsB[0].steps, [primaryB]);
  assert.equal(pathsB.some(path => path.steps.includes(counterA)), false);
});

test('possession paths fail closed for null, malformed, empty, and untrusted inputs', () => {
  for (const value of [
    null,
    undefined,
    [],
    {},
    { teamSide: 'home', steps: null },
    { teamSide: 'neutral', steps: [{ isCA: false }] },
    { teamSide: '__proto__', steps: [{ isCA: true }] },
    { teamSide: 'away', steps: [null, 1, 'x'] },
  ]) assert.deepEqual(getPossessionPaths(value), []);

  assert.deepEqual(getPossessionPaths({
    teamSide: 'away',
    steps: [{ id: 1, isCA: true }],
  }).map(path => ({ kind: path.kind, side: path.side })), [
    { kind: 'counterattack', side: 'home' },
  ]);
});

test('XML escaping removes invalid controls and neutralizes hostile markup', () => {
  assert.equal(
    escapeXmlText(`<image href="https://evil.invalid/x" onload='alert(1)'>&`),
    '&lt;image href=&quot;https://evil.invalid/x&quot; onload=&apos;alert(1)&apos;&gt;&amp;',
  );
  assert.equal(escapeXmlText(`a\u0000b\u0008c\u000bd\u000ce\u001ff`), 'abcdef');
  assert.equal(escapeXmlText('tab\tline\nreturn\r'), 'tab\tline\nreturn\r');
  assert.equal(escapeXmlText(`safe \ud83d\ude80 bad \ud800 end \ufffe`), 'safe \ud83d\ude80 bad  end ');
  assert.equal(escapeXmlText(null), '');
  assert.equal(escapeXmlText(Object.create(null)), '');
});

test('display truncation is Unicode-safe and always bounded', () => {
  assert.equal(truncateDisplay(null, 10), '');
  assert.equal(truncateDisplay('short', 5), 'short');
  assert.equal(truncateDisplay('abcdef', 5), 'abcd\u2026');
  assert.equal(truncateDisplay('\ud83d\ude80\ud83d\ude80\ud83d\ude80', 2), '\ud83d\ude80\u2026');
  assert.equal(truncateDisplay('anything', 1), '\u2026');
  assert.equal(truncateDisplay('anything', 0), '');
  assert.equal(truncateDisplay('anything', -1), '');
  assert.equal(truncateDisplay('anything', 1.5), '');

  const oversized = truncateDisplay('x'.repeat(MAX_DISPLAY_CHARS + 100), Number.MAX_SAFE_INTEGER);
  assert.equal([...oversized].length, MAX_DISPLAY_CHARS);
  assert.equal(oversized.endsWith('\u2026'), true);
});

test('match UUID extraction accepts only the exact production report route', () => {
  assert.equal(matchUuid(MATCH_URL), '123e4567-e89b-12d3-a456-426614174000');
  assert.equal(
    matchUuid('https://www.finalwhistle.org/en/match/123E4567-E89B-12D3-A456-426614174000/?tab=report#end'),
    '123e4567-e89b-12d3-a456-426614174000',
  );

  for (const value of [
    null,
    '',
    'http://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://www.finalwhistle.org.evil/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://user@www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://www.finalwhistle.org:444/en/match/123e4567-e89b-12d3-a456-426614174000',
    'https://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000/extra',
    'https://www.finalwhistle.org/en/player/123e4567-e89b-12d3-a456-426614174000',
    'https://www.finalwhistle.org/en/match/123e4567-e89b-02d3-a456-426614174000',
    'https://www.finalwhistle.org/en/match/123e4567-e89b-12d3-7456-426614174000',
  ]) assert.equal(matchUuid(value), null, String(value));
});

test('JPG filenames are deterministic, lower-case, and one-based for possessions', () => {
  const upperUrl = 'https://www.finalwhistle.org/en/match/123E4567-E89B-12D3-A456-426614174000';
  assert.equal(
    buildExportFilename(upperUrl, 'overview'),
    'finalwhistle-match-123e4567-e89b-12d3-a456-426614174000-overview.jpg',
  );
  assert.equal(
    buildExportFilename(MATCH_URL, 'possession', 0),
    'finalwhistle-match-123e4567-e89b-12d3-a456-426614174000-possession-001.jpg',
  );
  assert.equal(
    buildExportFilename(MATCH_URL, 'possession', 8),
    'finalwhistle-match-123e4567-e89b-12d3-a456-426614174000-possession-009.jpg',
  );
  assert.equal(
    buildExportFilename(MATCH_URL, 'full-view'),
    'finalwhistle-match-123e4567-e89b-12d3-a456-426614174000-full-view.jpg',
  );
  assert.equal(
    buildExportFilename(MATCH_URL, 'full-view', 11),
    'finalwhistle-match-123e4567-e89b-12d3-a456-426614174000-full-view-possession-012.jpg',
  );
});

test('JPG filename construction rejects hostile URLs, scopes, and indexes', () => {
  const invalidCalls = [
    () => buildExportFilename('https://evil.invalid/en/match/123e4567-e89b-12d3-a456-426614174000', 'overview'),
    () => buildExportFilename(MATCH_URL, '../overview'),
    () => buildExportFilename(MATCH_URL, 'OVERVIEW'),
    () => buildExportFilename(MATCH_URL, 'overview', 0),
    () => buildExportFilename(MATCH_URL, 'possession'),
    () => buildExportFilename(MATCH_URL, 'possession', -1),
    () => buildExportFilename(MATCH_URL, 'possession', 1.5),
    () => buildExportFilename(MATCH_URL, 'possession', 1000),
    () => buildExportFilename(MATCH_URL, 'possession', '__proto__'),
    () => buildExportFilename(MATCH_URL, 'full-view', -1),
    () => buildExportFilename(MATCH_URL, 'full-view', 1.5),
    () => buildExportFilename(MATCH_URL, 'full-view', 1000),
    () => buildExportFilename(MATCH_URL, 'full-view', '__proto__'),
  ];
  for (const call of invalidCalls) {
    assert.throws(call, error => error instanceof PresentationInputError && /^[A-Z_]+$/.test(error.code));
  }
});

// ── Phase windows, timeline markers, squad grouping (upstream 0.2.6 port) ─────

test('phase window boundaries are exclusive of hi through extra time and strays clamp inward', () => {
  assert.equal(PHASE_WINDOWS.length, 6);
  assert.equal(phaseWindowIndex(0), 0);
  assert.equal(phaseWindowIndex(29), 0);
  assert.equal(phaseWindowIndex(30), 1, "minute 30 belongs to the 30-45 window");
  assert.equal(phaseWindowIndex(44), 1);
  assert.equal(phaseWindowIndex(45), 2, "minute 45 belongs to the 45-70 window");
  assert.equal(phaseWindowIndex(69), 2);
  assert.equal(phaseWindowIndex(70), 3);
  assert.equal(phaseWindowIndex(89), 3);
  assert.equal(phaseWindowIndex(90), 4, 'minute 90 begins the first extra-time window');
  assert.equal(phaseWindowIndex(104), 4);
  assert.equal(phaseWindowIndex(105), 5, 'minute 105 begins the second extra-time window');
  assert.equal(phaseWindowIndex(120), 5, 'minute 120 belongs to the last window');
  assert.equal(phaseWindowIndex(300), 5, 'out-of-range clamps into the last window');
  assert.equal(phaseWindowIndex(-4), 0);
  assert.equal(phaseWindowIndex(null), 0);
  assert.equal(clampMinute(Number.NaN), 0);
});

test('phase windows count opportunities by starter and shots/goals by actual attacker', () => {
  const opportunities = [
    {
      minute: 10, teamSide: 'home',
      steps: [{ stepType: 'SHOT', attackingSide: 'home', outcome: 'SAVED' }],
    },
    {
      // A counter finished by the away side inside a home-started opportunity.
      minute: 80, teamSide: 'home',
      steps: [{ stepType: 'SHOT', attackingSide: 'away', outcome: 'GOAL' }],
    },
    { minute: 82, teamSide: 'away', steps: [] },
  ];
  const stats = computePhaseWindows(opportunities);
  assert.equal(stats[0].home.opps, 1);
  assert.equal(stats[0].home.shots, 1);
  assert.equal(stats[0].home.goals, 0);
  assert.equal(stats[3].home.opps, 1, 'the countered opportunity still counts for its starter');
  assert.equal(stats[3].away.shots, 1, 'the counter shot credits the countering side');
  assert.equal(stats[3].away.goals, 1);
  assert.equal(stats[3].away.opps, 1);
  assert.deepEqual(computePhaseWindows(null).map(w => w.home.opps), [0, 0, 0, 0, 0, 0]);
});

test('timeline markers keep original indexes, clamp minutes, and expand only for extra time', () => {
  const opportunities = [
    { minute: 5, teamSide: 'home', hasGoal: false, hasShot: true, steps: [] },
    { minute: 50, teamSide: 'away', hasGoal: true, hasShot: true, steps: [{ stepType: 'SP_PASS' }] },
    { minute: 300, teamSide: 'home', hasGoal: false, hasShot: false, steps: [{ isPenalty: true }] },
  ];
  const all = buildTimelineMarkers(opportunities, 'both');
  assert.equal(all.length, 3);
  assert.equal(all[1].setPiece, true, 'SP steps mark a set-piece opportunity');
  assert.equal(all[2].setPiece, true, 'a penalty marks a set-piece opportunity');
  assert.equal(all[2].minute, 120, 'stray minutes clamp to the extra-time ceiling');
  assert.equal(all[2].fraction, 1);
  assert.equal(timelineScaleMax(opportunities), 120);
  const awayOnly = buildTimelineMarkers(opportunities, 'away');
  assert.equal(awayOnly.length, 1);
  assert.equal(awayOnly[0].idx, 1, 'filtering never renumbers the original index');
  assert.deepEqual(buildTimelineMarkers(undefined, 'both'), []);

  const regulation = [
    { minute: 45, teamSide: 'home', steps: [] },
    { minute: 90, teamSide: 'away', steps: [] },
  ];
  assert.equal(timelineScaleMax(regulation), 90);
  assert.deepEqual(buildTimelineMarkers(regulation).map(marker => marker.fraction), [0.5, 1]);
});

test('tiredness grouping collects per player in minute order and survives hostile names', () => {
  const groups = groupTirednessByPlayer([
    { player: { name: 'Late', position: 'CM' }, minute: 70, level: 'VERY_TIRED' },
    { player: { name: '__proto__', position: 'FW' }, minute: 40, level: 'TIRED' },
    { player: { name: '__proto__', position: 'FW' }, minute: 75, level: 'VERY_TIRED' },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].player.name, '__proto__', 'sorted by first report minute');
  assert.deepEqual(groups[0].entries.map(e => e.level), ['TIRED', 'VERY_TIRED']);
  assert.equal(groups[1].player.name, 'Late');
  assert.equal(Object.prototype.entries, undefined, 'prototype keys never leak');
  assert.deepEqual(groupTirednessByPlayer(null), []);
});
