'use strict';
// Regression tests for parser.js's narrative+telemetry merge logic. No test framework
// dependency — Node's built-in test runner covers this project's needs without adding
// a devDependency to a zero-build-step browser extension.
//
// Run with:  node --test parser.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseMatch,
  parseStreamTokens,
  groupStreamBlocks,
  PARSER_LIMITS,
  ParserInputError,
} = require('./parser.js');

function stepTypes(opp) { return opp.steps.map(s => s.stepType); }
function outcomeOf(opp, stepType) { return opp.steps.find(s => s.stepType === stepType)?.outcome; }

test('basic chain: MID win -> PB win -> shot -> goal', () => {
  const narrative = [
    'Minute 10',
    'Opportunity for Home Team.',
    'Midfield',
    'Player A [RB] attempted low good pass to Player B [CM]',
    'Player C [CM] got weak assistance, and was close.',
    'Player B [CM] made superb reception and took control of the ball.',
    'Penalty Box',
    'Player B [CM] attempted low decent pass to Player D [FW]',
    'Player E [CB] got good assistance, and was in decent position.',
    'Player D [FW] made good reception, Player E [CB] made weak tackle.',
    'Player D [FW] took control of the ball.',
    'Goal Attempt',
    'Player D [FW] made superb shot.',
    'Player F [GK] was fooled.',
    'GOAL!',
  ].join('\n');
  const telemetry = [
    "10' - H - O_MID_START",
    "10' - H - V_PASS - (65)",
    "10' - A - V_ASSISTANCE - (30)",
    "10' - H - V_RECEPTION - (75)",
    "10' - H - V_PASS - (55)",
    "10' - A - V_ASSISTANCE - (60)",
    "10' - H - V_RECEPTION - (65)",
    "10' - A - V_TACKLING - (35)",
    "10' - H - V_SHOT - (80)",
    "10' - A - V_REFLEX - (20)",
    "10' - H - E_GOAL",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0);
  assert.equal(match.opportunities.length, 1);
  const opp = match.opportunities[0];
  assert.deepEqual(stepTypes(opp), ['START_PASS', 'MID_DUEL', 'PB_PASS', 'PB_DUEL', 'SHOT']);
  assert.equal(opp.hasGoal, true);
  assert.equal(outcomeOf(opp, 'SHOT'), 'GOAL');
});

test('cleared at midfield: no PB phase, no shot', () => {
  const narrative = [
    'Minute 5',
    'Opportunity for Home Team.',
    'Midfield',
    'Player A [LB] attempted low weak pass to Player B [LM]',
    'Player C [RM] got decent assistance, and was in decent position.',
    'Player B [LM] made weak reception, Player C [RM] made superb tackle.',
    'Player C [RM] cleared the ball to safety.',
  ].join('\n');
  const telemetry = [
    "5' - H - O_DEF_START",
    "5' - H - V_PASS - (30)",
    "5' - A - V_ASSISTANCE - (45)",
    "5' - H - V_RECEPTION - (25)",
    "5' - A - V_TACKLING - (75)",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0);
  const opp = match.opportunities[0];
  assert.deepEqual(stepTypes(opp), ['START_PASS', 'MID_DUEL']);
  assert.equal(outcomeOf(opp, 'MID_DUEL'), 'CLEARED');
  assert.equal(opp.hasShot, false);
  assert.equal(opp.hasGoal, false);
});

