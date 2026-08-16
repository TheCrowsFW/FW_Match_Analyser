'use strict';

/**
 * Pure presentation-boundary helpers shared by the viewer and Node tests.
 *
 * These helpers partition one already-parsed opportunity for display and
 * construct local-export labels. They deliberately do not infer, join, or
 * alter any match-analysis result.
 */
(function exposePresentation(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FWAnalyserPresentation = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildPresentation() {
  const DEFAULT_DISPLAY_CHARS = 120;
  const MAX_DISPLAY_CHARS = 240;
  const MAX_POSSESSION_INDEX = 999;
  const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
  const MATCH_PATH_RE = new RegExp(`^/en/match/(${UUID_SOURCE})/?$`, 'i');

  class PresentationInputError extends Error {
    constructor(code, message) {
      super(`${code}: ${message}`);
      this.name = 'PresentationInputError';
      this.code = code;
    }
  }

  function safeString(value) {
    if (value === null || value === undefined) return '';
    try { return String(value); } catch { return ''; }
  }

  function oppositeSide(side) {
    if (side === 'home') return 'away';
    if (side === 'away') return 'home';
    return null;
  }

  /**
   * Split a single opportunity into its existing primary and counter paths.
   * A counter path is paired only with primary steps from the same object.
   * Sides are derived from the opportunity's trusted home/away label, never
   * from player names or other page-derived values.
   */
  function getPossessionPaths(opportunity) {
    if (!opportunity || typeof opportunity !== 'object' || Array.isArray(opportunity) ||
        !Array.isArray(opportunity.steps)) return Object.freeze([]);

    const primarySide = oppositeSide(opportunity.teamSide)
      ? opportunity.teamSide
      : null;
    if (!primarySide) return Object.freeze([]);

    const primarySteps = [];
    const counterSteps = [];
    for (const step of opportunity.steps) {
      if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
      (step.isCA === true ? counterSteps : primarySteps).push(step);
    }

    const paths = [];
    if (primarySteps.length) {
      paths.push(Object.freeze({
        kind: 'primary',
        side: primarySide,
        steps: Object.freeze(primarySteps),
      }));
    }
    if (counterSteps.length) {
      paths.push(Object.freeze({
        kind: 'counterattack',
        side: oppositeSide(primarySide),
        steps: Object.freeze(counterSteps),
      }));
    }
    return Object.freeze(paths);
  }

  /** Remove XML 1.0-invalid code points, then escape every XML delimiter. */
  function escapeXmlText(value) {
    let clean = '';
    for (const char of safeString(value)) {
      const codePoint = char.codePointAt(0);
      if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d ||
          (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
          (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
          (codePoint >= 0x10000 && codePoint <= 0x10ffff)) {
        clean += char;
      }
    }
    return clean
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  /**
   * Return at most maxChars Unicode code points, including the ellipsis.
   * The hard ceiling keeps accidental large display requests bounded.
   */
  function truncateDisplay(value, maxChars = DEFAULT_DISPLAY_CHARS) {
    if (!Number.isSafeInteger(maxChars) || maxChars < 0) return '';
    const limit = Math.min(maxChars, MAX_DISPLAY_CHARS);
    if (limit === 0) return '';

    const prefix = [];
    let exceeded = false;
    for (const char of safeString(value)) {
      if (prefix.length === limit) {
        exceeded = true;
        break;
      }
      prefix.push(char);
    }
    if (!exceeded) return prefix.join('');
    if (limit === 1) return '\u2026';
    prefix.length = limit - 1;
    return `${prefix.join('')}\u2026`;
  }

  /**
   * Match windows for the Phases view (adopted from upstream 0.2.6). Boundary
   * semantics: a minute belongs to the first window whose `hi` is strictly
   * greater than it (30' → the 30–45' window, 45' → 45–70'); minute 90 and any
   * out-of-range value clamp into the last window so nothing silently falls out
   * of every total. The parser has no stoppage-time token — minutes are plain
   * normal and extra-time integers. The two extra-time windows are explicit so 95' and
   * 110' are never silently folded into the regulation 70–90' bucket.
   */
  const PHASE_WINDOWS = Object.freeze([
    Object.freeze({ label: '0–30′', hi: 30 }),
    Object.freeze({ label: '30–45′', hi: 45 }),
    Object.freeze({ label: '45–70′', hi: 70 }),
    Object.freeze({ label: '70–90′', hi: 90 }),
    Object.freeze({ label: '90–105′', hi: 105 }),
    Object.freeze({ label: '105–120′', hi: 120 }),
  ]);

  function clampMinute(minute) {
    const value = typeof minute === 'number' && Number.isFinite(minute) ? minute : 0;
    return Math.max(0, Math.min(120, value));
  }

  function phaseWindowIndex(minute) {
    const m = clampMinute(minute);
    for (let index = 0; index < PHASE_WINDOWS.length; index += 1) {
      if (m < PHASE_WINDOWS[index].hi) return index;
    }
    return PHASE_WINDOWS.length - 1; // minute === 120 belongs to the last window
  }

  /**
   * Exact opportunity/shot/goal counts per match window. The opportunity itself
   * belongs to whichever team created it (opp.teamSide). A shot or goal belongs
   * to whoever actually took it — attributed per SHOT/FK_SHOT step's own
   * attackingSide, which the parser stamps per phase, so a counter-attack's
   * shot credits the countering team instead of the team the opportunity
   * nominally started for. Rebound shots count individually. No possession
   * figure is computed here: opportunity share is a proxy and is labeled as
   * exactly that by the viewer, never as FinalWhistle's possession statistic.
   */
  function computePhaseWindows(opportunities) {
    const stats = PHASE_WINDOWS.map(window => ({
      label: window.label,
      home: { opps: 0, shots: 0, goals: 0 },
      away: { opps: 0, shots: 0, goals: 0 },
    }));
    for (const opp of (Array.isArray(opportunities) ? opportunities : [])) {
      if (!opp || typeof opp !== 'object' || Array.isArray(opp)) continue;
      const window = stats[phaseWindowIndex(opp.minute)];
      const oppBucket = window[opp.teamSide];
      if (oppBucket) oppBucket.opps += 1;
      for (const step of (Array.isArray(opp.steps) ? opp.steps : [])) {
        if (step?.stepType !== 'SHOT' && step?.stepType !== 'FK_SHOT') continue;
        const bucket = window[step.attackingSide || opp.teamSide];
        if (!bucket) continue;
        bucket.shots += 1;
        if (step.outcome === 'GOAL') bucket.goals += 1;
      }
    }
    return stats;
  }

  const SET_PIECE_STEP_TYPES = Object.freeze(['SP_PASS', 'SP_DUEL', 'FK_PASS', 'FK_DUEL', 'FK_SHOT']);

  /**
   * Pure marker layout data for the match timeline (adopted from upstream 0.2.6 and
   * extended for observed extra time). Returns one entry per visible opportunity with its original,
   * unfiltered index — the viewer maps `fraction` (0..1 along the axis) into
   * pixels and draws. Markers keep original indexes so timeline selection and
   * the opportunity list always agree.
   */
  function buildTimelineMarkers(opportunities, teamFilter = 'both') {
    const markers = [];
    const list = Array.isArray(opportunities) ? opportunities : [];
    const scaleMax = timelineScaleMax(list);
    list.forEach((opp, idx) => {
      if (!opp || typeof opp !== 'object' || Array.isArray(opp)) return;
      if (teamFilter !== 'both' && opp.teamSide !== teamFilter) return;
      const minute = clampMinute(opp.minute);
      const steps = Array.isArray(opp.steps) ? opp.steps : [];
      markers.push({
        idx,
        minute,
        fraction: minute / scaleMax,
        teamSide: opp.teamSide === 'home' ? 'home' : opp.teamSide === 'away' ? 'away' : null,
        hasGoal: opp.hasGoal === true,
        hasShot: opp.hasShot === true,
        setPiece: steps.some(step => step?.isPenalty === true || SET_PIECE_STEP_TYPES.includes(step?.stepType)),
      });
    });
    return markers;
  }

  function timelineScaleMax(opportunities) {
    const list = Array.isArray(opportunities) ? opportunities : [];
    return list.some(opp => Number(opp?.minute) > 90) ? 120 : 90;
  }

  /**
   * Tiredness reports aren't single events the way a substitution is — the same
   * player can be reported tired more than once over the match — so they group
   * per player, each with the full minute/level sequence, sorted by first
   * report. Map-keyed so hostile player names cannot collide with prototype
   * properties.
   */
  function groupTirednessByPlayer(events) {
    const byPlayer = new Map();
    for (const event of (Array.isArray(events) ? events : [])) {
      if (!event || typeof event !== 'object') continue;
      const key = event.player?.name || '?';
      if (!byPlayer.has(key)) byPlayer.set(key, { player: event.player || null, entries: [] });
      byPlayer.get(key).entries.push({ minute: event.minute ?? null, level: event.level ?? null });
    }
    const groups = [...byPlayer.values()];
    for (const group of groups) group.entries.sort((a, b) => (a.minute ?? 0) - (b.minute ?? 0));
    groups.sort((a, b) => (a.entries[0]?.minute ?? 0) - (b.entries[0]?.minute ?? 0));
    return groups;
  }

  /** Extract a UUID only from the exact production FinalWhistle match route. */
  function matchUuid(value) {
    if (typeof value !== 'string' || value.length > 400) return null;
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.protocol !== 'https:' || url.hostname !== 'www.finalwhistle.org' ||
        url.port || url.username || url.password) return null;
    const match = MATCH_PATH_RE.exec(url.pathname);
    return match ? match[1].toLowerCase() : null;
  }

  /**
   * Build a deterministic local JPG filename. possessionIndex is zero-based,
   * matching the viewer's opportunity index; the filename is one-based.
   */
  function buildExportFilename(matchUrl, scope, possessionIndex = null) {
    const uuid = matchUuid(matchUrl);
    if (!uuid) {
      throw new PresentationInputError('INVALID_MATCH_URL', 'A legitimate FinalWhistle match-report URL is required.');
    }
    if (scope === 'overview') {
      if (possessionIndex !== null && possessionIndex !== undefined) {
        throw new PresentationInputError('INVALID_POSSESSION', 'Overview exports do not accept a possession index.');
      }
      return `finalwhistle-match-${uuid}-overview.jpg`;
    }
    if (scope === 'full-view') {
      if (possessionIndex === null || possessionIndex === undefined) {
        return `finalwhistle-match-${uuid}-full-view.jpg`;
      }
      if (!Number.isSafeInteger(possessionIndex) || possessionIndex < 0 ||
          possessionIndex > MAX_POSSESSION_INDEX) {
        throw new PresentationInputError(
          'INVALID_POSSESSION',
          `Possession index must be between 0 and ${MAX_POSSESSION_INDEX}.`,
        );
      }
      const displayIndex = String(possessionIndex + 1).padStart(3, '0');
      return `finalwhistle-match-${uuid}-full-view-possession-${displayIndex}.jpg`;
    }
    if (scope !== 'possession') {
      throw new PresentationInputError(
        'INVALID_SCOPE',
        'Export scope must be full-view, overview, or possession.',
      );
    }
    if (!Number.isSafeInteger(possessionIndex) || possessionIndex < 0 ||
        possessionIndex > MAX_POSSESSION_INDEX) {
      throw new PresentationInputError(
        'INVALID_POSSESSION',
        `Possession index must be between 0 and ${MAX_POSSESSION_INDEX}.`,
      );
    }
    const displayIndex = String(possessionIndex + 1).padStart(3, '0');
    return `finalwhistle-match-${uuid}-possession-${displayIndex}.jpg`;
  }

  return Object.freeze({
    DEFAULT_DISPLAY_CHARS,
    MAX_DISPLAY_CHARS,
    MAX_POSSESSION_INDEX,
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
    timelineScaleMax,
    buildTimelineMarkers,
    groupTirednessByPlayer,
  });
});