test('counter-attack: scoring side flips from the opportunity\'s starting side', () => {
  const narrative = [
    'Minute 70',
    'Opportunity for Home Team.',
    'Midfield',
    'Player A [RWB] attempted low good pass to Player B [RW]',
    'Player C [LB] got poor assistance, and was close.',
    'Player B [RW] made excellent reception and took control of the ball.',
    'Counter attack',
    'Midfield',
    'Player X [FW] attempted low good pass to Player Y [LW]',
    'Player D [CM] got weak assistance, and was close.',
    'Player Y [LW] made excellent reception and took control of the ball.',
    'Penalty Box',
    'Player Y [LW] attempted low decent pass to Player X [FW]',
    'Player E [CB] got good assistance, and was in decent position.',
    'Player X [FW] made good reception, Player E [CB] made weak tackle.',
    'Player X [FW] took control of the ball.',
    'Goal Attempt',
    'Player X [FW] made superb shot.',
    'Player Z [GK] was fooled.',
    'GOAL!',
  ].join('\n');
  const telemetry = [
    "70' - H - O_MID_START",
    "70' - H - V_PASS - (60)",
    "70' - A - V_ASSISTANCE - (30)",
    "70' - H - V_RECEPTION - (70)",
    "70' - A - E_COUNTER_ATTACK",
    "70' - A - V_PASS - (55)",
    "70' - H - V_ASSISTANCE - (35)",
    "70' - A - V_RECEPTION - (65)",
    "70' - A - V_PASS - (50)",
    "70' - H - V_ASSISTANCE - (40)",
    "70' - A - V_RECEPTION - (60)",
    "70' - H - V_TACKLING - (35)",
    "70' - A - V_SHOT - (75)",
    "70' - H - V_REFLEX - (25)",
    "70' - A - E_GOAL",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0);
  const opp = match.opportunities[0];
  assert.equal(opp.teamSide, 'home');
  assert.equal(opp.isCounterAttack, true);
  const goalStep = opp.steps.find(s => s.outcome === 'GOAL');
  assert.equal(goalStep.isCA, true);
  // The scorer belongs to the team that countered, not the team the opportunity
  // is nominally "for" — this is the exact bug fixed for the scorers header.
  assert.equal(goalStep.shooter.side, 'away');
});

test('long ball: PB_PASS with no preceding midfield phase, from a back position', () => {
  const narrative = [
    'Minute 20',
    'Opportunity for Home Team.',
    'Penalty Box',
    'Player A [LB] attempted high risky pass to Player D [FW]',
    'Player E [CB] got decent assistance, and was in decent position.',
    'Player D [FW] made good reception, Player E [CB] made weak tackle.',
    'Player D [FW] took control of the ball.',
    'Goal Attempt',
    'Player D [FW] made superb shot.',
    'Player G [GK] managed to get hold of the ball.',
  ].join('\n');
  const telemetry = [
    "20' - H - O_DEF_START",
    "20' - H - V_PASS - (65)",
    "20' - A - V_ASSISTANCE - (45)",
    "20' - H - V_RECEPTION - (55)",
    "20' - A - V_TACKLING - (30)",
    "20' - H - V_SHOT - (70)",
    "20' - A - V_REFLEX - (80)",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0);
  const opp = match.opportunities[0];
  assert.deepEqual(stepTypes(opp), ['PB_PASS', 'PB_DUEL', 'SHOT']);
  assert.equal(opp.isLongBall, true);
});

test('direct free-kick shot: no pass line, FK_SHOT only', () => {
  const narrative = [
    'Minute 30',
    'Opportunity for Home Team.',
    'Free Kick',
    'Player A [CM] has decided to restart the attack',
    'Player A [CM] made superb shot.',
    'Player G [GK] was fooled.',
    'GOAL!',
  ].join('\n');
  const telemetry = [
    "30' - H - O_FK_START",
    "30' - H - V_SHOT - (70)",
    "30' - A - V_REFLEX - (15)",
    "30' - H - E_GOAL",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0);
  const opp = match.opportunities[0];
  assert.deepEqual(stepTypes(opp), ['FK_SHOT']);
  assert.equal(outcomeOf(opp, 'FK_SHOT'), 'GOAL');
});

test('free-kick delivery: pass + duel + shot, mirroring PB shape', () => {
  const narrative = [
    'Minute 40',
    'Opportunity for Home Team.',
    'Free Kick',
    'Player A [CM] has decided to restart the attack',
    'Player A [CM] attempted high good pass to Player D [FW]',
    'Player E [CB] got decent assistance, and was in decent position.',
    'Player D [FW] made good reception, Player E [CB] made weak tackle.',
    'Player D [FW] took control of the ball.',
    'Goal Attempt',
    'Player D [FW] made superb shot.',
    'Player G [GK] managed to get hold of the ball.',
  ].join('\n');
  const telemetry = [
    "40' - H - O_FK_START",
    "40' - H - V_PASS - (60)",
    "40' - A - V_ASSISTANCE - (40)",
    "40' - H - V_RECEPTION - (55)",
    "40' - A - V_TACKLING - (35)",
    "40' - H - V_SHOT - (65)",
    "40' - A - V_REFLEX - (70)",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0);
  const opp = match.opportunities[0];
  assert.deepEqual(stepTypes(opp), ['FK_PASS', 'FK_DUEL', 'SHOT']);
  assert.equal(outcomeOf(opp, 'SHOT'), 'SAVED');
  assert.equal(outcomeOf(opp, 'FK_DUEL'), 'WON'); // normalized from the shot-terminal outcome
});

test('corner: pass + duel + shot, missed wide', () => {
  const narrative = [
    'Minute 50',
    'Opportunity for Home Team.',
    'Corner',
    'Player A [RW] has decided to restart the attack',
    'Player A [RW] made high good pass to Player D [FW]',
    'Player E [CB] got decent assistance, and was in decent position.',
    'Player D [FW] made good reception, Player E [CB] made weak tackle.',
    'Player D [FW] took control of the ball.',
    'Goal Attempt',
    'Player D [FW] made superb shot.',
    'Missed the goal wide.',
  ].join('\n');
  const telemetry = [
    "50' - H - O_SP_START",
    "50' - H - V_PASS - (60)",
    "50' - A - V_ASSISTANCE - (40)",
    "50' - H - V_RECEPTION - (55)",
    "50' - A - V_TACKLING - (35)",
    "50' - H - V_SHOT - (45)",
    "50' - A - V_REFLEX - (30)",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0);
  const opp = match.opportunities[0];
  assert.deepEqual(stepTypes(opp), ['SP_PASS', 'SP_DUEL', 'SHOT']);
  assert.equal(outcomeOf(opp, 'SHOT'), 'MISSED');
});

test('blocked pass then recovery: flush-and-restart produces two clean phases, no phantom', () => {
  const narrative = [
    'Minute 60',
    'Opportunity for Home Team.',
    'Midfield',
    'Player A [RB] attempted low weak pass to Player B [CM]',
    'The pass was blocked by the opponent player.',
    'The ball is now free!',
    'Player C [DM] was close and took control.',
    'Player C [DM] attempted low good pass to Player D [FW]',
    'Player E [CB] got decent assistance, and was in decent position.',
    'Player D [FW] made good reception, Player E [CB] made weak tackle.',
    'Player D [FW] cleared the ball to safety.',
  ].join('\n');
  const telemetry = [
    "60' - H - O_MID_START",
    "60' - H - V_PASS - (25)",
    "60' - H - V_PASS - (55)",
    "60' - A - V_ASSISTANCE - (35)",
    "60' - H - V_RECEPTION - (60)",
    "60' - A - V_TACKLING - (40)",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0, match.warnings.join('; '));
  const opp = match.opportunities[0];
  assert.deepEqual(stepTypes(opp), ['START_PASS', 'MID_DUEL', 'START_PASS', 'MID_DUEL']);
  assert.equal(opp.steps[1].outcome, 'BLOCKED');
  assert.equal(opp.steps[3].outcome, 'CLEARED');
});

test('penalty: E_PENALTY_KICK tags the shot step, not the whole phase type', () => {
  const narrative = [
    'Minute 70',
    'Opportunity for Home Team.',
    'Penalty Box',
    'Player A [CM] attempted low good pass to Player D [FW]',
    'Player E [CB] got decent assistance, and was in decent position.',
    'Player D [FW] made good reception, Player E [CB] made weak tackle.',
    'Player E [CB] committed a foul.',
    'Goal Attempt',
    'Player D [FW] made superb shot.',
    'Player G [GK] was fooled.',
    'GOAL!',
  ].join('\n');
  const telemetry = [
    "70' - H - O_PB_START",
    "70' - H - V_PASS - (55)",
    "70' - A - V_ASSISTANCE - (40)",
    "70' - H - V_RECEPTION - (60)",
    "70' - A - V_TACKLING - (30)",
    "70' - A - E_PENALTY_KICK",
    "70' - H - V_SHOT - (75)",
    "70' - A - V_REFLEX - (20)",
    "70' - H - E_GOAL",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0);
  const opp = match.opportunities[0];
  const shot = opp.steps.find(s => s.stepType === 'SHOT');
  assert.equal(shot.isPenalty, true);
  assert.equal(shot.outcome, 'GOAL');
});

test('phase-count mismatch between narrative and stream is surfaced as a warning', () => {
  const narrative = [
    'Minute 80',
    'Opportunity for Home Team.',
    'Midfield',
    'Player A [RB] attempted low weak pass to Player B [CM]',
    'Player C [DM] got decent assistance, and was in decent position.',
    'Player B [CM] made weak reception, Player C [DM] made superb tackle.',
    'Player C [DM] cleared the ball to safety.',
  ].join('\n');
  // Deliberately carries a second stream phase's worth of tokens with no matching
  // narrative phase, to trigger the mismatch this warning exists to catch.
  const telemetry = [
    "80' - H - O_MID_START",
    "80' - H - V_PASS - (30)",
    "80' - A - V_ASSISTANCE - (40)",
    "80' - H - V_RECEPTION - (25)",
    "80' - A - V_TACKLING - (70)",
    "80' - H - V_PASS - (50)",
    "80' - A - V_ASSISTANCE - (20)",
  ].join('\n');

  const match = parseMatch(telemetry, narrative);
  assert.ok(match.warnings.some(w => w.includes('PHASE_COUNT_MISMATCH')), match.warnings.join('; '));
});

test('empty data returns a bounded empty match instead of throwing', () => {
  const match = parseMatch('', '');
  assert.equal(match.opportunities.length, 0);
  assert.equal(match.tacticalEvents.length, 0);
  assert.deepEqual(match.meta.finalScore, { home: 0, away: 0 });
  assert.equal(Object.getPrototypeOf(match.playerRegistry), null);
});

test('non-string parser inputs fail clearly', () => {
  assert.throws(
    () => parseMatch(null, ''),
    error => error instanceof ParserInputError && error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => parseMatch('', { narrative: true }),
    error => error instanceof ParserInputError && error.code === 'INVALID_INPUT',
  );
});

test('malformed telemetry is rejected instead of being silently accepted', () => {
  assert.throws(
    () => parseStreamTokens("10' - X - V_PASS - (50)\nnot telemetry"),
    error => error instanceof ParserInputError && error.code === 'MALFORMED_TELEMETRY',
  );
});

test('oversized narrative and telemetry are rejected before splitting', () => {
  assert.throws(
    () => parseMatch('', 'x'.repeat(PARSER_LIMITS.narrativeChars + 1)),
    error => error instanceof ParserInputError && error.code === 'INPUT_LIMIT',
  );
  assert.throws(
    () => parseMatch('x'.repeat(PARSER_LIMITS.telemetryChars + 1), ''),
    error => error instanceof ParserInputError && error.code === 'INPUT_LIMIT',
  );
});

test('excessive counter-attack nesting is rejected before recursive grouping', () => {
  const tokens = parseStreamTokens([
    "1' - H - O_MID_START",
    ...Array.from({ length: PARSER_LIMITS.counterAttacks + 1 }, () => "1' - A - E_COUNTER_ATTACK"),
  ].join('\n'));
  assert.throws(
    () => groupStreamBlocks(tokens),
    error => error instanceof ParserInputError && error.code === 'INPUT_LIMIT',
  );
});

test('prototype-key player names remain ordinary registry entries', () => {
  const narrative = [
    'Minute 12',
    'Opportunity for Home Team.',
    'Midfield',
    '__proto__ [RB] attempted low constructor pass to constructor [CM]',
    'toString [DM] got weak assistance, and was close.',
    'constructor [CM] made good reception and took control of the ball.',
    'hasOwnProperty [DM] committed a foul.',
    'Goal Attempt',
    'constructor [CM] made superb shot.',
    'Keeper [GK] managed to get hold of the ball.',
  ].join('\n');
  const telemetry = [
    "12' - H - O_MID_START",
    "12' - H - V_PASS - (50)",
    "12' - A - V_ASSISTANCE - (30)",
    "12' - H - V_RECEPTION - (50)",
    "12' - H - V_SHOT - (70)",
    "12' - A - V_REFLEX - (80)",
  ].join('\n');

  const registry = parseMatch(telemetry, narrative).playerRegistry;
  assert.equal(Object.getPrototypeOf(registry), null);
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(Object.hasOwn(registry, name), true, `${name} should be an own registry key`);
  }
  assert.equal(Object.prototype.team, undefined);
});

// ── Semantics adopted from upstream 0.2.6 (J-directed, 2026-08-13) ────────────

test('trailing value-less terminal event merges onto the preceding stream phase', () => {
  // Real ordering seen upstream: V_SHOT, V_REFLEX, E_GOAL, E_FUMBLE — the trailing
  // E_FUMBLE must not become a phantom stream phase that desyncs value attribution.
  const narrative = [
    'Minute 20',
    'Opportunity for Home Team.',
    'Midfield',
    'Passer [RB] attempted low good pass to Receiver [CM]',
    'Marker [DM] got weak assistance, and was close.',
    'Receiver [CM] made good reception and took control of the ball.',
    'Long Shot Goal Attempt',
    'Receiver [CM] made superb shot.',
    'Keeper [GK] was well positioned, and made poor effort to prevent goal.',
    'GOAL!',
  ].join('\n');
  const telemetry = [
    "20' - H - O_MID_START",
    "20' - H - V_PASS - (60)",
    "20' - A - V_ASSISTANCE - (30)",
    "20' - H - V_RECEPTION - (55)",
    "20' - H - V_SHOT - (85)",
    "20' - A - V_REFLEX - (20)",
    "20' - H - E_GOAL",
    "20' - H - E_FUMBLE",
  ].join('\n');
  const match = parseMatch(telemetry, narrative);
  assert.equal(match.warnings.length, 0, 'no PHASE_COUNT_MISMATCH from a phantom trailing phase');
  assert.equal(match.opportunities[0].streamPhaseCount, match.opportunities[0].narrativePhaseCount);
  assert.equal(outcomeOf(match.opportunities[0], 'SHOT'), 'GOAL');
});

test('a keeper fumble is FUMBLED, stays terminal, and still reads as a shot', () => {
  const narrative = [
    'Minute 33',
    'Opportunity for Home Team.',
    'Midfield',
    'Passer [RB] attempted low good pass to Receiver [CM]',
    'Marker [DM] got weak assistance, and was close.',
    'Receiver [CM] made good reception and took control of the ball.',
    'Penalty Box',
    'Receiver [CM] attempted low decent pass to Striker [FW]',
    'Stopper [CB] got good assistance, and was in decent position.',
    'Striker [FW] made good reception, Stopper [CB] made weak tackle.',
    'Striker [FW] took control of the ball.',
    'Goal Attempt',
    'Striker [FW] made superb shot.',
    'Keeper [GK] was well positioned, and made decent effort to prevent goal.',
    'Keeper [GK] could not handle the ball.',
    'Sweeper [CB] cleared the ball to safety.',
  ].join('\n');
  const telemetry = [
    "33' - H - O_MID_START",
    "33' - H - V_PASS - (60)",
    "33' - A - V_ASSISTANCE - (30)",
    "33' - H - V_RECEPTION - (55)",
    "33' - H - V_PASS - (50)",
    "33' - A - V_ASSISTANCE - (45)",
    "33' - H - V_RECEPTION - (60)",
    "33' - A - V_TACKLING - (25)",
    "33' - H - V_SHOT - (75)",
    "33' - A - V_REFLEX - (55)",
  ].join('\n');
  const match = parseMatch(telemetry, narrative);
  const opp = match.opportunities[0];
  // The aftermath clearance must not downgrade the shot outcome to CLEARED.
  assert.equal(outcomeOf(opp, 'SHOT'), 'FUMBLED');
  assert.equal(opp.hasShot, true);
  assert.equal(opp.hasGoal, false);
  // The box duel still reads as won — the attacker did get the shot away.
  assert.equal(outcomeOf(opp, 'PB_DUEL'), 'WON');
});

test('the named shot taker wins over the box-duel winner (penalty taker identity)', () => {
  const narrative = [
    'Minute 61',
    'Opportunity for Home Team.',
    'Penalty Box',
    'Passer [CM] attempted low good pass to Fouled [FW]',
    'Defender [CB] got good assistance, and was in decent position.',
    'Fouled [FW] made good reception, Defender [CB] made weak tackle.',
    'Defender [CB] committed a foul.',
    'Penalty',
    'Goal Attempt',
    'Taker [OM] made superb shot.',
    'Keeper [GK] was well positioned, and made decent effort to prevent goal.',
    'GOAL!',
  ].join('\n');
  const telemetry = [
    "61' - H - O_DEF_START",
    "61' - H - V_PASS - (55)",
    "61' - A - V_ASSISTANCE - (40)",
    "61' - H - V_RECEPTION - (60)",
    "61' - A - V_TACKLING - (30)",
    "61' - H - E_PENALTY_KICK",
    "61' - H - V_SHOT - (85)",
    "61' - A - V_REFLEX - (40)",
    "61' - H - E_GOAL",
  ].join('\n');
  const match = parseMatch(telemetry, narrative);
  const shot = match.opportunities[0].steps.find(s => s.stepType === 'SHOT');
  assert.equal(shot.isPenalty, true);
  assert.equal(shot.shooter.name, 'Taker', 'the shot line names the actual taker, not the fouled player');
  assert.equal(shot.outcome, 'GOAL');
});

test('injury severity maps light/severe explicitly and unknown stays UNKNOWN', () => {
  const narrative = [
    'Minute 15',
    'Opportunity for Home Team.',
    'Midfield',
    'Passer [RB] attempted low good pass to LightCase [CM]',
    'LightCase [CM] has suffered a light injury.',
    'SevereCase [DM] has suffered a severe injury.',
    'VagueCase [LB] has suffered an injury.',
    'LightCase [CM] made good reception and took control of the ball.',
  ].join('\n');
  const telemetry = [
    "15' - H - O_MID_START",
    "15' - H - V_PASS - (50)",
    "15' - H - V_RECEPTION - (50)",
  ].join('\n');
  const match = parseMatch(telemetry, narrative);
  const severityOf = name => match.tacticalEvents.find(
    ev => ev.type === 'INJURY' && ev.player?.name === name)?.severity;
  assert.equal(severityOf('LightCase'), 'LIGHT');
  assert.equal(severityOf('SevereCase'), 'SEVERE');
  assert.equal(severityOf('VagueCase'), 'UNKNOWN');
});

test('counter-attack steps carry the countering side as attackingSide', () => {
  const narrative = [
    'Minute 40',
    'Opportunity for Home Team.',
    'Midfield',
    'Passer [RB] attempted low good pass to Receiver [CM]',
    'Marker [DM] got good assistance, and was close.',
    'Marker [DM] cleared the ball to safety.',
    'Counter attack',
    'Midfield',
    'CounterPasser [CM] attempted low good pass to CounterWing [LW]',
    'CounterStopper [DM] got weak assistance, and was close.',
    'CounterWing [LW] made good reception and took control of the ball.',
  ].join('\n');
  const telemetry = [
    "40' - H - O_MID_START",
    "40' - H - V_PASS - (55)",
    "40' - A - V_ASSISTANCE - (60)",
    "40' - A - E_COUNTER_ATTACK",
    "40' - A - V_PASS - (60)",
    "40' - H - V_ASSISTANCE - (30)",
    "40' - A - V_RECEPTION - (65)",
  ].join('\n');
  const match = parseMatch(telemetry, narrative);
  const opp = match.opportunities[0];
  const primary = opp.steps.find(s => !s.isCA);
  const counter = opp.steps.find(s => s.isCA);
  assert.equal(primary.attackingSide, 'home');
  assert.equal(counter.attackingSide, 'away', 'counter steps credit the countering team');
  assert.equal(opp.teamSide, 'home', 'the opportunity itself still belongs to its starting team');
});

test('stream-match confidence: exact, none (with aggregate warning), and uncertain', () => {
  const oppLines = (minute, team, passer, receiver) => [
    `Minute ${minute}`,
    `Opportunity for ${team}.`,
    'Midfield',
    `${passer} [RB] attempted low good pass to ${receiver} [CM]`,
    `${receiver} [CM] made good reception and took control of the ball.`,
  ];
  const narrative = [
    ...oppLines(10, 'Home Team', 'HP1', 'HR1'),
    ...oppLines(10, 'Home Team', 'HP2', 'HR2'),
    ...oppLines(25, 'Away Team', 'AP1', 'AR1'),
  ].join('\n');
  // Two same-minute home blocks (→ uncertain for both); no block at all for minute 25.
  const telemetry = [
    "10' - H - O_MID_START",
    "10' - H - V_PASS - (50)",
    "10' - H - V_RECEPTION - (50)",
    "10' - H - O_MID_START",
    "10' - H - V_PASS - (55)",
    "10' - H - V_RECEPTION - (55)",
  ].join('\n');
  const match = parseMatch(telemetry, narrative);
  assert.equal(match.opportunities[0].streamMatchConfidence, 'uncertain');
  assert.equal(match.opportunities[1].streamMatchConfidence, 'uncertain');
  assert.equal(match.opportunities[2].streamMatchConfidence, 'none');
  assert.equal(match.warnings.some(w => w.includes('no matching telemetry')), true);
  assert.equal(match.warnings.some(w => w.includes('shared a minute+side')), true);
});

test('a single unambiguous pairing reports exact confidence', () => {
  const narrative = [
    'Minute 8',
    'Opportunity for Home Team.',
    'Midfield',
    'Passer [RB] attempted low good pass to Receiver [CM]',
    'Receiver [CM] made good reception and took control of the ball.',
  ].join('\n');
  const telemetry = [
    "8' - H - O_MID_START",
    "8' - H - V_PASS - (50)",
    "8' - H - V_RECEPTION - (50)",
  ].join('\n');
  const match = parseMatch(telemetry, narrative);
  assert.equal(match.opportunities[0].streamMatchConfidence, 'exact');
  assert.equal(match.warnings.length, 0);
});
