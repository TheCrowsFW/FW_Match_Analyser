'use strict';
const $ = id => document.getElementById(id);
const {
  CONTRACT_VERSION,
  STALE_AFTER_MS,
  escapeHtml,
  validateScrapeResult,
  validateWorkerResponse,
} = FWAnalyserContracts;
const {
  getPossessionPaths,
  escapeXmlText,
  truncateDisplay,
  buildExportFilename,
  PHASE_WINDOWS,
  computePhaseWindows,
  timelineScaleMax,
  buildTimelineMarkers,
  groupTirednessByPlayer,
} = FWAnalyserPresentation;
const extensionApi = globalThis.browser ?? globalThis.chrome;

function safeDict() { return Object.create(null); }

// ─────────────────────────────────────────────────────────────────────────────
// COLOURS
// ─────────────────────────────────────────────────────────────────────────────
const HC   = '#6fb3d9';  // home
const AC   = '#e0925c';  // away
const CLR  = '#d9695f';  // cleared/failed
const GOLD = '#e8c468';  // goal
const LC   = 'rgba(255,255,255,0.45)'; // pitch line colour

// The game's own quality-tier tag colors (from its tag-color picker) — awesome/masterful
// and the rarer bands above it (unbelievable/legendary) all share the top tier's color.
const QUALITY_COLORS = {
  awful:'#b8534f', poor:'#a8a832', weak:'#4dd4d4', decent:'#f0ece0', good:'#c9a29c',
  excellent:'#ef9dc4', superb:'#f0a862', brilliant:'#e0812a',
  masterful:'#a8551c', awesome:'#a8551c', unbelievable:'#a8551c', legendary:'#a8551c',
};
function tierColor(label) { return QUALITY_COLORS[label] || '#8a9ab0'; }

// ── Narrative colorizing ──────────────────────────────────────────────────────
// Raw narrative lines are plain engine text ("Name [POS] attempted low weak pass...") —
// tag player names by team side (via the match's playerRegistry) and quality words by
// their tier color, so the narrative reads with the same color language as the rest of
// the UI instead of being a flat wall of grey text.
// Most text rendered through this file (player/team names, warnings, errors, raw stat
// labels) comes from FinalWhistle's own page rather than arbitrary internet content, but
// team/player names are themselves other managers' free-text choices — a hostile name
// (or an unlucky one containing "<") reaching innerHTML unescaped is a real HTML/script
// injection path, not just a theoretical one. escapeHtml comes from contracts.js so the
// exact primitive is independently tested in Node as well as the local browser fixture.
const QUALITY_WORD_RE = /\b(legendary|unbelievable|masterful|awesome|brilliant|superb|excellent|good|decent|weak|poor|awful)\b/gi;
const PLAYER_TOKEN_RE = /([\p{L}.'’\- ]+?) \[([A-Z]+)\]/gu;
function colorizeQualityText(text) {
  return escapeHtml(text).replace(
    QUALITY_WORD_RE,
    word => `<span style="color:${tierColor(word.toLowerCase())}">${word}</span>`,
  );
}
function colorizeNarrativeLine(line, registry) {
  const text = String(line ?? '');
  let html = '';
  let cursor = 0;
  for (const match of text.matchAll(PLAYER_TOKEN_RE)) {
    html += colorizeQualityText(text.slice(cursor, match.index));
    const [full, name, pos] = match;
    const side = registry?.[name.trim()]?.side;
    const col  = side === 'home' ? HC : side === 'away' ? AC : null;
    html += col
      ? `<span style="color:${col};font-weight:600">${escapeHtml(name)}</span> [${escapeHtml(pos)}]`
      : escapeHtml(full);
    cursor = match.index + full.length;
  }
  html += colorizeQualityText(text.slice(cursor));
  return html;
}

// ── Telemetry colorizing (adopted from upstream 0.2.6) ────────────────────────
// Same token shape parser.js's own stream-token regex expects ("34' - A - V_SHOT -
// (75)") — this is a display-only decorator, not a second parser. It colors the H/A
// side with the home/away colors used everywhere else, and the numeric value with the
// same qualityLabel()/tierColor() tier scale, appending the tier word so a bare number
// reads the same way a narrative line already does ("75 superb", not just "75").
// Only rendered after parseMatch succeeded, so the input already passed the parser's
// size/line budgets; every interpolated fragment is regex-constrained or escaped.
const TELEMETRY_LINE_RE = /^(\d+)'\s*-\s*([HA])\s*-\s*(\w+)(?:\s*-\s*\((\d+)\))?$/;
function colorizeTelemetryLine(line) {
  const m = String(line ?? '').match(TELEMETRY_LINE_RE);
  if (!m) return escapeHtml(line);
  const [, minute, side, kind, valStr] = m;
  const sideCol = side === 'H' ? HC : AC;
  let valueHtml = '';
  if (valStr != null) {
    const val = Number.parseInt(valStr, 10);
    let label = null;
    try { label = qualityLabel(val); } catch { label = null; } // out-of-range value: show plain
    if (label) {
      const col = tierColor(label);
      valueHtml = ` - <span style="color:${col};font-weight:600">(${val}</span> ` +
        `<span style="color:${col};font-style:italic">${escapeHtml(label)}</span>` +
        `<span style="color:${col};font-weight:600">)</span>`;
    } else {
      valueHtml = ` - (${escapeHtml(valStr)})`;
    }
  }
  return `${escapeHtml(minute)}' - <span style="color:${sideCol};font-weight:700">${escapeHtml(side)}</span> - ` +
    `<span style="color:#8fa8c8">${escapeHtml(kind)}</span>${valueHtml}`;
}

// Wrap the full narrative in one <div class="raw-line" data-opp-idx="N"> per line, so a
// timeline marker click can locate and scroll to the exact block for that opportunity.
// Narrative opportunities are consumed by parser.js strictly in file order, so counting
// "Opportunity for X." lines here as they're walked gives the same index directly.
// "Minute N" admin runs (tiredness, subs, orders) detach from the previous opportunity
// so a marker click never highlights unrelated filler; detaching only toggles whether
// the current run counts — it never resets oppIdx itself. (Upstream 0.2.6 concept.)
function renderColorizedNarrative(narrativeText, registry) {
  let oppIdx = -1;
  let attached = false;
  return String(narrativeText ?? '').split('\n').map(line => {
    const trimmed = line.trim();
    if (/^Opportunity for .+\.$/.test(trimmed)) { oppIdx++; attached = true; }
    else if (/^Minute \d+$/.test(trimmed)) attached = false;
    return `<div class="raw-line" data-opp-idx="${attached ? oppIdx : -1}">${colorizeNarrativeLine(line, registry)}</div>`;
  }).join('');
}

// Same idea for telemetry, which has no per-opportunity marker line — each block starts
// at an O_*_START token, and parseMatch assigns blocks to opportunities via a
// per-(minute, side) sequential cursor. Mirroring that exact deterministic rule here
// keeps the anchors aligned with the real assignment; a line whose own minute drifts
// from its block's minute (trailing C_* order tokens) detaches, same as the narrative.
function renderColorizedTelemetry(telemetryText, match) {
  const lines = String(telemetryText ?? '').split('\n');
  const blocks = [];
  lines.forEach((line, i) => {
    const m = line.trim().match(TELEMETRY_LINE_RE);
    if (m && m[3].startsWith('O_')) blocks.push({ lineIdx: i, minute: Number.parseInt(m[1], 10), side: m[2] });
  });
  const blockOppIdx = new Array(blocks.length).fill(-1);
  const used = new Array(blocks.length).fill(false);
  (match?.opportunities || []).forEach((opp, idx) => {
    const side = opp.teamSide === 'home' ? 'H' : 'A';
    const bi = blocks.findIndex((b, i) => !used[i] && b.minute === opp.minute && b.side === side);
    if (bi !== -1) { used[bi] = true; blockOppIdx[bi] = idx; }
  });
  let blockPtr = -1;
  return lines.map((line, i) => {
    if (blockPtr + 1 < blocks.length && blocks[blockPtr + 1].lineIdx === i) blockPtr++;
    let oppIdx = blockPtr >= 0 ? blockOppIdx[blockPtr] : -1;
    if (oppIdx !== -1) {
      const lm = line.trim().match(TELEMETRY_LINE_RE);
      if (lm && Number.parseInt(lm[1], 10) !== blocks[blockPtr].minute) oppIdx = -1;
    }
    return `<div class="raw-line" data-opp-idx="${oppIdx}">${colorizeTelemetryLine(line)}</div>`;
  }).join('');
}

// ─────────────────────────────────────────────────────────────────────────────
// PITCH GEOMETRY  (500×820 SVG units, pitch field inside padding BY/BX)
// ─────────────────────────────────────────────────────────────────────────────
const PW=500, PH=820, BX=28, BY=32;
const BW=PW-BX*2, BH=PH-BY*2;
const MX=PW/2, MY=BY+BH/2;
const LBW=Math.round(BW*.570), LBH=Math.round(BH*.171), LBX=(PW-LBW)/2;
const SBW=Math.round(BW*.281), SBH=Math.round(BH*.071), SBX=(PW-SBW)/2;
const GW=Math.round(BW*.148), GH=16, GX=(PW-GW)/2;
const CCR=Math.round(BH*.097), ARC=CCR;
const PSd=Math.round(BH*.114), PST=BY+PSd, PSB=BY+BH-PSd;
const ARC_DX=Math.round(Math.sqrt(ARC*ARC-(LBH-PSd)*(LBH-PSd)));
const CAR=8;

// Lane X positions (home = left=left, away mirrors)
const VX  = { left: BX+BW*.175, center: MX, right: BX+BW*.825 };
const OVX = { left: BX+BW*.825, center: MX, right: BX+BW*.175 };

// Position → lane
const LANE_MAP = {
  GK:'center', LB:'left', CB:'center', RB:'right',
  LWB:'left', DM:'center', RWB:'right',
  LM:'left', CM:'center', RM:'right',
  LW:'left', OM:'center', RW:'right', FW:'center'
};

// Home (H) attacks UP → smaller Y = opponent goal (top)
const P_GK=BY+BH-55, P_DEF=BY+BH-LBH-22, P_DM=MY+Math.round(BH*.10);
const P_MID=MY-40, P_AM=MY-Math.round(BH*.14), P_FW=BY+LBH+28;
// Away (A) attacks DOWN → larger Y = home goal (bottom)
const O_GK=BY+55, O_DEF=BY+LBH+22, O_DM=MY-Math.round(BH*.10);
const O_MID=MY+40, O_AM=MY+Math.round(BH*.14), O_FW=BY+BH-LBH-28;

const ROW_H = { GK:P_GK, LB:P_DEF,CB:P_DEF,RB:P_DEF, LWB:P_DM,DM:P_DM,RWB:P_DM,
                LM:P_MID,CM:P_MID,RM:P_MID, LW:P_AM,OM:P_AM,RW:P_AM, FW:P_FW };
const ROW_A = { GK:O_GK, LB:O_DEF,CB:O_DEF,RB:O_DEF, LWB:O_DM,DM:O_DM,RWB:O_DM,
                LM:O_MID,CM:O_MID,RM:O_MID, LW:O_AM,OM:O_AM,RW:O_AM, FW:O_FW };

// Y landmarks for highlight chain
const PY = { start:P_DEF, mid:P_MID, pb:BY+LBH, att:PST, goal:BY };
const AY = { start:O_DEF, mid:O_MID, pb:BY+BH-LBH, att:PSB, goal:BY+BH };

function posX(pos, side) {
  return (side==='home' ? VX : OVX)[LANE_MAP[pos]||'center'];
}
function posY(pos, side) {
  return (side==='home' ? ROW_H : ROW_A)[pos] || (side==='home' ? P_MID : O_MID);
}
function pXY(pos, side) { return { x:posX(pos,side), y:posY(pos,side) }; }

// Nudge a node's X position toward the average lane of its chain neighbours (source/target
// of the pass reaching or leaving it), so the pitch reads as the ball's actual path rather
// than every player of a given role always sitting at the identical fixed slot.
const LANE_ORDER = { left:0, center:1, right:2 };
function lane(pos) { return LANE_MAP[pos] || 'center'; }
function nudgedXY(pos, side, neighbours) {
  const base = pXY(pos, side);
  const ns = (neighbours || []).filter(Boolean);
  if (!ns.length) return base;
  const myLane  = LANE_ORDER[lane(pos)];
  const avgLane = ns.reduce((sum, p) => sum + LANE_ORDER[lane(p)], 0) / ns.length;
  const V = side === 'home' ? VX : OVX;
  const laneStep = Math.abs(V.right - V.left) / 2;
  return { x: base.x + (avgLane - myLane) * laneStep * 0.22, y: base.y };
}

// ─────────────────────────────────────────────────────────────────────────────
// STEPS → CHAIN SUMMARY  (adapter from new model to pitch/minichain)
// ─────────────────────────────────────────────────────────────────────────────
function summarizePath(path) {
  const pool = Array.isArray(path?.steps) ? path.steps : [];
  const isCA = path?.kind === 'counterattack';
  const find  = type => pool.find(s => s.stepType === type);

  // A blocked midfield pass can be followed by a recovered START_PASS/MID_DUEL pair.
  // Pair them in sequence and use the last pair that actually advanced as the visible
  // route, retaining earlier failures as subdued context.
  const midPairs = [];
  for (let i = 0; i < pool.length; i++) {
    if (pool[i].stepType !== 'START_PASS') continue;
    let duel = null;
    for (let j = i + 1; j < pool.length && pool[j].stepType !== 'START_PASS'; j++) {
      if (pool[j].stepType === 'MID_DUEL') { duel = pool[j]; break; }
    }
    midPairs.push({ pass: pool[i], duel });
  }
  const advancedPair = [...midPairs].reverse().find(pair =>
    ['POSSESSION', 'WON'].includes(pair.duel?.outcome));
  const primaryMidPair = advancedPair || midPairs[midPairs.length - 1] || null;
  const startPass = primaryMidPair?.pass || find('START_PASS');
  const midDuel   = primaryMidPair?.duel || find('MID_DUEL');
  const pbPass    = find('PB_PASS');
  const pbDuel    = find('PB_DUEL');
  const shot      = [...pool].reverse().find(s => s.stepType === 'SHOT');
  const fkShot    = [...pool].reverse().find(s => s.stepType === 'FK_SHOT');
  const sp        = find('SP_PASS');

  const effectiveMid  = midDuel;
  const effectivePb   = pbDuel;
  const effectiveShot = shot || fkShot;

  // A long ball skips the midfield contest entirely (see isLongBall below) — there's no
  // real mid duel to have "won", but the ball did legitimately advance past that stage.
  const firstStep = pool[0];
  const isLongBall = firstStep?.stepType === 'PB_PASS'
    && ['LB','RB','LWB','RWB'].includes(firstStep.from?.position);
  const midWon = ['POSSESSION','WON'].includes(effectiveMid?.outcome) || isLongBall;

  const pbReached  = !!(pbPass || effectivePb || sp);
  const pbAdvanced = pbReached && !['CLEARED','BLOCKED','GK_INTERCEPT','FOUL']
                       .includes(effectivePb?.outcome);

  const shotOut = effectiveShot?.outcome;
  // FUMBLED draws like a save on the pitch (the GK kept it out) — the step badge and
  // outcome color still distinguish it, and the loose ball's fate is separate data.
  const gkRes   = shotOut === 'GOAL' ? 'goal'
                : ['SAVED','FUMBLED'].includes(shotOut) ? 'save'
                : ['POST','MISSED','SHOT_BLOCKED'].includes(shotOut) ? 'miss' : null;

  const isInt = effectivePb?.outcome === 'GK_INTERCEPT'
             || pool.find(s => s.outcome === 'GK_INTERCEPT');

  // A shot taken straight off the midfield duel (no Penalty Box phase at all) — the
  // pitch chain needs to draw this as mid-duel → goal, not gate it behind pbRes==='adv'.
  const directShot = !pbReached && !!effectiveShot;

  return {
    sP:       startPass?.from?.position   || null,
    sName:    startPass?.from?.name       || null,
    mP:       startPass?.to?.position     || effectiveMid?.attacker?.position || null,
    mName:    startPass?.to?.name         || effectiveMid?.attacker?.name     || null,
    mDefP:    effectiveMid?.defender?.position || null,
    mDefName: effectiveMid?.defender?.name     || null,
    pbP:      pbPass?.from?.position      || effectivePb?.attacker?.position  || null,
    pbName:   pbPass?.from?.name          || effectivePb?.attacker?.name      || null,
    rP:       pbPass?.to?.position        || effectivePb?.attacker?.position  || null,
    rName:    pbPass?.to?.name            || effectivePb?.attacker?.name      || null,
    pbDefP:   effectivePb?.defender?.position || null,
    pbDefName:effectivePb?.defender?.name     || null,
    shP:      effectiveShot?.shooter?.position || null,
    shName:   effectiveShot?.shooter?.name     || null,
    gkName:   effectiveShot?.gk?.name          || null,
    midOut:   midWon ? 'advanced' : 'cleared',
    pbReached,
    pbOut:    isInt ? 'int' : pbAdvanced ? 'attempt' : 'cleared',
    pbRes:    pbAdvanced ? 'adv' : 'cleared',
    attOut:   gkRes,
    gkRes,
    sQ:       startPass?.values?.pass?.value  ?? null,
    pbQ:      pbPass?.values?.pass?.value     ?? null,
    sPassH:   startPass?.passHeight === 'high' ? 'High' : null,
    pbPassH:  pbPass?.passHeight    === 'high' ? 'High' : null,
    isLongShot: effectiveShot?.isLongShot || false,
    shType:   effectiveShot?.isLongShot ? 'Long Shot' : effectiveShot?.shotType || null,
    shotQ:    effectiveShot?.values?.shot?.value   ?? null,
    gkQ:      effectiveShot?.values?.gkSave?.value ?? null,
    isCA,
    isPenalty: effectiveShot?.isPenalty || false,
    directShot,
    isLongBall,
    earlierFailedPasses: midPairs
      .filter(pair => pair !== primaryMidPair && !['POSSESSION', 'WON'].includes(pair.duel?.outcome))
      .map(pair => ({
        from: pair.pass?.from?.position || null,
        to: pair.pass?.to?.position || pair.duel?.attacker?.position || null,
        defender: pair.duel?.defender?.position || null,
        outcome: pair.duel?.outcome || 'BLOCKED',
      })),
  };
}

// Compact list views retain their established one-chain summary: when a possession
// includes a counter, the result-bearing counter path is shown. The selected pitch and
// export views use every path through renderPossessionHighlight() below.
function stepsToChain(opp) {
  const paths = getPossessionPaths(opp);
  return summarizePath(paths.find(path => path.kind === 'counterattack') || paths[0]);
}

// ─────────────────────────────────────────────────────────────────────────────
// PITCH OUTLINE SVG
// ─────────────────────────────────────────────────────────────────────────────
function renderPitchOutline() {
  const s = [];
  // Striped grass
  for (let i=0;i<14;i++) {
    s.push(`<rect x="${BX}" y="${BY+i*(BH/14)}" width="${BW}" height="${BH/14+.5}" fill="${i%2===0?'#1b3f1b':'#1f4820'}"/>`);
  }
  // Outer boundary
  s.push(`<rect x="${BX}" y="${BY}" width="${BW}" height="${BH}" fill="none" stroke="${LC}" stroke-width="2" rx="${CAR}"/>`);
  // Halfway line
  s.push(`<line x1="${BX}" y1="${MY}" x2="${BX+BW}" y2="${MY}" stroke="${LC}" stroke-width="1.5"/>`);
  // Centre circle + dot
  s.push(`<circle cx="${MX}" cy="${MY}" r="${CCR}" fill="none" stroke="${LC}" stroke-width="1.5"/>`);
  s.push(`<circle cx="${MX}" cy="${MY}" r="3" fill="${LC}"/>`);
  // Top penalty area + arc + small box
  s.push(`<rect x="${LBX}" y="${BY}" width="${LBW}" height="${LBH}" fill="rgba(255,255,255,.04)" stroke="${LC}" stroke-width="1.5"/>`);
  s.push(`<path d="M${MX-ARC_DX} ${BY+LBH} A${ARC} ${ARC} 0 0 0 ${MX+ARC_DX} ${BY+LBH}" fill="none" stroke="${LC}" stroke-width="1.5"/>`);
  s.push(`<rect x="${SBX}" y="${BY}" width="${SBW}" height="${SBH}" fill="none" stroke="${LC}" stroke-width="1.5"/>`);
  s.push(`<rect x="${GX}" y="${BY-GH}" width="${GW}" height="${GH}" fill="rgba(255,255,255,.03)" stroke="${LC}" stroke-width="2"/>`);
  s.push(`<circle cx="${MX}" cy="${PST}" r="3" fill="${LC}"/>`);
  // Bottom penalty area + arc + small box
  s.push(`<rect x="${LBX}" y="${BY+BH-LBH}" width="${LBW}" height="${LBH}" fill="rgba(255,255,255,.04)" stroke="${LC}" stroke-width="1.5"/>`);
  s.push(`<path d="M${MX-ARC_DX} ${BY+BH-LBH} A${ARC} ${ARC} 0 0 1 ${MX+ARC_DX} ${BY+BH-LBH}" fill="none" stroke="${LC}" stroke-width="1.5"/>`);
  s.push(`<rect x="${SBX}" y="${BY+BH-SBH}" width="${SBW}" height="${SBH}" fill="none" stroke="${LC}" stroke-width="1.5"/>`);
  s.push(`<rect x="${GX}" y="${BY+BH}" width="${GW}" height="${GH}" fill="rgba(255,255,255,.03)" stroke="${LC}" stroke-width="2"/>`);
  s.push(`<circle cx="${MX}" cy="${PSB}" r="3" fill="${LC}"/>`);
  // Team goal labels
  s.push(`<text x="${MX}" y="${BY-GH-8}" text-anchor="middle" font-size="9" fill="${AC}" font-family="monospace" letter-spacing="2" opacity=".6">AWAY GOAL</text>`);
  s.push(`<text x="${MX}" y="${BY+BH+GH+12}" text-anchor="middle" font-size="9" fill="${HC}" font-family="monospace" letter-spacing="2" opacity=".6">HOME GOAL</text>`);
  return s.join('');
}

// ─────────────────────────────────────────────────────────────────────────────
// BASE FLOW  — aggregate pass network
// ─────────────────────────────────────────────────────────────────────────────
const ARROW_MARKERS = Object.freeze({
  home: 'fw-arrow-home',
  away: 'fw-arrow-away',
  goal: 'fw-arrow-goal',
  neutral: 'fw-arrow-neutral',
  intercept: 'fw-arrow-intercept',
});
function markerEnd(kind) {
  const id = ARROW_MARKERS[kind];
  return id ? ` marker-end="url(#${id})"` : '';
}
function renderArrowDefs() {
  const marker = (id, color) =>
    `<marker id="${id}" viewBox="0 0 10 8" refX="9" refY="4" markerWidth="10" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto">` +
      `<path d="M0 0 L10 4 L0 8 Z" fill="${color}"/>` +
    `</marker>`;
  return `<defs>${marker(ARROW_MARKERS.home, HC)}${marker(ARROW_MARKERS.away, AC)}` +
    `${marker(ARROW_MARKERS.goal, GOLD)}${marker(ARROW_MARKERS.neutral, '#9aa5b5')}` +
    `${marker(ARROW_MARKERS.intercept, '#d4a850')}</defs>`;
}

function buildBaseFlow(opportunities, side) {
  const edgeCounts = safeDict(), nodeCounts = safeDict();
  const add = (from, to) => {
    if (!from || !to || from === to) return;
    const k = `${from}|${to}`;
    edgeCounts[k] = (edgeCounts[k]||0)+1;
    nodeCounts[from] = (nodeCounts[from]||0)+1;
    nodeCounts[to]   = (nodeCounts[to]||0)+1;
  };
  opportunities.forEach(opp => {
    getPossessionPaths(opp).forEach(path => {
      if (path.side !== side) return;
      const c = summarizePath(path);
      if (c.sP && c.mP) add(c.sP, c.mP);
      const canEnterBox = c.midOut === 'advanced' || (!c.sP && !c.mP);
      if (canEnterBox && c.rP) add(c.mP||c.pbP, c.rP);
      if (c.pbRes === 'adv' && c.shP && c.shP !== c.rP) add(c.rP, c.shP);
      if (c.gkRes === 'goal' && c.shP)     add(c.shP, 'GOAL');
    });
  });
  return { edgeCounts, nodeCounts };
}

const NODE_R = 9; // position nodes are all the same size — only edge width encodes frequency

function insetSegment(from, to, startInset = 0, endInset = 0) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (!Number.isFinite(distance) || distance <= startInset + endInset + 1) {
    return { from, to };
  }
  const ux = dx / distance, uy = dy / distance;
  return {
    from: { x: from.x + ux * startInset, y: from.y + uy * startInset },
    to: { x: to.x - ux * endInset, y: to.y - uy * endInset },
  };
}

function renderBaseFlow(edgeCounts, nodeCounts, side) {
  const col   = side === 'home' ? HC : AC;
  const edges = Object.entries(edgeCounts);
  const maxE  = Math.max(1, ...edges.map(([,v])=>v));
  const lw    = n => 1.5 + n/maxE*10;
  const s     = [];

  // Edges
  edges.filter(([k]) => !k.includes('GOAL')).forEach(([key, count]) => {
    const [from, to] = key.split('|');
    const fp = pXY(from, side), tp = pXY(to, side);
    const mx = (fp.x+tp.x)/2, my = (fp.y+tp.y)/2;
    const w  = lw(count);
    const edge = insetSegment(fp, tp, NODE_R + 1, NODE_R + 7);
    s.push(`<line x1="${edge.from.x}" y1="${edge.from.y}" x2="${edge.to.x}" y2="${edge.to.y}" stroke="${col}" stroke-width="${w+4}" opacity=".05" stroke-linecap="round"/>`);
    s.push(`<line x1="${edge.from.x}" y1="${edge.from.y}" x2="${edge.to.x}" y2="${edge.to.y}" stroke="${col}" stroke-width="${w}" opacity=".3" stroke-linecap="round"${markerEnd(side)}/>`);
    s.push(`<rect x="${mx-9}" y="${my-6}" width="18" height="12" rx="2" fill="#030a14" opacity=".8"/>`);
    s.push(`<text x="${mx}" y="${my}" text-anchor="middle" dominant-baseline="central" fill="${col}" font-size="9" font-family="monospace" opacity=".65">${count}</text>`);
  });

  // Goal edge
  const goalEdge = edges.find(([k]) => k.endsWith('|GOAL'));
  if (goalEdge) {
    const [shPos] = goalEdge[0].split('|');
    const sp = pXY(shPos, side);
    const gy = side === 'home' ? PY.goal : AY.goal;
    const edge = insetSegment(sp, { x:MX, y:gy }, NODE_R + 1, 17);
    s.push(`<line x1="${edge.from.x}" y1="${edge.from.y}" x2="${edge.to.x}" y2="${edge.to.y}" stroke="${GOLD}" stroke-width="${lw(goalEdge[1])+1}" opacity=".5" stroke-linecap="round"${markerEnd('goal')}/>`);
    s.push(`<circle cx="${MX}" cy="${gy}" r="12" fill="${GOLD}" opacity=".2"/>`);
    s.push(`<circle cx="${MX}" cy="${gy}" r="5"  fill="${GOLD}" opacity=".7"/>`);
    s.push(`<text x="${MX}" y="${gy}" text-anchor="middle" dominant-baseline="central" font-size="9" fill="#030a14" font-weight="bold">${goalEdge[1]}</text>`);
  }

  // Position nodes — all the same size; only the edges (passes between them) vary in width
  Object.entries(nodeCounts).filter(([p])=>p!=='GOAL').forEach(([pos]) => {
    const {x, y} = pXY(pos, side);
    s.push(`<circle cx="${x}" cy="${y}" r="${NODE_R+2}" fill="${col}" opacity=".08"/>`);
    s.push(`<circle cx="${x}" cy="${y}" r="${NODE_R}" fill="#060d18" stroke="${col}" stroke-width="1.5" opacity=".8"/>`);
    s.push(`<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="central" fill="${col}" font-size="8" font-family="monospace" opacity=".9">${escapeHtml(pos)}</text>`);
  });

  return s.join('');
}

// ─────────────────────────────────────────────────────────────────────────────
// HIGHLIGHT CHAIN  — one opportunity traced on pitch
// ─────────────────────────────────────────────────────────────────────────────
// Abbreviations for the pitch's compact line labels — derived from parser.js's
// qualityLabel() (the single source of truth for tier boundaries) rather than
// re-declaring the numeric thresholds here, which had drifted into two copies.
const Q_ABBR = {
  legendary:'awe', unbelievable:'awe', masterful:'awe', awesome:'awe',
  brilliant:'bri', superb:'sup', excellent:'exc', good:'good',
  decent:'dec', weak:'wk', poor:'poor', awful:'aw',
};
function qLabel(n) {
  if (n == null) return '';
  return Q_ABBR[qualityLabel(n)] || '';
}

function gLine(x1,y1,x2,y2,col,label,pct=.5,dashed=false,markerKind=null) {
  const mx=x1+(x2-x1)*pct, my=y1+(y2-y1)*pct;
  const dash = dashed ? ' stroke-dasharray="5,4"' : '';
  const s = [
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="3.5" opacity=".12" stroke-linecap="round"${dash}/>`,
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="1.5" opacity=".85" stroke-linecap="round"${dash}${markerEnd(markerKind)}/>`,
  ];
  if (label) {
    const labelWidth = Math.max(28, String(label).length * 6 + 8);
    s.push(
      `<rect x="${mx-labelWidth/2}" y="${my-7}" width="${labelWidth}" height="14" rx="2" fill="#030a14" opacity=".9"/>`,
      `<text x="${mx}" y="${my}" text-anchor="middle" dominant-baseline="central" fill="${col}" font-size="9" font-family="monospace" opacity=".9">${escapeHtml(label)}</text>`
    );
  }
  return s.join('');
}

function playerNode(x,y,pos,col,outline=false) {
  return [
    `<circle cx="${x}" cy="${y}" r="12" fill="#060d18" stroke="${col}" stroke-width="${outline?2:1.5}" opacity="${outline?1:.8}"/>`,
    `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="central" fill="${col}" font-size="8" font-family="monospace" font-weight="bold">${escapeHtml(pos||'?')}</text>`,
  ].join('');
}

function duelNode(x,y,atkCol,defCol,outcome,atkPos,defPos) {
  // Split circle: left = attacker's position, right = defender's — self-explanatory
  // without a legend, same convention as the plain position nodes elsewhere on the pitch.
  // The outer ring still colors by outcome (attacker's color = won, red = lost).
  const won  = ['POSSESSION','WON','advanced'].includes(outcome);
  const ring = won ? atkCol : CLR;
  return [
    `<circle cx="${x}" cy="${y}" r="13" fill="#060d18" stroke="${ring}" stroke-width="2" opacity=".9"/>`,
    `<path d="M${x} ${y-13} A13 13 0 0 1 ${x} ${y+13}" fill="${atkCol}" opacity=".25"/>`,
    `<path d="M${x} ${y-13} A13 13 0 0 0 ${x} ${y+13}" fill="${defCol}" opacity=".25"/>`,
    `<text x="${x-6}" y="${y}" text-anchor="middle" dominant-baseline="central" fill="${atkCol}" font-size="7" font-family="monospace" font-weight="bold">${escapeHtml(atkPos||'?')}</text>`,
    `<text x="${x+6}" y="${y}" text-anchor="middle" dominant-baseline="central" fill="${defCol}" font-size="7" font-family="monospace" font-weight="bold">${escapeHtml(defPos||'?')}</text>`,
  ].join('');
}

function renderHighlightChain(path, paired = false) {
  const c      = summarizePath(path);
  const side   = path.side;
  const col    = side === 'home' ? HC : AC;
  const defCol = side === 'home' ? AC : HC;
  const Y      = side === 'home' ? PY : AY;
  const s      = [];
  const kind   = path.kind === 'counterattack' ? 'counterattack' : 'primary';
  // Put the two attacking paths on visibly separate rails. The shift is deliberately
  // presentation-only: vertical direction and sequence remain unchanged, and no invented
  // turnover point connects them.
  const offset = paired ? (side === 'home' ? -22 : 22) : 0;
  const wrap   = () => `<g data-path="${kind}" data-side="${side}" transform="translate(${offset} 0)" opacity="1">${s.join('')}</g>`;

  if (!c.sP && !c.mP && !c.pbP && !c.rP && !c.shP && !c.isLongBall) return '';

  if (paired || c.isCA) {
    const bx = side === 'home' ? VX.left - 8 : OVX.right + 8;
    const label = c.isCA ? 'CA' : 'START';
    const width = c.isCA ? 30 : 42;
    s.push(`<rect x="${bx-width/2}" y="${Y.start-9}" width="${width}" height="18" rx="3" fill="#030a14" opacity=".92" stroke="${col}" stroke-width="1"/>`);
    s.push(`<text x="${bx}" y="${Y.start}" text-anchor="middle" dominant-baseline="central" fill="${col}" font-size="9" font-family="monospace" font-weight="bold" letter-spacing="1">${label}</text>`);
  }

  for (const failed of c.earlierFailedPasses || []) {
    if (!failed.from || !failed.to) continue;
    const from = pXY(failed.from, side);
    const to = nudgedXY(failed.to, side, [failed.from]);
    s.push(`<g data-chain-context="earlier-failed-pass" opacity=".55">` +
      gLine(from.x, from.y, to.x, to.y, CLR, 'blocked', .5, c.isCA, 'neutral') +
      playerNode(from.x, from.y, failed.from, col) +
      duelNode(to.x, to.y, col, defCol, failed.outcome, failed.to, failed.defender) +
      `</g>`);
  }

  const DR = 14; // duel node radius for edge offsets
  function edgePt(from, to, r) {
    const dx=to.x-from.x, dy=to.y-from.y, d=Math.hypot(dx,dy);
    if (d<1) return from;
    return { x:from.x+dx/d*r, y:from.y+dy/d*r };
  }

  let mxy;
  const pbOnly = !c.sP && !c.mP && !!(c.pbP || c.rP);
  const shotOnly = !c.sP && !c.mP && !c.pbP && !c.rP && !!c.shP;
  if (shotOnly) {
    mxy = pXY(c.shP, side);
  } else if (c.isLongBall || pbOnly) {
    // A long ball skips the midfield stage entirely (LB/RB delivers straight into the
    // box) — there's no start pass or mid duel to draw, just the passer, who becomes
    // the hub the PB stage below connects from.
    mxy = c.pbP ? pXY(c.pbP, side) : { x:MX, y:Y.start };
    s.push(playerNode(mxy.x, mxy.y, c.pbP, col, true));
  } else {
    const sxy = c.sP ? pXY(c.sP, side) : { x:MX, y:Y.start };
    mxy = c.mP ? nudgedXY(c.mP, side, [c.sP, c.rP || c.pbP]) : { x:MX, y:Y.mid };

    // ── Start pass line ─────────────────────────────────────────────────────────
    const sDep = edgePt(sxy, mxy, 12);
    const mArr = edgePt(mxy, sxy, DR);
    s.push(gLine(sDep.x, sDep.y, mArr.x, mArr.y, col, c.sQ ? qLabel(c.sQ) : null, .5, c.isCA, side));
    if (c.sPassH === 'High') {
      const mx=sDep.x+(mArr.x-sDep.x)*.65, my=sDep.y+(mArr.y-sDep.y)*.65;
      s.push(`<rect x="${mx-11}" y="${my-7}" width="22" height="14" rx="2" fill="#030a14" opacity=".9"/>`);
      s.push(`<text x="${mx}" y="${my}" text-anchor="middle" dominant-baseline="central" fill="#d4a850" font-size="9" font-family="monospace" opacity=".9">high</text>`);
    }

    // ── Start passer node ───────────────────────────────────────────────────────
    s.push(playerNode(sxy.x, sxy.y, c.sP, col, true));

    // ── Mid duel ────────────────────────────────────────────────────────────────
    s.push(duelNode(mxy.x, mxy.y, col, defCol, c.midOut, c.mP, c.mDefP));

    if (c.midOut !== 'advanced') {
      return wrap();
    }
  }

  // A long shot taken straight off the midfield duel has no Penalty Box phase at all —
  // skip the PB pass/duel drawing and go straight from the mid duel to the shot.
  let rxy;
  if (shotOnly || c.directShot) {
    rxy = mxy;
  } else {
    // ── PB pass ───────────────────────────────────────────────────────────────
    rxy = c.rP ? nudgedXY(c.rP, side, [c.pbP || c.mP, c.shP]) : { x:MX, y:Y.pb };
    const pbPasser = c.pbP ? pXY(c.pbP, side) : mxy;

    const pbDep = edgePt(pbPasser, rxy, DR);
    const pbArr = edgePt(rxy, pbPasser, DR);
    s.push(gLine(pbDep.x, pbDep.y, pbArr.x, pbArr.y, col, c.pbQ ? qLabel(c.pbQ) : null, .5, c.isCA, side));
    if (c.pbPassH === 'High') {
      const mx=pbDep.x+(pbArr.x-pbDep.x)*.65, my=pbDep.y+(pbArr.y-pbDep.y)*.65;
      s.push(`<rect x="${mx-11}" y="${my-7}" width="22" height="14" rx="2" fill="#030a14" opacity=".9"/>`);
      s.push(`<text x="${mx}" y="${my}" text-anchor="middle" dominant-baseline="central" fill="#d4a850" font-size="9" font-family="monospace" opacity=".9">high</text>`);
    }

    // ── PB duel / GK intercept ──────────────────────────────────────────────────
    if (c.pbOut === 'int') {
      const intY = side === 'home' ? O_GK : P_GK;
      const ixy  = { x:MX, y:intY };
      s.push(gLine(pbArr.x, pbArr.y, ixy.x, ixy.y, '#d4a850', 'int', .5, c.isCA, 'intercept'));
      s.push(`<circle cx="${ixy.x}" cy="${ixy.y}" r="10" fill="#d4a850" opacity=".3"/>`);
      s.push(`<text x="${ixy.x}" y="${ixy.y}" text-anchor="middle" dominant-baseline="central" fill="#d4a850" font-size="9" font-family="monospace" font-weight="bold">GK</text>`);
    } else {
      s.push(duelNode(rxy.x, rxy.y, col, defCol, c.pbOut === 'attempt' ? 'WON' : 'cleared', c.rP, c.pbDefP));
    }

    if (c.pbRes !== 'adv') {
      return wrap();
    }
  }

  // ── Shot ────────────────────────────────────────────────────────────────────
  // Penalties are taken from the spot, not wherever the box duel happened — route
  // the shot from the fixed penalty mark instead of the normal receiver position.
  const gy   = side === 'home' ? PY.goal : AY.goal;
  const gkxy = { x:MX, y:gy };
  const shxy = c.isPenalty ? { x:MX, y: side === 'home' ? PST : PSB }
             : c.isLongShot && c.shP ? pXY(c.shP, side) : rxy;

  const shCol = c.gkRes === 'goal' ? GOLD : c.gkRes === 'save' ? '#999' : c.gkRes === 'miss' ? '#d4954a' : col;

  if (c.isPenalty) {
    // Dashed connector from the box duel (where the foul happened) to the penalty spot —
    // this is a restart, not continuous play, same visual language as the CA dashing.
    s.push(gLine(rxy.x, rxy.y, shxy.x, shxy.y, '#d4a850', null, .5, true, 'intercept'));
    s.push(`<circle cx="${shxy.x}" cy="${shxy.y}" r="9" fill="none" stroke="${shCol}" stroke-width="1.5" opacity=".6"/>`);
    s.push(`<circle cx="${shxy.x}" cy="${shxy.y}" r="2.5" fill="${shCol}" opacity=".9"/>`);
    s.push(`<rect x="${shxy.x-13}" y="${shxy.y+12}" width="26" height="13" rx="2" fill="#030a14" opacity=".9"/>`);
    s.push(`<text x="${shxy.x}" y="${shxy.y+18}" text-anchor="middle" dominant-baseline="central" fill="${shCol}" font-size="8" font-family="monospace" font-weight="bold">PK</text>`);
  }

  const shDep = edgePt(shxy, gkxy, DR);
  const shArr = edgePt(gkxy, shxy, 17);
  const shotMarker = c.gkRes === 'goal' ? 'goal'
    : ['save','miss'].includes(c.gkRes) ? 'neutral' : side;
  s.push(gLine(shDep.x, shDep.y, shArr.x, shArr.y, shCol,
    c.shotQ ? qLabel(c.shotQ) : null, .5, c.isCA, shotMarker));

  // GK node
  if (c.gkRes === 'goal') {
    s.push(`<circle cx="${gkxy.x}" cy="${gkxy.y}" r="16" fill="${GOLD}" opacity=".35"/>`);
    s.push(`<text x="${gkxy.x}" y="${gkxy.y}" text-anchor="middle" dominant-baseline="central" fill="${GOLD}" font-size="14">⚽</text>`);
  } else {
    s.push(`<circle cx="${gkxy.x}" cy="${gkxy.y}" r="12" fill="#060d18" stroke="${shCol}" stroke-width="1.5" opacity=".8"/>`);
    s.push(`<text x="${gkxy.x}" y="${gkxy.y}" text-anchor="middle" dominant-baseline="central" fill="${shCol}" font-size="8" font-family="monospace" font-weight="bold">GK</text>`);
  }

  return wrap();
}

function renderPossessionHighlight(opp) {
  const paths = getPossessionPaths(opp);
  const paired = paths.length > 1;
  return paths.map(path => renderHighlightChain(path, paired)).join('');
}

// ─────────────────────────────────────────────────────────────────────────────
// MINI CHAIN  — small inline SVG showing chain status
// ─────────────────────────────────────────────────────────────────────────────
function renderMiniChain(opp) {
  const c   = stepsToChain(opp);
  const chainSide = c.isCA ? (opp.teamSide === 'home' ? 'away' : 'home') : opp.teamSide;
  const col = chainSide === 'home' ? HC : AC;
  const D=4, W=78, H=14;
  const mOk = c.midOut === 'advanced';
  const pbOk = c.pbReached;
  const aOk  = c.pbOut === 'attempt';
  const isInt= c.pbOut === 'int';
  const goal = c.gkRes === 'goal', save = c.gkRes === 'save', miss = c.gkRes === 'miss';
  const dash = c.isCA ? ' stroke-dasharray="2,2"' : '';

  const mC  = mOk  ? col : CLR;
  const pbC = isInt ? '#d4a850' : (pbOk && aOk) ? col : pbOk ? CLR : '#1a2540';
  const aC  = aOk && goal ? GOLD : aOk && save ? '#888' : aOk && miss ? '#d4954a' : aOk ? col : '#1a2540';

  const s = [`<svg width="${W}" height="${H}" style="flex-shrink:0;display:block">`];
  // connector lines
  s.push(`<line x1="12" y1="7" x2="26" y2="7" stroke="${col}" stroke-width="1" opacity=".5"${dash}/>`);
  if (mOk) s.push(`<line x1="30" y1="7" x2="46" y2="7" stroke="${col}" stroke-width="1" opacity=".5"${dash}/>`);
  if (pbOk && aOk) s.push(`<line x1="50" y1="7" x2="66" y2="7" stroke="${col}" stroke-width="1" opacity=".5"${dash}/>`);
  // dots
  s.push(`<circle cx="8"  cy="7" r="${D}" fill="${col}" opacity=".9"/>`);
  s.push(`<circle cx="28" cy="7" r="${D}" fill="${mC}"  opacity=".9"/>`);
  if (pbOk) s.push(`<circle cx="48" cy="7" r="${D}" fill="${pbC}" opacity=".9"/>`);
  if (aOk)  s.push(`<circle cx="68" cy="7" r="${D}" fill="${aC}"  opacity=".9"/>`);
  if (goal) s.push(`<text x="68" y="8" text-anchor="middle" dominant-baseline="central" font-size="9" fill="${GOLD}">⚽</text>`);
  s.push('</svg>');
  return s.join('');
}

// ─────────────────────────────────────────────────────────────────────────────
// PASS SUMMARY overlay
// ─────────────────────────────────────────────────────────────────────────────
function buildPassSummary(opp) {
  if (!opp) return '';
  const qColor = q => tierColor(qualityLabel(q)); // qualityLabel() comes from parser.js

  const nameTag = (name, pos) => name
    ? `${escapeHtml(name.split(' ').pop())} <span class="ps-pos">[${escapeHtml(pos)||'?'}]</span>`
    : escapeHtml(pos)||'?';

  let html = `<div class="ps-title"><span>Chain detail</span></div>`;
  let totalRows = 0;
  getPossessionPaths(opp).forEach(path => {
    const c = summarizePath(path);
    const col = path.side === 'home' ? HC : AC;
    const team = path.side === 'home' ? _match?.meta?.homeTeam : _match?.meta?.awayTeam;
    let startPassNumber = 0;
    const rows = (path.steps || [])
      .filter(step => ['START_PASS', 'PB_PASS', 'SP_PASS', 'FK_PASS'].includes(step.stepType))
      .map(step => {
        if (step.stepType === 'START_PASS') startPassNumber += 1;
        const type = step.stepType === 'START_PASS'
          ? (startPassNumber === 1 ? 'Start' : 'Recovery')
          : step.stepType === 'PB_PASS' ? (c.isLongBall ? 'Long Ball' : 'PB Action')
          : step.stepType === 'SP_PASS' ? 'Corner' : 'Free Kick';
        return {
          from: nameTag(step.from?.name, step.from?.position),
          to: nameTag(step.to?.name, step.to?.position),
          type,
          q: step.values?.pass?.value ?? null,
        };
      });
    if (c.shotQ) rows.push({
      from: nameTag(c.shName, c.shP), to: nameTag(c.gkName, 'GK'),
      type: c.directShot ? 'Mid Action' : 'PB Action', q: c.shotQ,
    });
    if (!rows.length) return;
    totalRows += rows.length;
    const label = path.kind === 'counterattack' ? 'Counter path' : 'Starting path';
    html += `<div class="ps-team" style="color:${col};border-color:${col}44">${escapeHtml(label)} · ${escapeHtml(team || path.side)}</div>`;
    rows.forEach(r => {
      const qc = r.q ? qColor(r.q) : '#8a9ab0';
      html += `<div class="ps-row">
        <span class="ps-route" style="color:${col}">${r.from} → ${r.to}</span>
        <span style="font-size:11px;color:#8a9ab0">${r.type}</span>
        ${r.q ? `<span class="ps-q" style="color:${qc}">${escapeHtml(r.q)}</span>` : ''}
      </div>`;
    });
  });
  return totalRows ? html : '';
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP DETAIL HTML  (expand on row click)
// ─────────────────────────────────────────────────────────────────────────────
const STEP_TYPE_CSS = {
  // PB_PASS and DRIB (the action taken after winning the Mid Duel) share MID_DUEL's color
  // to visually group that stage, even though their labels are now concrete (PASS/DRIBBLE).
  START_PASS:'stype-start', MID_DUEL:'stype-mid', DRIB:'stype-mid',
  PB_PASS:'stype-mid',      PB_DUEL:'stype-pbduel', SHOT:'stype-shot',
  SP_PASS:'stype-sp',       SP_DUEL:'stype-spduel', FK_SHOT:'stype-fk',
  FK_PASS:'stype-fk',       FK_DUEL:'stype-fkduel',
};
// Labeled by what actually happened (SHOT/PASS/DRIBBLE/CORNER), not by an artificial stage
// name — the preceding duel row already establishes the stage, so this stays concrete.
const STEP_TYPE_LBL = {
  START_PASS:'START', MID_DUEL:'MID DUEL', DRIB:'DRIBBLE',
  PB_PASS:'PASS', PB_DUEL:'PB DUEL', SHOT:'SHOT',
  SP_PASS:'CORNER', SP_DUEL:'CORNER DUEL', FK_SHOT:'FK SHOT',
  FK_PASS:'FREE KICK', FK_DUEL:'FK DUEL',
};
const OUT_CSS = {
  GOAL:'ob-goal', POST:'ob-post', SAVED:'ob-saved', FUMBLED:'ob-fumbled', MISSED:'ob-post',
  GK_INTERCEPT:'ob-intercept', BLOCKED:'ob-blocked', SHOT_BLOCKED:'ob-blocked', CORNER:'ob-corner',
  FOUL:'ob-foul', CLEARED:'ob-cleared', POSSESSION:'ob-won', WON:'ob-won', FREE_KICK:'ob-fk',
  OFFSIDE:'ob-foul',
};
const OUT_LBL = {
  GOAL:'GOAL', POST:'post', SAVED:'saved', FUMBLED:'fumbled', MISSED:'missed wide',
  GK_INTERCEPT:'intercept', BLOCKED:'blocked', SHOT_BLOCKED:'shot blocked', CORNER:'corner',
  FOUL:'foul', CLEARED:'cleared', POSSESSION:'won', WON:'won', FREE_KICK:'free kick',
  OFFSIDE:'offside',
};

function outcomeLabel(outcome, missType = null) {
  if (outcome === 'MISSED') {
    if (missType === 'narrow') return 'missed narrowly';
    if (missType === 'wide') return 'missed wide';
    return 'missed';
  }
  return OUT_LBL[outcome] || outcome || '';
}

function lv(label, qvObj) {
  // lv('Pass', {value:75, label:'superb'}) → "Pass: 75 superb", as a fixed-width slot so
  // the same stat position (e.g. Ast after Rec) lands at the same X on every row, instead
  // of drifting based on how long the preceding stat's quality word happened to be.
  // A quality value of exactly 0 is legitimate (the "awful" tier bottoms out at 0, not
  // 1), so it must be treated as present — only null/undefined means "no value here".
  if (qvObj?.value == null) return null;
  const color = tierColor(qvObj.label);
  return `<span class="val-item"><span class="val-lbl">${escapeHtml(label)}:</span><span class="val-num" style="color:${color}">${escapeHtml(qvObj.value)}</span><span class="val-word">${escapeHtml(qvObj.label||'')}</span></span>`;
}
// ── Player status (injury/tiredness) ─────────────────────────────────────────────────
// Resolved from tacticalEvents at render time: walk events up to a given minute, tracking
// the most recent injury/tiredness onset per player. HALF_TIME clears tiredness (the
// break resets fitness reporting) but an injury persists across it — a knock does not
// heal at half-time. (Injury persistence adopted from upstream 0.2.6.)
// nm() calls this for every player shown in the step table — a step with two players
// (most of them) calls it twice, so a match with many opportunities repeats the same
// from-the-start walk over tacticalEvents dozens of times over. Cache by player+minute;
// _statusCache is cleared in render() whenever a new match's tacticalEvents are loaded,
// since a stale entry could otherwise coincidentally match a same-named player at the
// same minute in a different match.
let _statusCache = new Map();
function playerStatusAt(events, playerName, minute) {
  const key = playerName + '|' + minute;
  if (_statusCache.has(key)) return _statusCache.get(key);
  let injury = null, tiredness = null;
  for (const ev of events) {
    if (ev.minute != null && ev.minute > minute) break;
    if (ev.type === 'HALF_TIME' || ev.type === 'EXTRA_TIME_BREAK') {
      tiredness = null;
      continue;
    }
    if (ev.player?.name !== playerName) continue;
    if (ev.type === 'INJURY')    injury    = ev.severity;
    if (ev.type === 'TIREDNESS') tiredness = ev.level;
  }
  const result = { injury, tiredness };
  _statusCache.set(key, result);
  return result;
}
// Numeric penalties are the manual's stated fixed values (Tiredness: 5%/20% skill
// penalty at the tired/very-tired thresholds; Injuries: light injury is -1 to all
// skills and -10% to CO) — the manual doesn't give an exact per-minute accumulation
// formula for tiredness in between, so this shows the two documented thresholds rather
// than inventing an interpolated number.
function statusDetail(injury, tiredness) {
  if (injury === 'SEVERE')        return ' 🚑';
  if (injury === 'LIGHT')         return ' 🩹<span class="p-status-pct">-1/-10%CO</span>';
  if (injury === 'UNKNOWN')       return ' 🩹'; // unrecognized qualifier — no invented numeric penalty
  if (tiredness === 'VERY_TIRED') return ' 😴<span class="p-status-pct">-20%</span>';
  if (tiredness === 'TIRED')      return ' 🫩<span class="p-status-pct">-5%</span>';
  return '';
}

function nm(p, minute) {
  if (!p?.name) return '–';
  let status = '';
  if (minute != null && _statusEvents) {
    const st = playerStatusAt(_statusEvents, p.name, minute);
    status = statusDetail(st.injury, st.tiredness);
  }
  return `<span class="p-nm">${escapeHtml(p.name.split(' ').pop())}</span> <span class="p-pos">[${escapeHtml(p.position)||'?'}]</span>${status}`;
}

function renderStepDetail(opp) {
  const rows = opp.steps.map(s => {
    const v   = s.values || {};
    const cls = STEP_TYPE_CSS[s.stepType] || 'stype-mid';
    const lbl = s.isPenalty ? 'PENALTY' : (STEP_TYPE_LBL[s.stepType] || s.stepType);
    const oc  = OUT_CSS[s.outcome]  || 'ob-won';
    const ol  = outcomeLabel(s.outcome, s.missType);
    const caCls = s.isCA ? ' ca-step' : '';

    let players = '';
    let vals    = '';
    switch (s.stepType) {
      case 'START_PASS': case 'PB_PASS': case 'SP_PASS': case 'FK_PASS':
        players = `${nm(s.from, opp.minute)} <span class="p-arr">→</span> ${nm(s.to, opp.minute)}`;
        vals = [
          lv('Pass', v.pass),
          s.passHeight==='high' ? '<span class="flag-hi">high</span>' : null,
          (s.passType && s.passType!=='normal') ? `<span class="flag-pt">${escapeHtml(s.passType)}</span>` : null,
          s.passerUnderPressure ? '<span class="flag-warn">rushed</span>' : null,
        ].filter(Boolean).join(' ');
        break;
      case 'MID_DUEL': case 'PB_DUEL': case 'SP_DUEL': case 'FK_DUEL':
        players = `${nm(s.attacker, opp.minute)} <span class="p-vs">vs</span> ${nm(s.defender, opp.minute)}`;
        vals = [
          lv('Rec',  v.reception),
          lv('Ast',  v.assistance),
          lv('Tack', v.tackle),
          s.fouler     ? `<span class="flag-foul">foul ${escapeHtml(s.fouler.name?.split(' ').pop())}</span>` : null,
          s.yellowCard ? `<span class="flag-yc">YC ${escapeHtml(s.yellowCard.name?.split(' ').pop())}</span>` : null,
        ].filter(Boolean).join('  ');
        break;
      case 'DRIB':
        players = `${nm(s.dribbler, opp.minute)} <span class="p-vs">dribbles</span> ${nm(s.defender, opp.minute)}`;
        vals = [
          lv('Rec',  v.reception),
          lv('Ast',  v.assistance),
          lv('Tack', v.tackle),
        ].filter(Boolean).join('  ');
        break;
      case 'SHOT': case 'FK_SHOT':
        players = `${nm(s.shooter, opp.minute)} <span class="p-vs">vs</span> ${nm(s.gk, opp.minute)}`;
        vals = [
          // These describe the shot itself (type/angle/situation), so they come before
          // Sh/Sa — trailing after Sa read as if they described the save instead.
          (s.shotType && s.shotType !== 'goal') ? `<span class="flag-pt">${escapeHtml(s.shotType)}</span>` : null,
          s.shotAngle  ? `<span class="${s.shotAngle === 'good' ? 'flag-pt' : 'flag-warn'}">${escapeHtml(s.shotAngle)} angle</span>` : null,
          s.oneOnOne   ? '<span class="flag-warn">1v1</span>'        : null,
          s.isLongShot ? '<span class="flag-pt">long</span>'         : null,
          lv('Sh', v.shot),
          lv('Sa', v.gkSave),
        ].filter(Boolean).join('  ');
        break;
    }

    return `<tr class="step-tr${caCls}">
      <td><span class="stype ${cls}">${escapeHtml(lbl)}</span></td>
      <td style="padding-left:6px">${players}</td>
      <td style="padding-left:8px">${vals}</td>
      <td style="text-align:right;white-space:nowrap">${ol?`<span class="out-badge ${oc}">${escapeHtml(ol)}</span>`:''}</td>
    </tr>`;
  });
  return `<table class="step-table">${rows.join('')}</table>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// TACTICAL EVENTS  — substitutions, position/mentality/style changes, half time
// ─────────────────────────────────────────────────────────────────────────────
const TACTICAL_KINDS = new Set([
  'SUBSTITUTION','POSITION_CHANGE','MENTALITY_CHANGE','STYLE_CHANGE',
  'PREFERRED_SIDE_CHANGE','ISOLATE','HALF_TIME','EXTRA_TIME_BREAK',
]);

function lastName(p) { return escapeHtml(p?.name?.split(' ').pop()) || '?'; }

// Mentality and Style orders directly shift a team's opportunity volume (manual: Very
// Attacking +20%, Short Passes -2 opportunities, etc.) — comparing the opportunity rate
// and shot conversion in a window before vs. after the change is a cheap way to see
// whether the order actually moved anything, rather than just logging that it happened.
const TACTICAL_IMPACT_WINDOW = 15; // minutes each side
function tacticalImpact(ev) {
  if (!ev.teamSide || ev.minute == null || !_match?.opportunities) return null;
  const lo = Math.max(0, ev.minute - TACTICAL_IMPACT_WINDOW);
  const hi = Math.min(90, ev.minute + TACTICAL_IMPACT_WINDOW);
  const beforeMins = ev.minute - lo, afterMins = hi - ev.minute;
  if (beforeMins < 3 || afterMins < 3) return null; // too close to kickoff/final whistle to mean anything

  const of = (fromMin, toMin) => _match.opportunities.filter(o =>
    o.teamSide === ev.teamSide && o.minute >= fromMin && o.minute < toMin);
  const before = of(lo, ev.minute), after = of(ev.minute, hi);
  const rate = (arr, mins) => (arr.length / mins * TACTICAL_IMPACT_WINDOW).toFixed(1);
  const shotPct = arr => arr.length ? Math.round(arr.filter(o => o.hasShot).length / arr.length * 100) : null;

  return {
    beforeRate: rate(before, beforeMins), afterRate: rate(after, afterMins),
    beforeShotPct: shotPct(before), afterShotPct: shotPct(after),
  };
}

function impactTag(ev) {
  const imp = tacticalImpact(ev);
  if (!imp) return '';
  return ` <span class="tac-impact">opp/15m ${imp.beforeRate}→${imp.afterRate} · shots ${imp.beforeShotPct??'–'}%→${imp.afterShotPct??'–'}%</span>`;
}

function renderTacticalRow(ev) {
  if (ev.type === 'HALF_TIME') return `<div class="tac-half">— HALF TIME —</div>`;
  if (ev.type === 'EXTRA_TIME_BREAK') {
    const label = ev.period === 'halfway' ? 'END OF FIRST EXTRA TIME' : 'EXTRA TIME';
    return `<div class="tac-half">— ${label} —</div>`;
  }

  // ISOLATE carries issuingTeam instead of team, so parseMatch never resolves its teamSide.
  let side = ev.teamSide;
  if (!side && ev.issuingTeam && _match?.meta) {
    side = ev.issuingTeam === _match.meta.homeTeam ? 'home'
         : ev.issuingTeam === _match.meta.awayTeam ? 'away' : null;
  }
  const col = side === 'home' ? HC : side === 'away' ? AC : '#8a9ab0';
  let icon = '•', text = '';
  switch (ev.type) {
    case 'SUBSTITUTION':
      icon = '⇄';
      text = `${lastName(ev.playerOut)} <span class="p-arr">→</span> ${lastName(ev.playerIn)} <span class="p-pos">[${escapeHtml(ev.playerIn?.position)||'?'}]</span>`;
      break;
    case 'POSITION_CHANGE':
      icon = '↕';
      text = `${lastName(ev.player)} <span class="p-pos">[${escapeHtml(ev.player?.position)||'?'}]</span> <span class="p-arr">→</span> <span class="p-pos">[${escapeHtml(ev.toPosition)}]</span>`;
      break;
    case 'MENTALITY_CHANGE':
      icon = '⚙';
      text = `Mentality <span class="p-arr">→</span> ${escapeHtml(ev.mentality)}${impactTag(ev)}`;
      break;
    case 'STYLE_CHANGE':
      icon = '⚙';
      text = `Middle order <span class="p-arr">→</span> ${escapeHtml(ev.style)}${impactTag(ev)}`;
      break;
    case 'PREFERRED_SIDE_CHANGE':
      icon = '⚙';
      text = `Preferred side <span class="p-arr">→</span> ${escapeHtml(ev.preferredSide)}${impactTag(ev)}`;
      break;
    case 'ISOLATE':
      icon = '🎯';
      text = `Isolate ${lastName(ev.target)} <span class="p-pos">[${escapeHtml(ev.target?.position)||'?'}]</span>`;
      break;
  }
  return `<div class="tac-row" style="border-left-color:${col}">
    <span class="tac-min">${ev.minute!=null ? ev.minute+"'" : ''}</span>
    <span class="tac-icon" style="color:${col}">${icon}</span>
    <span class="tac-text">${text}</span>
  </div>`;
}

function buildTimeline(match) {
  const items = [];
  // idx always indexes into the full, unfiltered match.opportunities array — hover/click
  // handlers elsewhere resolve rows via that original index, so filtering must never
  // renumber it.
  (match.opportunities || []).forEach((opp, idx) => {
    if (_teamFilter !== 'both' && opp.teamSide !== _teamFilter) return;
    items.push({ kind:'opp', minute: opp.minute ?? 0, opp, idx });
  });
  (match.tacticalEvents || []).filter(ev => TACTICAL_KINDS.has(ev.type))
    .filter(ev => _teamFilter === 'both' || !ev.teamSide || ev.teamSide === _teamFilter)
    .forEach(ev => items.push({ kind:'tactical', minute: ev.minute ?? 0, ev }));
  // Tactical events for a minute are shown just before that minute's opportunities.
  items.sort((a, b) => (a.minute - b.minute) || (a.kind === 'tactical' ? -1 : 1));
  return items;
}

// ─────────────────────────────────────────────────────────────────────────────
// MATCH TIMELINE  — horizontal regulation/extra-time summary above the opportunity list
// (adopted from upstream 0.2.6, rebuilt on our pin/hover model + accessibility)
// ─────────────────────────────────────────────────────────────────────────────
const TL_W = 1000, TL_H = 60, TL_PAD = 16, TL_AXIS_Y = 30;
// FinalWhistle's narrative only ever emits a plain integer minute — the parser has no
// stoppage-time token, so regulation markers clamp into 0–90 and observed extra-time
// opportunities expand the scale to 120 (see presentation.clampMinute/timelineScaleMax). If the
// parser ever starts exposing stoppage minutes, the clamp is the one spot to revisit.
function tlX(fraction) { return TL_PAD + fraction * (TL_W - TL_PAD * 2); }

// Half-time score, read straight off already-annotated opportunities (opp.scoreAfter is
// the running score from annotateScores) — not re-derived from raw narrative. Only shown
// once a HALF_TIME tactical event has actually been seen, so a match that hasn't reached
// the break doesn't get a premature/misleading score label.
function htScoreLabel(match) {
  const hadHalfTime = (match.tacticalEvents || []).some(ev => ev.type === 'HALF_TIME');
  if (!hadHalfTime) return null;
  const firstHalf = (match.opportunities || []).filter(o => o.minute != null && o.minute <= 45);
  const score = firstHalf.length ? firstHalf[firstHalf.length - 1].scoreAfter : { home: 0, away: 0 };
  return score ? `HT ${score.home}–${score.away}` : null;
}

// Multiple opportunities can land within a few minutes (or the same minute) of each
// other — stagger their Y position in small deterministic steps so markers stay
// individually clickable instead of stacking exactly on top of one another. Simple
// proximity clustering by X order, alternating above/below the axis.
function tlAssignLanes(markers, axisY, laneGap, laneStep) {
  const sorted = [...markers].sort((a, b) => a.x - b.x);
  let clusterX = -Infinity, lane = 0;
  sorted.forEach(m => {
    lane = (m.x - clusterX > laneGap) ? 0 : lane + 1;
    clusterX = m.x;
    m.y = axisY + (lane === 0 ? 0 : (lane % 2 === 1 ? 1 : -1) * Math.ceil(lane / 2) * laneStep);
  });
  return markers;
}

function timelineMarkerGeometry(width, pad) {
  if (!_match?.opportunities?.length) return [];
  const usable = width - pad * 2;
  return buildTimelineMarkers(_match.opportunities, _teamFilter).map(marker => ({
    ...marker,
    x: pad + marker.fraction * usable,
    col: marker.teamSide === 'home' ? HC : AC,
    r: marker.hasGoal ? 7 : marker.hasShot ? 4 : 3,
  }));
}

function timelineMarkerTip(marker) {
  const opp = _match?.opportunities?.[marker.idx];
  const outLbl = outcomeLabel(opp?.finalOutcome, opp?.finalMissType).toUpperCase();
  const teamName = marker.teamSide === 'home'
    ? (_match?.meta?.homeTeam || 'Home') : (_match?.meta?.awayTeam || 'Away');
  return `${marker.minute}' · ${truncateDisplay(teamName, 40)} · ${outLbl}`;
}

function renderMatchTimeline() {
  const markers = tlAssignLanes(timelineMarkerGeometry(TL_W, TL_PAD), TL_AXIS_Y, 20, 7);
  const scaleMax = timelineScaleMax(_match?.opportunities);
  const s = [];
  s.push(`<line x1="${TL_PAD}" y1="${TL_AXIS_Y}" x2="${TL_W - TL_PAD}" y2="${TL_AXIS_Y}" stroke="#1e2c47" stroke-width="2"/>`);

  // Half-time divider
  const htX = tlX(45 / scaleMax);
  s.push(`<line x1="${htX}" y1="6" x2="${htX}" y2="${TL_H - 10}" stroke="#3a4a6a" stroke-width="1.5" stroke-dasharray="3,3"/>`);
  const ht = htScoreLabel(_match);
  if (ht) s.push(`<text x="${htX}" y="10" text-anchor="middle" font-size="9" fill="#8a9ab0" font-family="monospace">${escapeHtml(ht)}</text>`);

  // Minute labels
  s.push(`<text x="${TL_PAD}" y="${TL_H - 2}" text-anchor="start" font-size="10" fill="#5a6f8c" font-family="monospace">0'</text>`);
  s.push(`<text x="${htX}" y="${TL_H - 2}" text-anchor="middle" font-size="10" fill="#5a6f8c" font-family="monospace">45'</text>`);
  if (scaleMax > 90) {
    const regulationX = tlX(90 / scaleMax);
    const extraHalfX = tlX(105 / scaleMax);
    s.push(`<line x1="${regulationX}" y1="6" x2="${regulationX}" y2="${TL_H - 10}" stroke="#6f82a0" stroke-width="1.5" stroke-dasharray="3,3"/>`);
    s.push(`<line x1="${extraHalfX}" y1="10" x2="${extraHalfX}" y2="${TL_H - 10}" stroke="#3a4a6a" stroke-width="1" stroke-dasharray="2,3"/>`);
    s.push(`<text x="${regulationX}" y="${TL_H - 2}" text-anchor="middle" font-size="10" fill="#5a6f8c" font-family="monospace">90'</text>`);
    s.push(`<text x="${extraHalfX}" y="${TL_H - 2}" text-anchor="middle" font-size="10" fill="#5a6f8c" font-family="monospace">105'</text>`);
  }
  s.push(`<text x="${TL_W - TL_PAD}" y="${TL_H - 2}" text-anchor="end" font-size="10" fill="#5a6f8c" font-family="monospace">${scaleMax}'</text>`);

  // Markers — plain markers first, goals last, so a goal always paints on top of a
  // same-minute non-goal marker instead of risking being hidden underneath it.
  const plain = markers.filter(m => !m.hasGoal);
  const goals = markers.filter(m => m.hasGoal);
  [...plain, ...goals].forEach(m => {
    const fill = m.hasGoal ? GOLD : m.col;
    const tip = timelineMarkerTip(m);
    // Goals get a pulsing halo plus a ⚽ glyph on the dot itself — size/color alone reads
    // as "just a bigger dot" in a dense timeline; the ball is unmistakable at a glance.
    const glow = m.hasGoal
      ? `<circle class="tl-goal-glow" cx="${m.x}" cy="${m.y}" r="${m.r + 5}" fill="${GOLD}" opacity=".3"/>` : '';
    const ring = m.setPiece
      ? `<circle cx="${m.x}" cy="${m.y}" r="${m.r + 2.5}" fill="none" stroke="${fill}" stroke-width="1" opacity=".45"/>` : '';
    const ballGlyph = m.hasGoal
      ? `<text x="${m.x}" y="${m.y}" text-anchor="middle" dominant-baseline="central" font-size="${m.r + 3}">⚽</text>` : '';
    // A transparent oversized circle enlarges the click/hover target beyond the visible
    // dot; role/tabindex/aria-label make each marker keyboard-reachable like a row.
    s.push(`<g class="tl-marker${m.hasGoal ? ' tl-goal' : ''}" data-idx="${m.idx}" role="button" tabindex="0" aria-label="${escapeHtml(tip)}">
      ${glow}${ring}
      <circle cx="${m.x}" cy="${m.y}" r="${m.r + 5}" fill="transparent"/>
      <circle class="tl-dot" cx="${m.x}" cy="${m.y}" r="${m.r}" fill="${fill}" opacity=".9"/>
      ${ballGlyph}
      <title>${escapeHtml(tip)}</title>
    </g>`);
  });

  return `<svg viewBox="0 0 ${TL_W} ${TL_H}" preserveAspectRatio="none" class="timeline-svg" role="group" aria-label="Match timeline">${s.join('')}</svg>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// OPPORTUNITY LIST RENDERING
// ─────────────────────────────────────────────────────────────────────────────
const OUT_COL = {
  GOAL: GOLD, POST:'#d4954a', SAVED:'#999', FUMBLED:'#e0895a', MISSED:'#d4954a',
  GK_INTERCEPT:'#d4a850', BLOCKED:'#8a6acd', SHOT_BLOCKED:'#8a6acd', CORNER:'#4a8acd',
  FOUL:'#c8902a', OFFSIDE:'#c8902a', CLEARED:'#8a9ab0', POSSESSION:'#8a9ab0', WON:'#8a9ab0',
};

function renderOppList(match) {
  const items = buildTimeline(match);
  let html = '';
  items.forEach(item => {
    if (item.kind === 'tactical') { html += renderTacticalRow(item.ev); return; }

    const { opp, idx } = item;
    const isHome = opp.teamSide === 'home';
    const col    = isHome ? HC : AC;
    const isGoal = opp.hasGoal;
    const startCls = opp.isLongBall          ? 'st-long'
                   : opp.startType === 'GK'  ? 'st-gk'
                   : opp.startType === 'MID' ? 'st-mid'
                   : opp.isCounterAttack     ? 'st-ca'
                   : 'st-def';
    const startLbl = opp.isLongBall ? 'LONG' : (opp.startType || '?');

    const outCol = OUT_COL[opp.finalOutcome] || '#8a9ab0';
    const isPenalty = opp.steps.some(s => s.isPenalty);
    const outLbl = outcomeLabel(opp.finalOutcome, opp.finalMissType) + (isPenalty ? ' (pen)' : '');

    const pinned = idx === _pinnedIdx;
    const expanded = pinned && $(`steps-${idx}`)?.classList.contains('open');
    html += `<div class="opp-row ${isHome?'home':'away'}${isGoal?' goal-row':''}${pinned?' pinned':''}"
                 data-idx="${idx}" role="button" tabindex="0" aria-pressed="${pinned}" aria-expanded="${expanded}" aria-controls="steps-${idx}">
      <span class="opp-min" style="color:${isGoal?GOLD:col}">${escapeHtml(opp.minute)}'</span>
      ${renderMiniChain(opp)}
      <span class="opp-start ${startCls}">${escapeHtml(startLbl)}</span>
      <span style="font-size:12px;font-weight:600;color:${outCol};min-width:64px">${escapeHtml(outLbl)}</span>
      <span class="opp-score${isGoal?' changed':''}">${escapeHtml(opp.scoreAfter.home)}–${escapeHtml(opp.scoreAfter.away)}</span>
    </div>
    <div class="step-block" id="steps-${idx}">${renderStepDetail(opp)}</div>`;
  });
  return html;
}

// ─────────────────────────────────────────────────────────────────────────────
// STATS PANEL
// ─────────────────────────────────────────────────────────────────────────────
function statBarRow(label, homeDisplay, awayDisplay, hv, av) {
  const tot = hv + av || 1, hpct = Math.round(hv / tot * 100);
  // label/homeDisplay/awayDisplay are sometimes raw cells straight from the site's own
  // stats table (renderGroupedStats) — escape unconditionally rather than trusting every
  // caller to have already sanitized internally-derived text too.
  label = escapeHtml(label); homeDisplay = escapeHtml(homeDisplay); awayDisplay = escapeHtml(awayDisplay);
  return `<div style="margin-bottom:7px">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:2px">
      <span style="font-size:12px;font-weight:700;color:${HC}">${homeDisplay}</span>
      <span style="font-size:12px;color:#8a9ab0;text-transform:uppercase;letter-spacing:1px">${label}</span>
      <span style="font-size:12px;font-weight:700;color:${AC}">${awayDisplay}</span>
    </div>
    <div style="display:flex;height:3px;border-radius:2px;overflow:hidden;background:#0a1525">
      <div style="width:${hpct}%;background:${HC};opacity:.7"></div>
      <div style="flex:1;background:${AC};opacity:.7"></div>
    </div>
  </div>`;
}

// Player Orders (shot types) and Player Orders (pass types) are named, distinct
// mechanics per the manual — e.g. quick/power/heading/lob shot each have their own
// miss/rebound trade-offs, and safe/risky/deflect pass each have their own block-chance
// trade-offs. Aggregating what actually got used tells you if the configured orders are
// firing as expected, not just what the raw pass/shot quality numbers were.
function classifyShotType(s) {
  if (s.isPenalty)  return 'penalty';
  if (s.isLongShot) return 'long shot';
  return (s.shotType || 'normal').toLowerCase();
}
function classifyPassType(s) {
  return (s.passType || 'normal').toLowerCase();
}
function buildTypeCounts(opportunities, stepTypes, classify) {
  const counts = { home: safeDict(), away: safeDict() };
  opportunities.forEach(opp => {
    opp.steps.forEach(s => {
      if (!stepTypes.includes(s.stepType)) return;
      const key = classify(s);
      if (!key) return;
      // Credit the side that actually performed the step — on a counter-attack the
      // opportunity's starting side is the team that just got countered. Same rule
      // the Phases tab already uses.
      const side = s.attackingSide || opp.teamSide;
      if (!counts[side]) return;
      counts[side][key] = (counts[side][key] || 0) + 1;
    });
  });
  return counts;
}
function renderTypeDistribution(title, counts) {
  const keys = [...new Set([...Object.keys(counts.home), ...Object.keys(counts.away)])]
    .sort((a, b) => ((counts.home[b]||0)+(counts.away[b]||0)) - ((counts.home[a]||0)+(counts.away[a]||0)));
  if (!keys.length) return '';
  let html = `<div class="dist-title">${escapeHtml(title)}</div>`;
  keys.forEach(k => {
    const hv = counts.home[k] || 0, av = counts.away[k] || 0;
    html += statBarRow(k, hv, av, hv, av);
  });
  return html;
}
function renderLongBallSummary(opportunities) {
  const home = opportunities.filter(o => o.teamSide === 'home' && o.isLongBall);
  const away = opportunities.filter(o => o.teamSide === 'away' && o.isLongBall);
  if (!home.length && !away.length) return '';
  const shots = arr => arr.filter(o => o.hasShot).length;
  const goals = arr => arr.filter(o => o.hasGoal).length;
  let html = `<div class="dist-title">Long Balls</div>`;
  html += statBarRow('attempted', home.length, away.length, home.length, away.length);
  html += statBarRow('→ shot', shots(home), shots(away), shots(home), shots(away));
  if (goals(home) || goals(away))
    html += statBarRow('→ goal', goals(home), goals(away), goals(home), goals(away));
  return html;
}

// ── Delivery to forwards ─────────────────────────────────────────────────────────
// The site's own "Ball Left/Center/Right" stat is a general zone-of-play tally across
// every player — it doesn't say anything specific about how the FW himself gets fed.
// Built directly instead: every pass step whose receiver plays FW, grouped by the lane
// the pass came FROM (using the same LANE_MAP the pitch view already uses) and by
// whether it was a high or low ball.
// One pass-step list shared by the FW-delivery stats and the assist inference further
// down — upstream 0.3.0 spotted this exact array declared twice in this file (an
// inherited duplication); consolidated to one.
const PASS_STEP_TYPES = ['START_PASS','PB_PASS','SP_PASS','FK_PASS'];
function buildFWDelivery(opportunities) {
  const laneCounts = { home: safeDict(), away: safeDict() };
  const heightCounts = { home: safeDict(), away: safeDict() };
  opportunities.forEach(opp => {
    opp.steps.forEach(s => {
      if (!PASS_STEP_TYPES.includes(s.stepType) || s.to?.position !== 'FW') return;
      // Credit the side that actually made the pass — on a counter-attack the
      // opportunity's starting side is the team that just got countered.
      const side = s.attackingSide || opp.teamSide;
      if (!laneCounts[side]) return;
      const fromLane = lane(s.from?.position);
      laneCounts[side][fromLane] = (laneCounts[side][fromLane] || 0) + 1;
      const h = s.passHeight === 'high' ? 'high' : 'low';
      heightCounts[side][h] = (heightCounts[side][h] || 0) + 1;
    });
  });
  return { laneCounts, heightCounts };
}
function renderFWDelivery(opportunities) {
  const { laneCounts, heightCounts } = buildFWDelivery(opportunities);
  const total = ['home','away'].reduce((n, side) =>
    n + Object.values(laneCounts[side]).reduce((a, b) => a + b, 0), 0);
  if (!total) return '';
  let html = `<div class="dist-title">Delivery to Forwards</div>`;
  html += `<div class="qt-hint">Every pass received by an FW, by the lane it came from and whether it was a high or low ball.</div>`;
  ['left','center','right'].forEach(l => {
    const hv = laneCounts.home[l] || 0, av = laneCounts.away[l] || 0;
    if (hv || av) html += statBarRow(`from ${l}`, hv, av, hv, av);
  });
  ['low','high'].forEach(h => {
    const hv = heightCounts.home[h] || 0, av = heightCounts.away[h] || 0;
    if (hv || av) html += statBarRow(`${h} ball`, hv, av, hv, av);
  });
  return html;
}

// ── Offense vs. defense scatter ──────────────────────────────────────────────────
// The old single "chain total" metric silently summed attacker-side and defender-side
// numbers together — e.g. a brilliant TACKLE (good for the defense) counted the exact
// same direction as a brilliant PASS (good for the attack), so a high "total" could mean
// either side dominated. That's why it didn't say anything legible about good/bad or
// offense/defense. Split by who the value actually belongs to instead:
//   offense: pass, reception, shot   — the attacking side's own execution
//   defense: assistance, tackle, gkSave — the defending side's resistance (assistance is
//     the defender's support per the manual/narrative: "X got assistance, and was close"
//     describes the DEFENDER's positioning, not the attacker's)
// Plotting one dot per opportunity on those two axes, colored by outcome, shows directly
// whether goals cluster where offense is high and defense is low — the actual question
// "does chain quality predict goals" is asking, instead of one ambiguous number.
const OFFENSE_KEYS = ['pass', 'reception', 'shot'];
const DEFENSE_KEYS = ['assistance', 'tackle', 'gkSave'];
function sumStepValues(steps, keys) {
  let total = 0;
  steps.forEach(s => {
    const v = s.values || {};
    keys.forEach(k => { if (v[k]?.value != null) total += v[k].value; });
  });
  return total;
}
function renderQualityScatter(opportunities) {
  // One dot per attacking PATH, not per opportunity — a countered possession holds two
  // opposite-direction attacks, and pooling their values into one dot credited to the
  // starting side blurred exactly the offense-vs-defense signal this chart plots.
  const pts = [];
  opportunities.forEach(o => {
    getPossessionPaths(o).forEach(path => {
      pts.push({
        off: sumStepValues(path.steps, OFFENSE_KEYS),
        def: sumStepValues(path.steps, DEFENSE_KEYS),
        goal: path.steps.some(s => s.outcome === 'GOAL'),
        shot: path.steps.some(s => s.stepType === 'SHOT' || s.stepType === 'FK_SHOT'),
        side: path.side,
      });
    });
  });
  if (pts.length < 6) return '';

  const W = 320, H = 220, PL = 20, PR = 14, PT = 10, PB = 24;
  const maxOff = Math.max(10, ...pts.map(p => p.off));
  const maxDef = Math.max(10, ...pts.map(p => p.def));
  const x = v => PL + (v / maxOff) * (W - PL - PR);
  const y = v => (H - PB) - (v / maxDef) * (H - PB - PT);

  const s = [];
  // Faint gridlines at the midpoint of each axis, so a dot's quadrant reads at a glance.
  s.push(`<line x1="${x(maxOff/2)}" y1="${PT}" x2="${x(maxOff/2)}" y2="${H-PB}" stroke="#1a2540" stroke-width="1" stroke-dasharray="3,3"/>`);
  s.push(`<line x1="${PL}" y1="${y(maxDef/2)}" x2="${W-PR}" y2="${y(maxDef/2)}" stroke="#1a2540" stroke-width="1" stroke-dasharray="3,3"/>`);
  s.push(`<line x1="${PL}" y1="${H-PB}" x2="${W-PR}" y2="${H-PB}" stroke="#2a3a5a" stroke-width="1"/>`);
  s.push(`<line x1="${PL}" y1="${PT}" x2="${PL}" y2="${H-PB}" stroke="#2a3a5a" stroke-width="1"/>`);
  // Dots: gold+large = goal, mid opacity = reached a shot but no goal, faint+small = never
  // got a shot away — so "good" vs "bad" reads directly off size/brightness, not a legend.
  pts.forEach(p => {
    const col = p.goal ? GOLD : (p.side === 'home' ? HC : AC);
    const r   = p.goal ? 5 : p.shot ? 3.5 : 2.5;
    const op  = p.goal ? .95 : p.shot ? .55 : .28;
    s.push(`<circle cx="${x(p.off)}" cy="${y(p.def)}" r="${r}" fill="${col}" opacity="${op}"/>`);
  });
  s.push(`<text x="${(PL+W-PR)/2}" y="${H-8}" text-anchor="middle" font-size="9" fill="#5a6f8c" font-family="monospace" letter-spacing="1">OFFENSE (pass + reception + shot) →</text>`);
  s.push(`<text x="0" y="0" text-anchor="middle" font-size="9" fill="#5a6f8c" font-family="monospace" letter-spacing="1" transform="translate(11 ${(PT+H-PB)/2}) rotate(-90)">DEFENSE (assist + tackle + save) →</text>`);

  return `<div class="dist-title">Offense vs Defense</div>
    <div class="qt-hint">One dot per attacking path — a countered possession contributes one dot per side. X = attacking side's execution, Y = defending side's resistance
      (assistance/tackle/save — higher is <em>better for the defense</em>). Gold = goal, bright = reached a shot,
      faint = didn't. If the theory holds, gold dots should cluster bottom-right — strong offense, weak defense.</div>
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block;background:#050b14;border-radius:6px;border:1px solid #1a2540">${s.join('')}</svg>`;
}

// The site's own stats table comes back as one flat, alphabetically-ish ordered dump —
// group it into a read that actually tells a story (territory → what came of it → how
// they moved the ball → how each side stopped the other → discipline) instead of a wall
// of unrelated rows. Matched case-insensitively since the exact casing is whatever the
// site's table happens to render, not something this extension controls.
const STAT_GROUPS = [
  { title: 'Territory & Flow', hint: 'Who controlled the ball and where the play happened.',
    keys: ['Ball Possession','Opportunities','Start Left','Start Center','Start Right','Ball Left','Ball Center','Ball Right'] },
  { title: 'Attacking Output', hint: 'What came of that territory.',
    keys: ['Goal Attempts','Goals','Long Shots','Corners','Counter Attacks'] },
  { title: 'Passing', hint: "How each side tried to move the ball forward." ,
    keys: ['High Pass','Low Pass'] },
  { title: 'Defensive Actions', hint: 'How each side stopped the other.',
    keys: ['Blocked','Interceptions','Fumbles','Ball Cleared Center','Ball Cleared Left','Ball Cleared Right','Trap Attempt','Trap Success','Offsides'] },
  { title: 'Discipline', hint: 'Fouls, cards, and the free kicks they gave away.',
    keys: ['Fouls','Cards','Free Kicks'] },
];
function renderGroupedStats(stats) {
  const used = new Set();
  let html = '';
  STAT_GROUPS.forEach(group => {
    const rowKeys = group.keys
      .map(k => Object.keys(stats).find(sk => sk.toLowerCase() === k.toLowerCase()))
      .filter(Boolean);
    if (!rowKeys.length) return;
    html += `<div class="dist-title">${group.title}</div><div class="qt-hint">${group.hint}</div>`;
    rowKeys.forEach(key => {
      used.add(key);
      const { home, away } = stats[key];
      html += statBarRow(key, home, away, parseFloat(home)||0, parseFloat(away)||0);
    });
  });
  // Anything the site reports that isn't in a known group still needs to be shown, not
  // silently dropped — the site's stat set can change without this list keeping up.
  const leftover = Object.keys(stats).filter(k => !used.has(k));
  if (leftover.length) {
    html += `<div class="dist-title">Other</div>`;
    leftover.forEach(key => {
      const { home, away } = stats[key];
      html += statBarRow(key, home, away, parseFloat(home)||0, parseFloat(away)||0);
    });
  }
  return html;
}

function renderStats(stats, homeTeam, awayTeam, opportunities) {
  let html = `<div style="padding:8px;overflow-y:auto;flex:1">`;
  if (stats && Object.keys(stats).length) {
    html += renderGroupedStats(stats);
  } else {
    html += `<div class="no-data" style="padding:20px 0">No statistics.</div>`;
  }
  if (opportunities?.length) {
    html += renderTypeDistribution('Shot Types', buildTypeCounts(opportunities, ['SHOT','FK_SHOT'], classifyShotType));
    html += renderTypeDistribution('Pass Types', buildTypeCounts(opportunities, ['START_PASS','PB_PASS','SP_PASS','FK_PASS'], classifyPassType));
    html += renderLongBallSummary(opportunities);
    html += renderFWDelivery(opportunities);
    html += renderQualityScatter(opportunities);
  }
  html += '</div>';
  return html;
}

// ─────────────────────────────────────────────────────────────────────────────
// PHASES  — exact opportunity/shot/goal counts by match window (upstream 0.2.6;
// the share metric is labeled opportunity share, never possession — J-ratified)
// ─────────────────────────────────────────────────────────────────────────────
function renderPhaseStats(match) {
  if (!match?.opportunities?.length) return '<div class="no-data" style="padding:20px 0">No match data.</div>';
  const stats = computePhaseWindows(match.opportunities);
  let html = `<div style="padding:8px;overflow-y:auto;flex:1">`;
  // The site's own Ball Possession stat is a single match-wide figure, not broken down
  // by time — there is no parsed data giving a real per-window possession share.
  // Opportunity share is the closest confident derivable figure, so it is labeled as
  // exactly that and never passed off as the site's possession number.
  html += `<div class="qt-hint">Opportunities, shots, and goals are exact counts per window. "Opportunity share" is each side's share of that window's opportunities — FinalWhistle's own Ball Possession stat is not broken down by time, so no possession figure is shown.</div>`;
  stats.forEach(s => {
    const totalOpps = s.home.opps + s.away.opps;
    const homeShare = totalOpps ? Math.round(s.home.opps / totalOpps * 100) : 0;
    const awayShare = totalOpps ? 100 - homeShare : 0;
    html += `<div class="dist-title">${escapeHtml(s.label)}</div>`;
    html += statBarRow('Opportunities', s.home.opps, s.away.opps, s.home.opps, s.away.opps);
    html += statBarRow('Shots', s.home.shots, s.away.shots, s.home.shots, s.away.shots);
    if (s.home.goals || s.away.goals)
      html += statBarRow('Goals', s.home.goals, s.away.goals, s.home.goals, s.away.goals);
    if (totalOpps)
      html += statBarRow('Opportunity share', homeShare + '%', awayShare + '%', homeShare, awayShare);
  });
  html += '</div>';
  return html;
}

// ─────────────────────────────────────────────────────────────────────────────
// TACTICS  — initial settings plus observed changes, tiredness, substitutions, and moves
// (adopted from upstream 0.2.6; purely a re-presentation of tacticalEvents the
// parser already extracts — no new scraping surface)
// ─────────────────────────────────────────────────────────────────────────────
function renderTirednessGroup(g, col) {
  // Same 😴/🫩 convention statusDetail() already uses for the tired/very-tired badge
  // shown next to a player's name elsewhere in the app.
  const badges = g.entries.map(e => {
    const icon = e.level === 'VERY_TIRED' ? '😴' : '🫩';
    return `<span class="tac-impact">${icon}${e.minute != null ? ' ' + escapeHtml(e.minute) + "'" : ''}</span>`;
  }).join(' ');
  return `<div class="tac-row" style="border-left-color:${col}">
    <span class="tac-text"><span class="p-nm" style="color:${col}">${lastName(g.player)}</span> <span class="p-pos">[${escapeHtml(g.player?.position) || '?'}]</span></span>
    <span style="margin-left:auto;white-space:nowrap">${badges}</span>
  </div>`;
}

function renderTacticalPhaseRow(phase, col) {
  const period = phase.endMinute != null
    ? `${phase.startMinute}–${phase.endMinute}'`
    : `${phase.startMinute}'+`;
  const ts = phase.state.teamState;
  const tacticRows = [
    ['Mentality', ts.mentality],
    ['Style of Play', ts.style],
    ['Middle order', ts.middleOrder],
    ['Marking', ts.marking],
    ['Defence Focus', ts.defenceFocus],
    ['Preferred Side', ts.preferredSide],
  ].map(([label, value]) =>
    `<span><b>${escapeHtml(label)}:</b> ${escapeHtml(value || '—')}</span>`).join('');
  const changes = phase.triggeredBy.length
    ? phase.triggeredBy.map(renderTacticalRow).join('')
    : '<div class="qt-hint">Initial state — no tactical changes observed yet.</div>';
  return `<div style="margin-bottom:8px;padding:6px 8px;border-left:2px solid ${col};background:#0d1526">
    <div style="font-size:11px;color:${col};font-weight:700">${escapeHtml(period)}</div>
    <div class="tactic-values" style="margin:4px 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:3px 10px;font-size:10px;color:#8fa8c8">${tacticRows}</div>
    ${changes}
  </div>`;
}

function renderTacticalPhasesSection(match, side, col) {
  const phases = match?.tacticalPhases?.[side] || [];
  if (!phases.length) return '';
  return `<div class="dist-title">Tactical Phases (${phases.length})</div>` +
    phases.map(phase => renderTacticalPhaseRow(phase, col)).join('');
}

function renderSquadColumn(match, side) {
  const events = (match.tacticalEvents || []).filter(ev => ev.teamSide === side);
  const byMinute = (a, b) => (a.minute ?? 0) - (b.minute ?? 0);

  const tiredness  = groupTirednessByPlayer(events.filter(ev => ev.type === 'TIREDNESS'));
  const subs       = events.filter(ev => ev.type === 'SUBSTITUTION').sort(byMinute);
  const posChanges = events.filter(ev => ev.type === 'POSITION_CHANGE').sort(byMinute);
  const tacticChanges = events.filter(ev =>
    ev.type === 'MENTALITY_CHANGE' || ev.type === 'STYLE_CHANGE' ||
    ev.type === 'PREFERRED_SIDE_CHANGE').sort(byMinute);

  const teamName = side === 'home' ? (match.meta?.homeTeam || 'Home') : (match.meta?.awayTeam || 'Away');
  const col = side === 'home' ? HC : AC;
  const section = (title, count, rowsHtml, emptyLabel) =>
    `<div class="dist-title">${escapeHtml(title)} (${count})</div>` +
    (count ? rowsHtml : `<div class="qt-hint">${escapeHtml(emptyLabel)}</div>`);

  let html = `<div style="flex:1;min-width:0">`;
  html += `<div class="ps-team" style="color:${col};border-color:${col}44">${escapeHtml(truncateDisplay(teamName, 40))}</div>`;
  html += renderTacticalPhasesSection(match, side, col);
  html += section('Tiredness', tiredness.length, tiredness.map(g => renderTirednessGroup(g, col)).join(''), 'No tiredness reports.');
  html += section('Substitutions', subs.length, subs.map(renderTacticalRow).join(''), 'No substitutions.');
  html += section('Position Changes', posChanges.length, posChanges.map(renderTacticalRow).join(''), 'No position changes.');
  html += section('Tactic Changes', tacticChanges.length, tacticChanges.map(renderTacticalRow).join(''), 'No tactic changes observed.');
  html += `</div>`;
  return html;
}

function renderSquadTab(match) {
  if (!match?.tacticalEvents) return '<div class="no-data" style="padding:20px 0">No match data.</div>';
  return `<div style="padding:8px;overflow-y:auto;flex:1;display:flex;gap:16px">` +
    renderSquadColumn(match, 'home') + renderSquadColumn(match, 'away') +
    `</div>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN RENDER
// ─────────────────────────────────────────────────────────────────────────────
let _match       = null;
let _hFlowData   = null;
let _aFlowData   = null;
let _statusEvents = null; // sorted tacticalEvents used to resolve injury/tiredness at a given minute
let _teamFilter   = 'both'; // 'both' | 'home' | 'away' — which opportunities the list shows
let _currentScrape = null;
let _boundUrl = null;

// The pitch is a static shell of layered <g> groups, rebuilt only when what they show
// actually changes (a fresh scrape, or a Home/Away/Both filter switch — both go through
// buildBasePitch). Hovering an opportunity is by far the hottest interaction on this
// page (fires on every mouseover across the whole list) and only ever needs to touch
// #chain-highlight — it used to go through buildBasePitch too, meaning every hover
// destroyed and reparsed the pitch outline plus both flow networks (dozens of edges/
// nodes each) just to swap in one highlighted chain. setHighlight() below updates only
// the highlight layer and the flow layers' opacity, leaving the rest of the SVG alone.
function buildBasePitch() {
  const wrap = $('pitch-container');
  if (!wrap) return;
  // Respect the Home/Away/Both filter — showing the opponent's flow lines while only
  // their opportunities are hidden from the list would be misleading.
  // Filters are explicitly by the opportunity's starting side. Aggregate only the
  // visible starting opportunities, then retain both paths of any visible counter.
  const visibleOpps = _match?.opportunities?.filter(opp =>
    _teamFilter === 'both' || opp.teamSide === _teamFilter) || [];
  const visibleHomeFlow = buildBaseFlow(visibleOpps, 'home');
  const visibleAwayFlow = buildBaseFlow(visibleOpps, 'away');
  const showHome = _teamFilter !== 'away' || visibleOpps.some(opp =>
    getPossessionPaths(opp).some(path => path.side === 'home'));
  const showAway = _teamFilter !== 'home' || visibleOpps.some(opp =>
    getPossessionPaths(opp).some(path => path.side === 'away'));
  const hFlow = showHome ? renderBaseFlow(visibleHomeFlow.edgeCounts, visibleHomeFlow.nodeCounts, 'home') : '';
  const aFlow = showAway ? renderBaseFlow(visibleAwayFlow.edgeCounts, visibleAwayFlow.nodeCounts, 'away') : '';
  // Set innerHTML on a plain div — browser correctly namespace-parses the SVG tag
  wrap.innerHTML = `<svg viewBox="0 0 500 820" xmlns="http://www.w3.org/2000/svg"
    style="height:100%;width:auto;max-width:100%;max-height:calc(100vh - 80px);display:block">
    ${renderArrowDefs()}
    <g id="pitch-outline">${renderPitchOutline()}</g>
    <g id="flow-home">${hFlow}</g>
    <g id="flow-away">${aFlow}</g>
    <g id="chain-highlight"></g>
  </svg>`;
}

function setHighlight(chainHtml, dim = false) {
  const highlight = $('chain-highlight');
  if (!highlight) return; // pitch not built yet — nothing to highlight
  highlight.innerHTML = chainHtml;
  const op = dim ? '0.04' : '1';
  const homeFlow = $('flow-home'), awayFlow = $('flow-away');
  if (homeFlow) homeFlow.style.opacity = op;
  if (awayFlow) awayFlow.style.opacity = op;
}
let _hoveredIdx  = null;
let _pinnedIdx   = null;

function narrativeContexts(narrative, unknownLines, radius = 3) {
  const sourceLines = String(narrative || '').split(/\r?\n/);
  let searchFrom = 0;
  return (unknownLines || []).map((entry, index) => {
    const target = String(entry?.line ?? entry).trim();
    let lineIndex = sourceLines.findIndex((line, i) =>
      i >= searchFrom && line.trim() === target);
    if (lineIndex < 0) lineIndex = sourceLines.findIndex(line => line.trim() === target);
    if (lineIndex < 0) return { minute: entry?.minute ?? null, line: target, context: [] };
    searchFrom = lineIndex + 1;
    const start = Math.max(0, lineIndex - radius);
    const end = Math.min(sourceLines.length, lineIndex + radius + 1);
    return {
      minute: entry?.minute ?? null,
      line: target,
      context: sourceLines.slice(start, end).map((line, offset) => ({
        sourceLine: start + offset + 1,
        unrecognized: start + offset === lineIndex,
        text: line,
      })),
      occurrence: index + 1,
    };
  });
}

function buildDiagnosticReport(scrape = _currentScrape, match = _match) {
  const validation = match?.validation || {};
  const manifestVersion = extensionApi?.runtime?.getManifest?.().version || 'unknown';
  const scrapedDate = new Date(scrape?.scrapedAt);
  const scrapedAt = Number.isNaN(scrapedDate.getTime())
    ? String(scrape?.scrapedAt || 'unknown') : scrapedDate.toISOString();
  const finalScore = match?.meta?.finalScore;
  const unknownNarrative = validation.unknownNarrativeLines || [];
  const details = {
    extensionVersion: manifestVersion,
    matchUrl: scrape?.url || 'unknown',
    scrapedAt,
    homeTeam: match?.meta?.homeTeam || scrape?.homeTeam || 'unknown',
    awayTeam: match?.meta?.awayTeam || scrape?.awayTeam || 'unknown',
    finalScore: finalScore ? `${finalScore.home ?? '?'}-${finalScore.away ?? '?'}` : 'unknown',
    validationConfidence: validation.confidence || 'unknown',
    opportunityCounts: {
      narrative: validation.narrativeOpportunityCount ?? null,
      telemetry: validation.telemetryOpportunityCount ?? null,
      matched: validation.matchedBlocks?.length ?? null,
    },
  };
  const diagnostics = {
    scrapeErrors: scrape?.errors || [],
    scrapeWarnings: scrape?.warnings || [],
    parserWarnings: match?.warnings || [],
    unknownNarrativeLines: unknownNarrative,
    narrativeContexts: narrativeContexts(scrape?.narrative, unknownNarrative),
    unmatchedNarrativeBlocks: validation.unmatchedNarrativeBlocks || [],
    unusedTelemetryBlocks: validation.unusedTelemetryBlocks || [],
    phaseMismatches: validation.phaseMismatches || [],
    unresolvedTacticalEvents: validation.unresolvedTacticalEvents || [],
  };
  return [
    '# FinalWhistle Match Analyser diagnostic',
    '',
    'This compact report contains parser diagnostics and nearby or structural narrative context, not the complete match narrative.',
    '',
    '## Match',
    '',
    ...Object.entries(details).map(([key, value]) =>
      `- ${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`),
    '',
    '## Diagnostics',
    '',
    '    ' + JSON.stringify(diagnostics, null, 2).replace(/\n/g, '\n    '),
    '',
  ].join('\n');
}

async function writeClipboardText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand('copy');
  textarea.remove();
  if (!copied) throw new Error('Clipboard copy was rejected by the browser.');
}

async function copyDiagnostics(button) {
  const originalLabel = button.textContent;
  button.disabled = true;
  try {
    await writeClipboardText(buildDiagnosticReport());
    button.textContent = 'Copied!';
  } catch (error) {
    console.error('Could not copy diagnostics', error);
    button.textContent = 'Copy failed';
  }
  setTimeout(() => {
    button.textContent = originalLabel;
    button.disabled = false;
  }, 1800);
}

function showErrors(errors, warnings) {
  let html = '';
  // Mostly internally-authored message templates, but caught-exception messages end up
  // in here too (e.message) and aren't guaranteed to be free of HTML metacharacters.
  if (errors?.length)
    html += `<div class="err-banner">${errors.map(e=>`<div>${escapeHtml(e)}</div>`).join('')}</div>`;
  if (warnings?.length)
    html += `<div class="warn-banner"><div class="warn-banner-row"><div class="warn-messages">${warnings.map(w=>`<span class="tag-warn">WARN</span> ${escapeHtml(w)}`).join('<br>')}</div><button type="button" class="copy-diagnostics" id="btn-copy-diagnostics" title="Copy a compact troubleshooting report">Copy diagnostics</button></div></div>`;
  $('errors').innerHTML = html;
  const copyButton = $('btn-copy-diagnostics');
  if (warnings?.length && copyButton) {
    copyButton.addEventListener('click', () => copyDiagnostics(copyButton));
  }
}

// ── Scorers / assists (for the header) ───────────────────────────────────────────
// The "assist" isn't a field the parser tags directly — it's the last pass step before
// the goal whose target is the scorer (the pass that actually put them through), which
// covers the normal case (PB_PASS/SP_PASS/FK_PASS/START_PASS → shot) and naturally comes
// back null for solo efforts (dribble from deep, direct free kick) where no such pass exists.
function findAssist(opp, goalStep) {
  const shooterName = goalStep.shooter?.name;
  if (!shooterName) return null;
  let assist = null;
  for (const s of opp.steps) {
    if (s === goalStep) break;
    if (PASS_STEP_TYPES.includes(s.stepType) && s.to?.name === shooterName) assist = s.from;
  }
  return assist;
}
function buildScorers(match) {
  const rows = [];
  (match?.opportunities || []).forEach(opp => {
    const goalStep = opp.steps.find(s => s.outcome === 'GOAL');
    if (!goalStep) return;
    // On a counter-attack the scoring team is the opposite of opp.teamSide (the team
    // that started the opportunity is the one that just got countered) — the shooter's
    // own .side, stamped per-phase by assignSides in parser.js, is already correct
    // regardless of CA, so use that instead of assuming the opportunity's starting side.
    rows.push({
      minute: opp.minute, teamSide: goalStep.shooter?.side || opp.teamSide,
      scorer: goalStep.shooter, assist: findAssist(opp, goalStep),
      isPenalty: !!goalStep.isPenalty,
    });
  });
  return rows.sort((a, b) => a.minute - b.minute);
}
// A player who scored (or assisted) more than once collapses onto one line with every
// minute listed — "Høgh (2', 33', 35')" — rather than repeating their name per goal, the
// same convention as a real match report.
function groupByPlayer(scorers, pick) {
  const order = [], byKey = new Map();
  scorers.forEach(s => {
    const p = pick(s);
    if (!p?.name) return;
    const key = p.name + '|' + s.teamSide;
    if (!byKey.has(key)) { const e = { name: p.name, teamSide: s.teamSide, mins: [] }; byKey.set(key, e); order.push(e); }
    byKey.get(key).mins.push({ minute: s.minute, isPenalty: !!s.isPenalty });
  });
  order.forEach(e => e.mins.sort((a, b) => a.minute - b.minute));
  return order.sort((a, b) => a.mins[0].minute - b.mins[0].minute);
}
function renderPlayerGroupItem(e) {
  const mins = e.mins.map(m => `${m.minute}'${m.isPenalty ? ' pen' : ''}`).join(', ');
  return `<div class="scorer-item">${escapeHtml(e.name.split(' ').pop())} <span class="scorer-min">(${mins})</span></div>`;
}
function renderScorersRow(scorers) {
  if (!scorers.length) return '';
  const byScorer = groupByPlayer(scorers, s => s.scorer);
  const byAssist = groupByPlayer(scorers.filter(s => s.assist?.name), s => s.assist);
  const col = (entries, side) => entries.filter(e => e.teamSide === side).map(renderPlayerGroupItem).join('');

  // Scorers: two columns, mirroring the score line above (home left, away right).
  let html = `<div class="meta-scorers">` +
    `<div class="meta-scorers-col home">${col(byScorer, 'home')}</div>` +
    `<div class="meta-scorers-col away">${col(byScorer, 'away')}</div>` +
  `</div>`;

  // Assists: same left/right split, but as a distinct, de-emphasized row under a
  // divider — a goal report separates "who scored" from "who set it up" rather than
  // burying the assist as a footnote on the scorer line.
  if (byAssist.length) {
    html += `<div class="meta-divider"></div>` +
      `<div class="meta-assists">` +
        `<div class="meta-scorers-col home assist">${col(byAssist, 'home')}</div>` +
        `<div class="meta-assist-label">Assists</div>` +
        `<div class="meta-scorers-col away assist">${col(byAssist, 'away')}</div>` +
      `</div>`;
  }
  return html;
}

// ─────────────────────────────────────────────────────────────────────────────
// ANALYSIS TAB  (adopted from upstream 0.3.0/0.4.0, rendering over FWAnalytics)
// ─────────────────────────────────────────────────────────────────────────────
// Pure rendering over analytics.js's plain data — no analysis logic lives here. Numbers
// and neutral deltas only: nowhere in this section does a "good tactic" / "successful
// change" verdict get attached to a comparison (analytics.js's own explicit constraint)
// — that judgment is left to the reader, not asserted by the UI.

function fmtDelta(n) { return n == null ? '—' : (n >= 0 ? '+' : '') + n; }

// Takes the already-computed `perf` array and the index into it, rather than calling
// FWAnalytics.compareAdjacentPhases(match, side, phaseId) — that function independently
// re-runs phasePerformance() (which itself re-runs turnoverAnalysis() over every
// opportunity) from scratch on every call. Called once per phase card, that would turn
// "compute phasePerformance for this side" into an O(phases) repeat of the same
// whole-match computation for no different result — the delta here is simple
// subtraction over two rows analytics already handed back once.
function renderPhaseComparisonCard(perfRow, prevPerfRow, col) {
  const period = perfRow.endMinute != null ? `${perfRow.startMinute}–${perfRow.endMinute}'` : `${perfRow.startMinute}'+`;
  const deltaLine = prevPerfRow
    ? `<div class="qt-hint">Δ vs previous phase: opportunities ${fmtDelta(perfRow.ownOpportunities - prevPerfRow.ownOpportunities)}, shots ${fmtDelta(perfRow.ownShots - prevPerfRow.ownShots)}, shots conceded ${fmtDelta(perfRow.opponentShots - prevPerfRow.opponentShots)}</div>`
    : '';
  const degradedTag = perfRow.confidence === 'degraded' ? ' · <span title="Telemetry alignment is degraded for part of this match">⚠ degraded</span>' : '';
  return `<div style="margin-bottom:8px;padding:6px 8px;border-left:2px solid ${col};background:#0d1526">
    <div style="font-size:11px;color:${col};font-weight:700">${escapeHtml(period)}</div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:2px 12px;font-size:11px;margin:4px 0">
      <span>Opportunities: <b>${perfRow.ownOpportunities}</b> / ${perfRow.opponentOpportunities}</span>
      <span>PB entries: <b>${perfRow.ownPBEntries}</b> / ${perfRow.opponentPBEntries}</span>
      <span>Shots: <b>${perfRow.ownShots}</b> / ${perfRow.opponentShots}</span>
      <span>Goals: <b>${perfRow.ownGoals}</b> / ${perfRow.opponentGoals}</span>
    </div>
    <div class="qt-hint">${perfRow.sampleSize} opportunit${perfRow.sampleSize===1?'y':'ies'} in this phase — ${escapeHtml(perfRow.confidenceHint || '')}${degradedTag}</div>
    ${deltaLine}
  </div>`;
}

function renderPhaseComparisonSection(match, side, col) {
  const perf = FWAnalytics.phasePerformance(match, side); // computed once, reused for every card below
  if (!perf.length) return '';
  return `<div class="dist-title">Tactical Phase Comparison (${perf.length})</div>` +
    `<div class="qt-hint">Own / Opponent counts per material tactical-state phase (see the Tactics tab for what changed at each boundary). The Δ line is a neutral numeric comparison against the previous phase, not a verdict on whether the change helped.</div>` +
    perf.map((p, i) => renderPhaseComparisonCard(p, i > 0 ? perf[i - 1] : null, col)).join('');
}

function renderFunnelSection(match) {
  const funnel = FWAnalytics.opportunityFunnel(match);
  const row = (label, home, away, homeTotal, awayTotal) => {
    const hp = homeTotal ? Math.round(home / homeTotal * 100) : 0;
    const ap = awayTotal ? Math.round(away / awayTotal * 100) : 0;
    return statBarRow(label, `${home} (${hp}%)`, `${away} (${ap}%)`, home, away);
  };
  let html = `<div class="dist-title">Opportunity Funnel</div>`;
  html += `<div class="qt-hint">Where each side's opportunities progressed to, using the step model directly (not narrative keyword guessing). Percentages are of that side's own total.</div>`;
  html += row('Total opportunities', funnel.home.total, funnel.away.total, funnel.home.total, funnel.away.total);
  html += row('Reached midfield duel', funnel.home.reachedMidfield, funnel.away.reachedMidfield, funnel.home.total, funnel.away.total);
  html += row('Reached penalty box', funnel.home.reachedPenaltyBox, funnel.away.reachedPenaltyBox, funnel.home.total, funnel.away.total);
  html += row('Shots', funnel.home.shots, funnel.away.shots, funnel.home.total, funnel.away.total);
  html += row('Goals', funnel.home.goals, funnel.away.goals, funnel.home.total, funnel.away.total);
  if (funnel.confidence === 'degraded')
    html += `<div class="qt-hint">⚠ Telemetry alignment is degraded for part of this match — counts above are exact (they come from narrative outcomes, not telemetry values).</div>`;
  return html;
}

function renderDefensiveBreakdownSection(match, side, col) {
  const chains = FWAnalytics.defensiveFailureChains(match).filter(c => c.defendingSide === side);
  const title = `<div class="dist-title">Defensive Breakdown — shots conceded (${chains.length})</div>`;
  if (!chains.length) return title + `<div class="qt-hint">No shots conceded.</div>`;
  const rows = chains.map(c => {
    // Same .opp-row + data-idx convention the Opportunities list and timeline already
    // use — reuses the existing document-level hover/click pitch-highlight delegation
    // rather than duplicating any of the pitch rendering here.
    const idx = (match.opportunities || []).findIndex(o => o.sequence === c.sequence);
    const fail = c.firstFailedDefensiveStage;
    const failTxt = fail
      ? `${STEP_TYPE_LBL[fail.stepType] || fail.stepType} lost by ${fail.defender?.name?.split(' ').pop() || '?'}`
      : 'no preceding duel lost (set piece / direct shot)';
    const oc = OUT_COL[c.gkOutcome] || '#8a9ab0';
    const ol = outcomeLabel(c.gkOutcome, c.missType);
    return `<div class="opp-row ${side}" data-idx="${idx}">
      <span class="opp-min" style="color:${col}">${c.minute}'</span>
      <span style="font-size:11px;flex:1;padding:0 6px">${escapeHtml(failTxt)}</span>
      <span style="font-size:12px;font-weight:600;color:${oc}">${escapeHtml(ol)}</span>
    </div>`;
  }).join('');
  return title +
    `<div class="qt-hint">One row per opponent shot. "First failed defensive stage" is the earliest duel the attacker won outright (never a raw value comparison) — set pieces/direct shots with no preceding duel show none. Hover or click a row to highlight it on the pitch.</div>` +
    rows;
}

function renderAnalysisTab(match) {
  if (!match?.opportunities?.length) return '<div class="no-data" style="padding:20px 0">No match data.</div>';
  const homeName = match.meta?.homeTeam || 'Home', awayName = match.meta?.awayTeam || 'Away';
  let html = `<div style="padding:8px;overflow-y:auto;flex:1">`;
  html += renderFunnelSection(match);
  html += `<div class="ps-team" style="color:${HC};border-color:${HC}44;margin-top:14px">${escapeHtml(homeName)}</div>`;
  html += renderPhaseComparisonSection(match, 'home', HC);
  html += renderDefensiveBreakdownSection(match, 'home', HC);
  html += `<div class="ps-team" style="color:${AC};border-color:${AC}44;margin-top:14px">${escapeHtml(awayName)}</div>`;
  html += renderPhaseComparisonSection(match, 'away', AC);
  html += renderDefensiveBreakdownSection(match, 'away', AC);
  html += `</div>`;
  return html;
}

// Runs an optional secondary panel's render function and writes its HTML into the given
// panel element — but if it throws, the panel shows a small, clearly-labeled, escaped
// error message instead of taking the rest of render() down with it. Never silent: the
// real error still goes to console.error for debugging. (Adopted from upstream 0.4.0.)
function renderPanelSafely(panelId, label, renderFn) {
  const el = $(panelId);
  try {
    const html = renderFn();
    if (el) el.innerHTML = html;
  } catch (e) {
    console.error(`${label} panel render error`, e);
    if (el) el.innerHTML = `<div class="err-banner">${escapeHtml(label)} unavailable: ${escapeHtml(String(e?.message || 'render error'))}</div>`;
  }
}

function render(scrape) {
  _hoveredIdx = null;
  _pinnedIdx = null;
  _teamFilter = 'both';
  _hFlowData = null;
  _aFlowData = null;
  $('pass-summary').style.display = 'none';
  $('pass-summary').replaceChildren();
  $('raw-panel').style.display = 'none';
  $('raw-text').textContent = '';
  $('opp-summary').replaceChildren();
  $('opp-summary').style.display = 'none';
  let clean;
  try {
    clean = validateScrapeResult(scrape, _boundUrl);
  } catch {
    resetViewer('Invalid match data. Return to the report and start a new scrape.');
    showErrors(['INVALID_DATA: The service worker returned data outside the hardened schema. Nothing was rendered.']);
    $('status').textContent = 'Invalid data';
    return;
  }
  scrape = clean;
  _boundUrl ||= scrape.url;
  _currentScrape = scrape;

  // Parse first so we have final score for the header + any parse warnings
  _match = null;
  let parseWarnings = [];
  const parseErrors = [];
  if (scrape.narrative) {
    try {
      _match = parseMatch(scrape.telemetry||'', scrape.narrative,
        {
          homeTeam: scrape.homeTeam,
          awayTeam: scrape.awayTeam,
          initialTactics: scrape.initialTactics,
        });
      parseWarnings = _match.warnings || [];
      _statusEvents = [...(_match.tacticalEvents||[])].sort((a,b) => (a.minute??0) - (b.minute??0));
      _statusCache.clear();
    }
    catch(e) { parseErrors.push('PARSE_ERROR: ' + String(e?.message || 'The report could not be parsed.')); }
  }
  const staleWarnings = [];
  const age = Date.now() - scrape.scrapedAt;
  if (age > STALE_AFTER_MS) {
    staleWarnings.push(`STALE_DATA: This session scrape is ${Math.max(1, Math.floor(age / 60_000))} minutes old. Scrape again only if the original report tab is still unchanged.`);
  }
  showErrors([...scrape.errors, ...parseErrors], [...scrape.warnings, ...parseWarnings, ...staleWarnings]);
  $('tabs').style.display = 'flex';

  // Header: teams + final score (after parse so score is available)
  const meta = $('meta-bar');
  meta.style.display = 'flex'; meta.style.flexDirection = 'column'; meta.style.width = '100%';
  const fs = _match?.meta?.finalScore;
  const homeTeam = _match?.meta?.homeTeam || scrape.homeTeam || '?';
  const awayTeam = _match?.meta?.awayTeam || scrape.awayTeam || '?';
  const scoreStr = (fs && (fs.home > 0 || fs.away > 0)) ? `${fs.home} – ${fs.away}` : 'vs';
  meta.innerHTML =
    `<div class="meta-ts-row">scraped ${escapeHtml(new Date(scrape.scrapedAt).toLocaleTimeString())}</div>` +
    `<div class="meta-top">` +
      `<span class="home">${escapeHtml(homeTeam)}</span>` +
      `<span class="header-score">${escapeHtml(scoreStr)}</span>` +
      `<span class="away">${escapeHtml(awayTeam)}</span>` +
    `</div>` +
    renderScorersRow(buildScorers(_match));

  // Raw panels — colorized (with per-opportunity anchors for timeline jumps) only when
  // the parse succeeded: a successful parseMatch proves the inputs passed every size and
  // line budget, and supplies the player registry the coloring needs. A failed parse
  // falls back to plain text, never to unbounded HTML construction.
  if (_match) {
    $('raw-narrative-box').innerHTML = scrape.narrative
      ? renderColorizedNarrative(scrape.narrative, _match.playerRegistry)
      : 'No narrative.';
    $('raw-telemetry-box').innerHTML = scrape.telemetry
      ? renderColorizedTelemetry(scrape.telemetry, _match)
      : 'No telemetry.';
  } else {
    $('raw-narrative-box').textContent = scrape.narrative || 'No narrative.';
    $('raw-telemetry-box').textContent = scrape.telemetry || 'No telemetry.';
  }

  // Site statistics remain useful even if the narrative parser fails.
  // Stats / Phases / Tactics / Analysis are independent secondary panels — a bug in any
  // ONE of them (most likely Analysis, the newest and most complex) must not blank out
  // the others or stop the pitch from building below. Each degrades to a locally-scoped,
  // escaped error message in its own panel (see renderPanelSafely).
  renderPanelSafely('panel-stats', 'Statistics', () => renderStats(
    scrape.statistics,
    scrape.homeTeam,
    scrape.awayTeam,
    _match?.opportunities || [],
  ));
  renderPanelSafely('panel-phases', 'Phases', () => renderPhaseStats(_match));
  renderPanelSafely('panel-squad', 'Tactics', () => renderSquadTab(_match));
  renderPanelSafely('panel-analysis', 'Analysis', () => renderAnalysisTab(_match));

  if (!_match?.opportunities?.length) {
    $('opp-list').innerHTML = `<div class="no-data">${scrape.narrative ? 'Parse failed.' : 'No match data.'}</div>`;
    $('timeline-wrap').style.display = 'none';
    $('timeline-wrap').replaceChildren();
    buildBasePitch();
    updateExportControls();
    return;
  }

  const { opportunities } = _match;
  renderOppSummaryAndList();

  // Pitch — rebuild entire SVG as one string (SVG namespace safe)
  try {
    _hFlowData = buildBaseFlow(opportunities, 'home');
    _aFlowData = buildBaseFlow(opportunities, 'away');
    buildBasePitch();
    updateExportControls();
  } catch(e) {
    showErrors([...(scrape.errors||[]), 'PITCH_ERROR: '+e.message]);
  }
}

// Filter pills + opportunity list — separated from render() so switching the Home/Away/
// Both filter can just re-render the list without re-parsing or re-scraping.
function renderOppSummaryAndList() {
  if (!_match?.opportunities?.length) return;
  const { opportunities } = _match;
  const h = opportunities.filter(o=>o.teamSide==='home').length;
  const a = opportunities.filter(o=>o.teamSide==='away').length;
  const g = opportunities.filter(o=>o.hasGoal).length;
  $('opp-summary').style.display = 'flex';
  $('opp-summary').innerHTML =
    `<button class="filter-pill${_teamFilter==='both'?' active':''}" data-filter="both" aria-pressed="${_teamFilter==='both'}">Both (${opportunities.length})</button>` +
    `<button class="filter-pill${_teamFilter==='home'?' active':''}" data-filter="home" aria-pressed="${_teamFilter==='home'}">Home (${h})</button>` +
    `<button class="filter-pill${_teamFilter==='away'?' active':''}" data-filter="away" aria-pressed="${_teamFilter==='away'}">Away (${a})</button>` +
    `<span class="opp-summary-hint">${g} goal${g!==1?'s':''} · hover = preview · click = pin / expand</span>`;
  $('opp-list').innerHTML = renderOppList(_match);

  const tlWrap = $('timeline-wrap');
  tlWrap.style.display = 'block';
  tlWrap.innerHTML = renderMatchTimeline();
}

// ─────────────────────────────────────────────────────────────────────────────
// HOVER / CLICK INTERACTIONS
// ─────────────────────────────────────────────────────────────────────────────
function refreshPossessionFocus() {
  const activeIdx = _hoveredIdx ?? _pinnedIdx;
  document.querySelectorAll('.opp-row').forEach(row => {
    const idx = Number.parseInt(row.dataset.idx, 10);
    const pinned = idx === _pinnedIdx;
    row.classList.toggle('hovered', idx === _hoveredIdx);
    row.classList.toggle('pinned', pinned);
    row.setAttribute('aria-pressed', String(pinned));
    row.setAttribute('aria-expanded', String($(`steps-${idx}`)?.classList.contains('open') || false));
  });
  // The timeline mirrors the same single selection model: hover preview + pinned marker.
  document.querySelectorAll('.tl-marker').forEach(marker => {
    const idx = Number.parseInt(marker.dataset.idx, 10);
    marker.classList.toggle('hovered', idx === _hoveredIdx);
    marker.classList.toggle('selected', idx === _pinnedIdx);
    marker.setAttribute('aria-pressed', String(idx === _pinnedIdx));
  });
  if (_pinnedIdx === null) clearRawHighlights();

  if (!_match || !Number.isSafeInteger(activeIdx) || !_match.opportunities[activeIdx]) {
    setHighlight('', false);
    $('pass-summary').style.display = 'none';
    $('raw-panel').style.display = 'none';
    updateExportControls();
    return;
  }

  const opp = _match.opportunities[activeIdx];
  try { setHighlight(renderPossessionHighlight(opp), true); }
  catch (error) { console.error('pitch focus error', error); }

  const ps = $('pass-summary');
  const summary = buildPassSummary(opp);
  ps.style.display = summary ? 'block' : 'none';
  ps.innerHTML = summary;
  if (opp.rawLines?.length) {
    $('raw-panel').style.display = 'block';
    $('raw-text').innerHTML = opp.rawLines
      .map(line => colorizeNarrativeLine(line, _match.playerRegistry))
      .join('\n');
  } else {
    $('raw-panel').style.display = 'none';
  }
  updateExportControls();
}

function hoverOpp(idx) {
  if (!_match?.opportunities?.[idx]) return;
  // mouseover re-fires for every child element inside the row (mini-chain SVG shapes,
  // the minute label, the badge, ...) — without this guard each of those redundantly
  // triggers a full pitch SVG rebuild while the mouse never actually left the row.
  if (idx === _hoveredIdx) return;
  _hoveredIdx = idx;
  refreshPossessionFocus();
}

function unhoverOpp() {
  if (_hoveredIdx === null) return;
  _hoveredIdx = null;
  refreshPossessionFocus();
}

function clickOpp(idx) {
  const block = $(`steps-${idx}`);
  if (!block || !_match?.opportunities?.[idx]) return;
  _pinnedIdx = _pinnedIdx === idx ? null : idx;
  const isOpen = block.classList.contains('open');
  // Close all
  document.querySelectorAll('.step-block').forEach(b => b.classList.remove('open'));
  if (!isOpen) block.classList.add('open');
  refreshPossessionFocus();
}

// ── Timeline navigation (upstream 0.2.6 concept, rebuilt on our pin model) ────
function clearRawHighlights() {
  document.querySelectorAll('.raw-line.raw-hl').forEach(el => {
    el.classList.remove('raw-hl');
    el.style.borderLeftColor = '';
  });
}

// Highlights the raw-line block(s) tagged with this opportunity's index inside a raw
// panel (Narrative or Telemetry) and scrolls the first into view — the same navigation
// job scrollIntoView-on-the-row does for the Opportunities tab, just against the
// data-opp-idx anchors renderColorizedNarrative/renderColorizedTelemetry attach.
function scrollToRawLine(boxId, idx) {
  const box = $(boxId);
  if (!box) return;
  clearRawHighlights();
  const lines = box.querySelectorAll(`.raw-line[data-opp-idx="${idx}"]`);
  if (!lines.length) return;
  const opp = _match?.opportunities?.[idx];
  const col = opp?.teamSide === 'home' ? HC : opp?.teamSide === 'away' ? AC : '#6fb3d9';
  lines.forEach(el => { el.classList.add('raw-hl'); el.style.borderLeftColor = col; });
  lines[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// Clicking a timeline marker performs the exact same pin/expand a row click does — one
// selection system, not a parallel one. On the Narrative/Telemetry tabs, "take me to
// that moment" means jumping to the matching block within the tab the user is already
// on; every other tab falls back to the Opportunities list.
function clickTimelineMarker(idx) {
  if (!Number.isSafeInteger(idx) || !_match?.opportunities?.[idx]) return;
  const activeTab = document.querySelector('.tab.active')?.dataset.tab;
  if (activeTab === 'raw-narrative' || activeTab === 'raw-telemetry') {
    clickOpp(idx);
    if (_pinnedIdx === idx) {
      scrollToRawLine(activeTab === 'raw-narrative' ? 'raw-narrative-box' : 'raw-telemetry-box', idx);
    }
    return;
  }
  const oppsTab = document.querySelector('.tab[data-tab="opps"]');
  if (oppsTab && activeTab !== 'opps') activateTab(oppsTab);
  clickOpp(idx);
  if (_pinnedIdx === idx) {
    document.querySelector(`.opp-row[data-idx="${idx}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TABS
// ─────────────────────────────────────────────────────────────────────────────
function activateTab(t) {
  document.querySelectorAll('.tab').forEach(x=>x.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(x=>x.setAttribute('aria-selected', String(x === t)));
  document.querySelectorAll('.panel').forEach(x=>x.classList.remove('active'));
  t.classList.add('active');
  $(`panel-${t.dataset.tab}`).classList.add('active');
}
document.querySelectorAll('.tab').forEach(t => {
  t.addEventListener('click', () => activateTab(t));
  t.addEventListener('keydown', event => {
    if (!['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    activateTab(t);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OPP LIST EVENT DELEGATION  (inline handlers blocked by extension CSP)
// ─────────────────────────────────────────────────────────────────────────────
document.addEventListener('mouseover', e => {
  const row = e.target.closest('.opp-row');
  if (row?.dataset.idx !== undefined) { hoverOpp(parseInt(row.dataset.idx)); return; }
  const marker = e.target.closest('.tl-marker');
  if (marker?.dataset.idx !== undefined) hoverOpp(parseInt(marker.dataset.idx));
});
document.addEventListener('mouseout', e => {
  const row = e.target.closest('.opp-row');
  if (row && !row.contains(e.relatedTarget)) { unhoverOpp(); return; }
  const marker = e.target.closest('.tl-marker');
  if (marker && !marker.contains(e.relatedTarget)) unhoverOpp();
});
document.addEventListener('click', e => {
  const row = e.target.closest('.opp-row');
  if (row?.dataset.idx !== undefined) clickOpp(parseInt(row.dataset.idx));

  const marker = e.target.closest('.tl-marker');
  if (marker?.dataset.idx !== undefined) clickTimelineMarker(parseInt(marker.dataset.idx));

  const pill = e.target.closest('.filter-pill');
  if (pill?.dataset.filter) {
    _teamFilter = pill.dataset.filter;
    _hoveredIdx = null;
    _pinnedIdx = null;
    renderOppSummaryAndList();
    buildBasePitch(); // filter changes which flow layer(s) show, so this needs the full rebuild
    refreshPossessionFocus();
  }
});
document.addEventListener('keydown', e => {
  if (!['Enter', ' '].includes(e.key)) return;
  const row = e.target.closest?.('.opp-row');
  if (row?.dataset.idx !== undefined) {
    e.preventDefault();
    clickOpp(Number.parseInt(row.dataset.idx, 10));
    return;
  }
  const marker = e.target.closest?.('.tl-marker');
  if (marker?.dataset.idx !== undefined) {
    e.preventDefault();
    clickTimelineMarker(Number.parseInt(marker.dataset.idx, 10));
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// BUTTONS
// ─────────────────────────────────────────────────────────────────────────────
const _launchParams = new URLSearchParams(location.search);
const _flowId = _launchParams.get('flow');
const _flowNonce = _launchParams.get('nonce');
const _hasRuntime = !!extensionApi?.runtime?.sendMessage;
const _isLocalFixture = location.protocol === 'file:' ||
  (location.origin === 'http://127.0.0.1:8765' && _launchParams.get('fixture') === '1');

const COMPACT_EXPORT_WIDTH = 1600;
const COMPACT_EXPORT_HEIGHT = 1200;
const FULL_VIEW_EXPORT_WIDTH = 1920;
const FULL_VIEW_EXPORT_HEIGHT = 1080;
const EXPORT_MAX_BYTES = 5_000_000;

function exportDimensions(scope) {
  return scope === 'full-view'
    ? { width: FULL_VIEW_EXPORT_WIDTH, height: FULL_VIEW_EXPORT_HEIGHT }
    : { width: COMPACT_EXPORT_WIDTH, height: COMPACT_EXPORT_HEIGHT };
}

function updateExportControls() {
  const hasMatch = !!_match?.opportunities?.length && !!_currentScrape?.url;
  const hasPin = hasMatch && Number.isSafeInteger(_pinnedIdx) && !!_match.opportunities[_pinnedIdx];
  const scope = $('export-scope');
  const possessionOption = $('export-possession-option');
  if (!scope || !possessionOption) return;
  scope.disabled = !hasMatch;
  possessionOption.disabled = !hasPin;
  if (!hasPin && scope.value === 'possession') scope.value = 'full-view';
  $('btn-save-jpg').disabled = !hasMatch || (scope.value === 'possession' && !hasPin);
  $('btn-whole').disabled = !hasPin;
}

function exportSummaryLines(scope, opp) {
  if (scope === 'overview') {
    const home = _match.opportunities.filter(item => item.teamSide === 'home');
    const away = _match.opportunities.filter(item => item.teamSide === 'away');
    const count = (items, predicate) => items.filter(predicate).length;
    return [
      ['View', 'Whole-match overview'],
      ['Home starting opportunities', home.length],
      ['Away starting opportunities', away.length],
      ['Shot opportunities', count(_match.opportunities, item => item.hasShot)],
      ['Goals', count(_match.opportunities, item => item.hasGoal)],
      ['Counters', count(_match.opportunities, item => item.isCounterAttack)],
    ];
  }
  const paths = getPossessionPaths(opp);
  const finalStep = opp.steps?.at(-1);
  const finalSide = finalStep?.isCA === true
    ? paths.find(path => path.kind === 'counterattack')?.side
    : paths.find(path => path.kind === 'primary')?.side;
  const finalTeam = finalSide === 'home' ? _match.meta?.homeTeam
    : finalSide === 'away' ? _match.meta?.awayTeam : null;
  return [
    ['View', `Pinned possession ${_pinnedIdx + 1}`],
    ['Minute', `${opp.minute ?? '?'}'`],
    ['Opportunity started by', opp.team || opp.teamSide || '?'],
    ['Score after', `${opp.scoreAfter?.home ?? 0}-${opp.scoreAfter?.away ?? 0}`],
    ['Final attacking path', finalTeam || finalSide || '?'],
    ['Outcome', outcomeLabel(opp.finalOutcome, opp.finalMissType) || 'Unknown'],
    ['Paths', paths.map(path => path.kind === 'counterattack' ? 'Counter' : 'Starting').join(' + ')],
  ];
}

function wrapExportText(value, maxChars = 48, maxLines = 2) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 4 ||
      !Number.isSafeInteger(maxLines) || maxLines < 1) return [];
  const bounded = truncateDisplay(value, Math.min(240, maxChars * maxLines));
  let remaining = [...bounded.replace(/\s+/g, ' ').trim()];
  const lines = [];
  while (remaining.length && lines.length < maxLines) {
    if (remaining.length <= maxChars) {
      lines.push(remaining.join(''));
      remaining = [];
      break;
    }
    let cut = maxChars;
    for (let index = maxChars; index >= Math.floor(maxChars * 0.55); index -= 1) {
      if (/\s/.test(remaining[index] || '')) { cut = index; break; }
    }
    lines.push(remaining.slice(0, cut).join('').trimEnd());
    remaining = remaining.slice(cut);
    while (remaining[0] && /\s/.test(remaining[0])) remaining.shift();
  }
  if (remaining.length && lines.length) {
    lines[lines.length - 1] = truncateDisplay(`${lines.at(-1)}…`, maxChars);
  }
  return lines;
}

function exportPersonLabel(player) {
  const name = truncateDisplay(player?.name, 48).trim();
  const shortName = name.split(/\s+/).filter(Boolean).at(-1) || '?';
  const position = truncateDisplay(player?.position || '?', 8);
  return `${shortName} [${position}]`;
}

function exportQualityValue(label, value) {
  if (value?.value === null || value?.value === undefined) return null;
  return `${label} ${truncateDisplay(value.value, 8)} ${truncateDisplay(value.label, 16)}`.trim();
}

function exportStepSummary(step) {
  const values = step?.values || {};
  const label = step?.isPenalty ? 'PENALTY' : (STEP_TYPE_LBL[step?.stepType] || step?.stepType || '?');
  let route = '';
  const metrics = [];
  switch (step?.stepType) {
    case 'START_PASS': case 'PB_PASS': case 'SP_PASS': case 'FK_PASS':
      route = `${exportPersonLabel(step.from)} → ${exportPersonLabel(step.to)}`;
      metrics.push(exportQualityValue('Pass', values.pass));
      if (step.passHeight === 'high') metrics.push('high');
      if (step.passType && step.passType !== 'normal') metrics.push(truncateDisplay(step.passType, 18));
      if (step.passerUnderPressure) metrics.push('rushed');
      break;
    case 'MID_DUEL': case 'PB_DUEL': case 'SP_DUEL': case 'FK_DUEL':
      route = `${exportPersonLabel(step.attacker)} vs ${exportPersonLabel(step.defender)}`;
      metrics.push(exportQualityValue('Rec', values.reception));
      metrics.push(exportQualityValue('Ast', values.assistance));
      metrics.push(exportQualityValue('Tack', values.tackle));
      if (step.fouler?.name) metrics.push(`foul ${exportPersonLabel(step.fouler)}`);
      if (step.yellowCard?.name) metrics.push(`YC ${exportPersonLabel(step.yellowCard)}`);
      break;
    case 'DRIB':
      route = `${exportPersonLabel(step.dribbler)} vs ${exportPersonLabel(step.defender)}`;
      metrics.push(exportQualityValue('Rec', values.reception));
      metrics.push(exportQualityValue('Ast', values.assistance));
      metrics.push(exportQualityValue('Tack', values.tackle));
      break;
    case 'SHOT': case 'FK_SHOT':
      route = `${exportPersonLabel(step.shooter)} vs ${exportPersonLabel(step.gk)}`;
      if (step.shotType && step.shotType !== 'goal') metrics.push(truncateDisplay(step.shotType, 18));
      if (step.shotAngle) metrics.push(`${truncateDisplay(step.shotAngle, 12)} angle`);
      if (step.oneOnOne) metrics.push('1v1');
      if (step.isLongShot) metrics.push('long');
      metrics.push(exportQualityValue('Sh', values.shot));
      metrics.push(exportQualityValue('Sa', values.gkSave));
      break;
    default:
      route = truncateDisplay(step?.stepType || '?', 48);
  }
  return {
    label: truncateDisplay(label, 14),
    route: truncateDisplay(route, 60),
    metrics: truncateDisplay(metrics.filter(Boolean).join(' · '), 90),
    outcome: truncateDisplay(outcomeLabel(step?.outcome, step?.missType), 18),
    isCA: step?.isCA === true,
  };
}

function renderFullViewMiniChain(opp, x, y) {
  const chain = stepsToChain(opp);
  const chainSide = chain.isCA ? oppositeTeamSide(opp.teamSide) : opp.teamSide;
  const color = chainSide === 'home' ? HC : AC;
  const midOk = chain.midOut === 'advanced';
  const pbOk = chain.pbReached;
  const actionOk = chain.pbOut === 'attempt';
  const isIntercept = chain.pbOut === 'int';
  const actionColor = actionOk && chain.gkRes === 'goal' ? GOLD
    : actionOk && chain.gkRes === 'save' ? '#9aa5b5'
    : actionOk && chain.gkRes === 'miss' ? '#d4954a'
    : actionOk ? color : '#1a2540';
  const colors = [
    color,
    midOk ? color : CLR,
    isIntercept ? '#d4a850' : (pbOk && actionOk) ? color : pbOk ? CLR : '#1a2540',
    actionColor,
  ];
  const points = [0, 20, 40, 60];
  const dash = chain.isCA ? ' stroke-dasharray="3,3"' : '';
  let svg = '';
  for (let index = 0; index < 3; index += 1) {
    if (index === 1 && !midOk) continue;
    if (index === 2 && !(pbOk && actionOk)) continue;
    svg += `<line x1="${x + points[index] + 4}" y1="${y}" x2="${x + points[index + 1] - 4}" y2="${y}" stroke="${color}" stroke-width="1.5" opacity=".55"${dash}/>`;
  }
  points.forEach((offset, index) => {
    if (index === 2 && !pbOk) return;
    if (index === 3 && !actionOk) return;
    svg += `<circle cx="${x + offset}" cy="${y}" r="4" fill="${colors[index]}"/>`;
  });
  return svg;
}

function oppositeTeamSide(side) {
  return side === 'home' ? 'away' : side === 'away' ? 'home' : null;
}

function fullViewStartStyle(opp) {
  if (opp?.isLongBall) return { label: 'LONG', fill: '#00302a', text: '#5cd9b8' };
  if (opp?.startType === 'GK') return { label: 'GK', fill: '#1e3a5f', text: '#8ab8dd' };
  if (opp?.startType === 'MID') return { label: 'MID', fill: '#2a1a4a', text: '#b299d9' };
  if (opp?.isCounterAttack) return { label: 'CA', fill: '#3a1a1a', text: '#e08080' };
  return { label: opp?.startType || 'DEF', fill: '#1a3a1a', text: '#79bb79' };
}

function fullViewStepStyle(step) {
  if (step?.isPenalty || ['SHOT'].includes(step?.stepType)) return { fill: '#3a2a00', text: '#e0ac4a' };
  if (['SP_PASS', 'SP_DUEL'].includes(step?.stepType)) return { fill: '#002a3a', text: '#5cbdd9' };
  if (['FK_SHOT', 'FK_PASS', 'FK_DUEL'].includes(step?.stepType)) return { fill: '#3a1a00', text: '#e08a4a' };
  if (step?.stepType === 'START_PASS') return { fill: '#1e3a5f', text: '#8ab8dd' };
  return { fill: '#1a2540', text: '#9fb0c4' };
}

function renderFullViewOpportunityList(x, y, width, height) {
  const entries = (_match?.opportunities || [])
    .map((opp, index) => ({ opp, index }))
    .filter(({ opp }) => _teamFilter === 'both' || opp.teamSide === _teamFilter);
  const pinPosition = entries.findIndex(entry => entry.index === _pinnedIdx);
  const pinnedEntry = pinPosition >= 0 ? entries[pinPosition] : null;
  const shownSteps = Math.min(pinnedEntry?.opp?.steps?.length || 0, 10);
  const extraStepLine = (pinnedEntry?.opp?.steps?.length || 0) > shownSteps ? 20 : 0;
  const detailHeight = pinnedEntry ? shownSteps * 27 + extraStepLine + 8 : 0;
  const maxRows = Math.max(3, Math.floor((height - detailHeight - 42) / 31));
  let start = pinPosition >= 0 ? Math.max(0, pinPosition - 5) : 0;
  let end = Math.min(entries.length, start + maxRows);
  start = Math.max(0, end - maxRows);
  const topOmitted = start;
  const bottomOmitted = entries.length - end;
  let cursor = y;
  let svg = `<g data-export-section="opportunity-list">`;
  if (topOmitted) {
    svg += `<text x="${x + 14}" y="${cursor + 15}" fill="#5a6f8c" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">… ${topOmitted} earlier opportunities</text>`;
    cursor += 20;
  }
  entries.slice(start, end).forEach(({ opp, index }) => {
    const pinned = index === _pinnedIdx;
    const sideColor = opp.teamSide === 'home' ? HC : AC;
    const outcomeColor = OUT_COL[opp.finalOutcome] || '#8a9ab0';
    const startStyle = fullViewStartStyle(opp);
    const score = `${opp.scoreAfter?.home ?? 0}–${opp.scoreAfter?.away ?? 0}`;
    if (pinned) {
      svg += `<rect x="${x + 1}" y="${cursor}" width="${width - 2}" height="30" fill="#122139" stroke="#e8c468" stroke-opacity=".45"/>`;
    }
    svg += `<rect x="${x}" y="${cursor}" width="2" height="30" fill="${pinned ? sideColor : 'transparent'}"/>` +
      `<text x="${x + 35}" y="${cursor + 20}" text-anchor="end" fill="${opp.hasGoal ? GOLD : sideColor}" font-size="14" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(`${opp.minute ?? '?'}'`)}</text>` +
      renderFullViewMiniChain(opp, x + 55, cursor + 15) +
      `<rect x="${x + 132}" y="${cursor + 6}" width="54" height="18" rx="2" fill="${startStyle.fill}" stroke="${startStyle.text}" stroke-opacity=".5"/>` +
      `<text x="${x + 159}" y="${cursor + 19}" text-anchor="middle" fill="${startStyle.text}" font-size="10" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(truncateDisplay(startStyle.label, 8))}</text>` +
      `<text x="${x + 202}" y="${cursor + 20}" fill="${outcomeColor}" font-size="13" font-weight="600" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(truncateDisplay(outcomeLabel(opp.finalOutcome, opp.finalMissType), 18))}</text>` +
      (pinned ? `<text x="${x + width - 72}" y="${cursor + 20}" text-anchor="end" fill="#e8c468" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">PINNED ${index + 1}</text>` : '') +
      `<text x="${x + width - 12}" y="${cursor + 20}" text-anchor="end" fill="${opp.hasGoal ? GOLD : '#8a9ab0'}" font-size="12" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(score)}</text>` +
      `<line x1="${x}" y1="${cursor + 30}" x2="${x + width}" y2="${cursor + 30}" stroke="#0f1e35"/>`;
    cursor += 31;

    if (!pinned) return;
    const steps = opp.steps.slice(0, shownSteps);
    steps.forEach(step => {
      const summary = exportStepSummary(step);
      const style = fullViewStepStyle(step);
      const opacity = summary.isCA ? '.72' : '1';
      const combined = [summary.route, summary.metrics].filter(Boolean).join(' · ');
      svg += `<g opacity="${opacity}">` +
        `<rect x="${x}" y="${cursor}" width="${width}" height="26" fill="#070d1b"/>` +
        `<rect x="${x + 34}" y="${cursor + 4}" width="88" height="18" rx="2" fill="${style.fill}" stroke="${style.text}" stroke-opacity=".45"/>` +
        `<text x="${x + 78}" y="${cursor + 17}" text-anchor="middle" fill="${style.text}" font-size="9" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(summary.label)}</text>` +
        `<text x="${x + 132}" y="${cursor + 18}" fill="#cdd6e5" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(truncateDisplay(combined, 53))}</text>` +
        `<text x="${x + width - 12}" y="${cursor + 18}" text-anchor="end" fill="${OUT_COL[step.outcome] || '#8a9ab0'}" font-size="10" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(summary.outcome)}</text>` +
        `</g>`;
      cursor += 27;
    });
    if (opp.steps.length > shownSteps) {
      svg += `<text x="${x + 132}" y="${cursor + 14}" fill="#5a6f8c" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">… ${opp.steps.length - shownSteps} more chain steps</text>`;
      cursor += 20;
    }
    cursor += 8;
  });
  if (bottomOmitted && cursor + 18 <= y + height) {
    svg += `<text x="${x + 14}" y="${cursor + 15}" fill="#5a6f8c" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">… ${bottomOmitted} later opportunities</text>`;
  }
  return `${svg}</g>`;
}

// Static timeline strip for the full-view JPG — same marker data and lane logic as the
// interactive strip, but plain shapes only (no CSS classes, animation, or handlers) so
// the export stays a self-contained SVG. The pinned possession's marker gets a ring.
function renderExportTimeline(x, y, width, height) {
  const pad = 16;
  const axisY = y + Math.round(height * 0.52);
  const markers = tlAssignLanes(
    timelineMarkerGeometry(width, pad).map(m => ({ ...m, x: x + m.x })),
    axisY, 14, 6);
  const mono = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  let svg = `<g data-export-section="timeline">`;
  svg += `<line x1="${x + pad}" y1="${axisY}" x2="${x + width - pad}" y2="${axisY}" stroke="#1e2c47" stroke-width="2"/>`;
  const htX = x + pad + 0.5 * (width - pad * 2);
  svg += `<line x1="${htX}" y1="${y + 4}" x2="${htX}" y2="${y + height - 10}" stroke="#3a4a6a" stroke-width="1" stroke-dasharray="3,3"/>`;
  const ht = htScoreLabel(_match);
  if (ht) svg += `<text x="${htX}" y="${y + 10}" text-anchor="middle" font-size="8" fill="#8a9ab0" font-family="${mono}">${escapeXmlText(ht)}</text>`;
  svg += `<text x="${x + pad}" y="${y + height - 1}" font-size="9" fill="#5a6f8c" font-family="${mono}">0'</text>`;
  svg += `<text x="${x + width / 2}" y="${y + height - 1}" text-anchor="middle" font-size="9" fill="#5a6f8c" font-family="${mono}">45'</text>`;
  svg += `<text x="${x + width - pad}" y="${y + height - 1}" text-anchor="end" font-size="9" fill="#5a6f8c" font-family="${mono}">90'</text>`;
  const plain = markers.filter(m => !m.hasGoal);
  const goals = markers.filter(m => m.hasGoal);
  [...plain, ...goals].forEach(m => {
    const fill = m.hasGoal ? GOLD : m.col;
    if (m.setPiece) svg += `<circle cx="${m.x}" cy="${m.y}" r="${m.r + 2}" fill="none" stroke="${fill}" stroke-width="1" opacity=".45"/>`;
    if (m.idx === _pinnedIdx) svg += `<circle cx="${m.x}" cy="${m.y}" r="${m.r + 3.5}" fill="none" stroke="#e4e9f5" stroke-width="1.5"/>`;
    svg += `<circle cx="${m.x}" cy="${m.y}" r="${m.r}" fill="${fill}" opacity=".9"/>`;
    if (m.hasGoal) svg += `<text x="${m.x}" y="${m.y}" text-anchor="middle" dominant-baseline="central" font-size="${m.r + 3}">⚽</text>`;
  });
  return `${svg}</g>`;
}

function scorerGroupText(entries) {
  return entries.slice(0, 2).map(entry => {
    const player = truncateDisplay(entry.name, 48).trim().split(/\s+/).filter(Boolean).at(-1) || '?';
    const minutes = entry.mins.map(item => `${item.minute}'${item.isPenalty ? ' pen' : ''}`).join(', ');
    return `${player} (${minutes})`;
  }).join(' · ');
}

function renderFullViewLeftColumn() {
  const homeTeam = truncateDisplay(_match.meta?.homeTeam || _currentScrape.homeTeam || 'Home', 28);
  const awayTeam = truncateDisplay(_match.meta?.awayTeam || _currentScrape.awayTeam || 'Away', 28);
  const finalScore = _match.meta?.finalScore;
  const score = finalScore ? `${finalScore.home ?? 0} – ${finalScore.away ?? 0}` : 'vs';
  const scrapedAt = Number.isFinite(_currentScrape.scrapedAt)
    ? new Date(_currentScrape.scrapedAt).toLocaleTimeString()
    : 'unknown';
  const scorers = buildScorers(_match);
  const scorerGroups = groupByPlayer(scorers, item => item.scorer);
  const assistGroups = groupByPlayer(scorers.filter(item => item.assist?.name), item => item.assist);
  const homeScorers = scorerGroupText(scorerGroups.filter(item => item.teamSide === 'home'));
  const awayScorers = scorerGroupText(scorerGroups.filter(item => item.teamSide === 'away'));
  const homeAssists = scorerGroupText(assistGroups.filter(item => item.teamSide === 'home'));
  const awayAssists = scorerGroupText(assistGroups.filter(item => item.teamSide === 'away'));
  const h = _match.opportunities.filter(item => item.teamSide === 'home').length;
  const a = _match.opportunities.filter(item => item.teamSide === 'away').length;
  const g = _match.opportunities.filter(item => item.hasGoal).length;
  const pill = (x, width, label, filter) => {
    const active = _teamFilter === filter;
    return `<rect x="${x}" y="214" width="${width}" height="24" rx="12" fill="${active ? '#1a2540' : 'transparent'}" stroke="${active ? '#4a5a7a' : '#2a3a5a'}"/>` +
      `<text x="${x + width / 2}" y="230" text-anchor="middle" fill="${active ? '#e4e9f5' : '#8a9ab0'}" font-size="11" font-weight="${active ? '700' : '400'}" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(label)}</text>`;
  };

  return `<g data-export-section="left-workspace">` +
    `<rect x="0" y="0" width="600" height="1080" fill="#090f1e"/>` +
    `<text x="300" y="17" text-anchor="middle" fill="#5a6f8c" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" letter-spacing="1">scraped ${escapeXmlText(scrapedAt)}</text>` +
    `<text x="10" y="45" fill="${HC}" font-size="14" font-weight="700" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(homeTeam)}</text>` +
    `<text x="300" y="45" text-anchor="middle" fill="#e4e9f5" font-size="20" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" letter-spacing="3">${escapeXmlText(score)}</text>` +
    `<text x="590" y="45" text-anchor="end" fill="${AC}" font-size="14" font-weight="700" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(awayTeam)}</text>` +
    `<text x="10" y="68" fill="${HC}" font-size="11" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(truncateDisplay(homeScorers, 48))}</text>` +
    `<text x="590" y="68" text-anchor="end" fill="${AC}" font-size="11" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(truncateDisplay(awayScorers, 48))}</text>` +
    `<text x="10" y="88" fill="#8a9ab0" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(truncateDisplay(homeAssists ? `Assists: ${homeAssists}` : '', 52))}</text>` +
    `<text x="590" y="88" text-anchor="end" fill="#8a9ab0" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(truncateDisplay(awayAssists ? `Assists: ${awayAssists}` : '', 52))}</text>` +
    `<line x1="10" y1="104" x2="590" y2="104" stroke="#1a2540"/>` +
    `<text x="10" y="130" fill="#9fb0c4" font-size="14" font-weight="700" font-family="ui-sans-serif, system-ui, sans-serif" letter-spacing="1">FW ANALYSER · LOCAL</text>` +
    `<text x="590" y="130" text-anchor="end" fill="#5a6f8c" font-size="9" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">SESSION-ONLY · FULL VIEW JPG</text>` +
    `<line x1="0" y1="145" x2="600" y2="145" stroke="#1a2540"/>` +
    `<text x="18" y="177" fill="#e4e9f5" font-size="11" font-family="ui-sans-serif, system-ui, sans-serif" letter-spacing="1">OPPORTUNITIES</text>` +
    `<text x="122" y="177" fill="#8a9ab0" font-size="11" font-family="ui-sans-serif, system-ui, sans-serif" letter-spacing="1">STATISTICS</text>` +
    `<text x="204" y="177" fill="#8a9ab0" font-size="11" font-family="ui-sans-serif, system-ui, sans-serif" letter-spacing="1">PHASES</text>` +
    `<text x="262" y="177" fill="#8a9ab0" font-size="11" font-family="ui-sans-serif, system-ui, sans-serif" letter-spacing="1">TACTICS</text>` +
    `<text x="314" y="177" fill="#8a9ab0" font-size="11" font-family="ui-sans-serif, system-ui, sans-serif" letter-spacing="1">ANALYSIS</text>` +
    `<text x="384" y="177" fill="#8a9ab0" font-size="11" font-family="ui-sans-serif, system-ui, sans-serif" letter-spacing="1">NARRATIVE</text>` +
    `<text x="462" y="177" fill="#8a9ab0" font-size="11" font-family="ui-sans-serif, system-ui, sans-serif" letter-spacing="1">TELEMETRY</text>` +
    `<line x1="10" y1="193" x2="112" y2="193" stroke="${HC}" stroke-width="2"/>` +
    `<line x1="0" y1="194" x2="600" y2="194" stroke="#1a2540"/>` +
    pill(10, 82, `Both (${_match.opportunities.length})`, 'both') +
    pill(100, 92, `Home (${h})`, 'home') +
    pill(200, 92, `Away (${a})`, 'away') +
    `<text x="590" y="230" text-anchor="end" fill="#5a6f8c" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif">${g} goal${g === 1 ? '' : 's'} · pinned detail shown</text>` +
    `<line x1="0" y1="246" x2="600" y2="246" stroke="#1a2540"/>` +
    renderExportTimeline(0, 250, 600, 58) +
    `<line x1="0" y1="312" x2="600" y2="312" stroke="#1a2540"/>` +
    renderFullViewOpportunityList(0, 316, 600, 698) +
    `<line x1="0" y1="1018" x2="600" y2="1018" stroke="#1a2540"/>` +
    `<circle cx="12" cy="1037" r="4" fill="${HC}"/><text x="22" y="1041" fill="#8a9ab0" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif">HOME</text>` +
    `<circle cx="72" cy="1037" r="4" fill="${AC}"/><text x="82" y="1041" fill="#8a9ab0" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif">AWAY</text>` +
    `<circle cx="132" cy="1037" r="4" fill="${CLR}"/><text x="142" y="1041" fill="#8a9ab0" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif">CLEARED</text>` +
    `<circle cx="222" cy="1037" r="4" fill="${GOLD}"/><text x="232" y="1041" fill="#8a9ab0" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif">GOAL</text>` +
    `<circle cx="282" cy="1037" r="4" fill="#9aa5b5"/><text x="292" y="1041" fill="#8a9ab0" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif">SAVED</text>` +
    `<text x="10" y="1063" fill="#5a6f8c" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif">┄ DASHED = COUNTER / RESTART · PK = PENALTY SPOT</text>` +
    `</g>`;
}

function fullViewRouteSections(opp) {
  return getPossessionPaths(opp).map(path => {
    const chain = summarizePath(path);
    const rows = [];
    if (chain.sP && chain.mP) rows.push({
      route: `${chain.sName ? exportPersonLabel({ name: chain.sName, position: chain.sP }) : chain.sP} → ${chain.mName ? exportPersonLabel({ name: chain.mName, position: chain.mP }) : chain.mP}`,
      type: 'Start', quality: chain.sQ,
    });
    if (chain.pbP && chain.rP) rows.push({
      route: `${chain.pbName ? exportPersonLabel({ name: chain.pbName, position: chain.pbP }) : chain.pbP} → ${chain.rName ? exportPersonLabel({ name: chain.rName, position: chain.rP }) : chain.rP}`,
      type: chain.isLongBall ? 'Long Ball' : 'Mid Action', quality: chain.pbQ,
    });
    if (chain.shotQ) rows.push({
      route: `${chain.shName ? exportPersonLabel({ name: chain.shName, position: chain.shP }) : chain.shP || '?'} → ${chain.gkName ? exportPersonLabel({ name: chain.gkName, position: 'GK' }) : 'GK'}`,
      type: chain.directShot ? 'Mid Action' : 'PB Action', quality: chain.shotQ,
    });
    return {
      kind: path.kind,
      side: path.side,
      team: path.side === 'home' ? _match.meta?.homeTeam : _match.meta?.awayTeam,
      rows,
    };
  }).filter(section => section.rows.length);
}

function renderFullViewRightColumn(opp) {
  const x = 1530, width = 380;
  const sections = opp ? fullViewRouteSections(opp) : [];
  const routeCount = sections.reduce((sum, section) => sum + section.rows.length, 0);
  const detailHeight = opp
    ? Math.max(110, Math.min(310, 48 + sections.length * 27 + routeCount * 25))
    : 138;
  let chain = `<g data-export-section="chain-detail">` +
    `<rect x="${x}" y="10" width="${width}" height="${detailHeight}" rx="7" fill="#040912" fill-opacity=".95" stroke="#1a2540"/>` +
    `<text x="${x + 12}" y="34" fill="#8a9ab0" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" letter-spacing="2">CHAIN DETAIL</text>`;
  let cursor = 52;
  if (!opp) {
    chain += `<text x="${x + 12}" y="78" fill="#9fb0c4" font-size="13" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">No possession pinned.</text>` +
      `<text x="${x + 12}" y="102" fill="#5a6f8c" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">Pin a possession to include its paths</text>` +
      `<text x="${x + 12}" y="120" fill="#5a6f8c" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">and narrative in this full-view export.</text>`;
  } else if (!sections.length) {
    chain += `<text x="${x + 12}" y="78" fill="#9fb0c4" font-size="13" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">No bounded route summary available.</text>` +
      `<text x="${x + 12}" y="102" fill="#5a6f8c" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">The source narrative remains below.</text>`;
  } else {
    sections.forEach(section => {
      const color = section.side === 'home' ? HC : AC;
      const label = section.kind === 'counterattack' ? 'COUNTER PATH' : 'STARTING PATH';
      chain += `<text x="${x + 12}" y="${cursor}" fill="${color}" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" letter-spacing="1">${escapeXmlText(`${label} · ${truncateDisplay(section.team || section.side, 28)}`)}</text>` +
        `<line x1="${x + 12}" y1="${cursor + 7}" x2="${x + width - 12}" y2="${cursor + 7}" stroke="${color}" stroke-opacity=".35"/>`;
      cursor += 25;
      section.rows.forEach(row => {
        chain += `<text x="${x + 12}" y="${cursor}" fill="${color}" font-size="12" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(truncateDisplay(row.route, 39))}</text>` +
          `<text x="${x + width - 48}" y="${cursor}" text-anchor="end" fill="#8a9ab0" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(row.type)}</text>` +
          `<text x="${x + width - 12}" y="${cursor}" text-anchor="end" fill="${row.quality ? tierColor(qualityLabel(row.quality)) : '#8a9ab0'}" font-size="12" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(row.quality ?? '')}</text>`;
        cursor += 24;
      });
    });
  }
  chain += `</g>`;

  const narrativeY = 20 + detailHeight;
  const narrativeHeight = 1050 - narrativeY;
  const maxNarrativeLines = Math.max(4, Math.floor((narrativeHeight - 48) / 19));
  const narrativeLines = [];
  for (const rawLine of opp?.rawLines || []) {
    const heading = /^(?:Minute\b|\[[0-9]+-[0-9]+\]$|Opportunity for\b|Midfield$|Penalty Box$|Goal Attempt$|Counter attack$|Free Kick$|Corner$)/i.test(String(rawLine).trim());
    const color = heading ? (/^(?:Counter attack|Free Kick|Corner)/i.test(String(rawLine).trim()) ? AC : '#9fb0c4') : '#cdd6e5';
    for (const line of wrapExportText(rawLine, 48, 3)) {
      if (narrativeLines.length >= maxNarrativeLines) break;
      narrativeLines.push({ line, color });
    }
    if (narrativeLines.length >= maxNarrativeLines) break;
  }
  if (opp?.rawLines?.length && narrativeLines.length >= maxNarrativeLines) {
    narrativeLines[narrativeLines.length - 1] = { line: '… narrative continues', color: '#5a6f8c' };
  }
  if (!narrativeLines.length) {
    narrativeLines.push({
      line: opp ? 'No narrative lines were available for this possession.' : 'Pin a possession to show its narrative.',
      color: '#5a6f8c',
    });
  }
  const narrativeText = narrativeLines.map(({ line, color }, index) =>
    `<text x="${x + 12}" y="${narrativeY + 34 + index * 19}" fill="${color}" font-size="12" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(line)}</text>`
  ).join('');
  return chain + `<g data-export-section="narrative">` +
    `<rect x="${x}" y="${narrativeY + 8}" width="${width}" height="${narrativeHeight - 8}" rx="7" fill="#050b14" fill-opacity=".95" stroke="#1a2540"/>` +
    narrativeText + `</g>`;
}

function buildFullViewExportSvg() {
  const { width, height } = exportDimensions('full-view');
  const pinned = Number.isSafeInteger(_pinnedIdx) ? _match.opportunities[_pinnedIdx] : null;
  const visibleOpps = _match.opportunities.filter(opp =>
    _teamFilter === 'both' || opp.teamSide === _teamFilter);
  const homeData = buildBaseFlow(visibleOpps, 'home');
  const awayData = buildBaseFlow(visibleOpps, 'away');
  const showHome = _teamFilter !== 'away' || visibleOpps.some(opp =>
    getPossessionPaths(opp).some(path => path.side === 'home'));
  const showAway = _teamFilter !== 'home' || visibleOpps.some(opp =>
    getPossessionPaths(opp).some(path => path.side === 'away'));
  const homeFlow = showHome ? renderBaseFlow(homeData.edgeCounts, homeData.nodeCounts, 'home') : '';
  const awayFlow = showAway ? renderBaseFlow(awayData.edgeCounts, awayData.nodeCounts, 'away') : '';
  const highlight = pinned ? renderPossessionHighlight(pinned) : '';
  const flowOpacity = pinned ? '.15' : '1';
  const viewLabel = pinned ? `PINNED POSSESSION ${_pinnedIdx + 1}` : 'WHOLE MATCH';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" data-export-scope="full-view">` +
    `<rect width="${width}" height="${height}" fill="#060d18"/>` +
    renderArrowDefs() +
    renderFullViewLeftColumn() +
    `<line x1="600" y1="0" x2="600" y2="1080" stroke="#1a2540"/>` +
    `<text x="1060" y="31" text-anchor="middle" fill="#9fb0c4" font-size="13" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" letter-spacing="2">FULL ANALYSER VIEW · ${escapeXmlText(viewLabel)}</text>` +
    `<text x="1060" y="52" text-anchor="middle" fill="#5a6f8c" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(_teamFilter.toUpperCase())} STARTING OPPORTUNITIES · JPG PERSISTS AFTER CLEAR</text>` +
    `<g transform="translate(775 65) scale(1.14)">${renderPitchOutline()}` +
      `<g opacity="${flowOpacity}">${homeFlow}${awayFlow}</g>${highlight}</g>` +
    renderFullViewRightColumn(pinned) +
    `<text x="1060" y="1065" text-anchor="middle" fill="#5a6f8c" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">Paired paths use the report parser’s existing CA boundary; no new analysis formula is applied.</text>` +
    `</svg>`;
}

function assertSelfContainedExportSvg(svg) {
  const svgWithoutFixedUrls = svg
    .replace(/url\(#fw-arrow-(?:home|away|goal|neutral|intercept)\)/g, '');
  if (svg.length > 1_000_000 || /<(?:foreignObject|image)\b|<(?!svg\b)[^>]+\b(?:xlink:)?href\s*=|<[^>]+\b(?:style|fill|stroke|filter|mask|clip-path)="[^"]*\burl\s*\(/i.test(svgWithoutFixedUrls)) {
    throw new Error('EXPORT_SVG_INVALID: The local presentation did not pass its self-contained SVG check.');
  }
}

function buildExportSvg(scope) {
  if (!_match?.opportunities?.length || !_currentScrape?.url) {
    throw new Error('NO_EXPORTABLE_MATCH: Scrape a valid match before exporting.');
  }
  if (!['full-view', 'overview', 'possession'].includes(scope)) {
    throw new Error('EXPORT_SVG_INVALID: Choose a valid export scope.');
  }
  if (scope === 'full-view') {
    const fullViewSvg = buildFullViewExportSvg();
    assertSelfContainedExportSvg(fullViewSvg);
    return fullViewSvg;
  }
  const opp = scope === 'possession' ? _match.opportunities[_pinnedIdx] : null;
  if (scope === 'possession' && !opp) {
    throw new Error('NO_PINNED_POSSESSION: Click a possession before exporting it.');
  }

  const fs = _match.meta?.finalScore;
  const score = fs ? `${fs.home ?? 0} – ${fs.away ?? 0}` : 'vs';
  const homeTeam = truncateDisplay(_match.meta?.homeTeam || _currentScrape.homeTeam || 'Home', 20);
  const awayTeam = truncateDisplay(_match.meta?.awayTeam || _currentScrape.awayTeam || 'Away', 20);
  const homeFlow = renderBaseFlow(_hFlowData?.edgeCounts || safeDict(), _hFlowData?.nodeCounts || safeDict(), 'home');
  const awayFlow = renderBaseFlow(_aFlowData?.edgeCounts || safeDict(), _aFlowData?.nodeCounts || safeDict(), 'away');
  const highlight = opp ? renderPossessionHighlight(opp) : '';
  const flowOpacity = opp ? '.16' : '1';
  const summary = exportSummaryLines(scope, opp).map(([label, value], index) => {
    const y = 335 + index * 58;
    return `<text x="790" y="${y}" fill="#71839b" font-size="19" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" letter-spacing="1">${escapeXmlText(label)}</text>` +
      `<text x="790" y="${y + 26}" fill="#e4e9f5" font-size="25" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(truncateDisplay(value, 42))}</text>`;
  }).join('');

  const { width, height } = exportDimensions(scope);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<rect width="${width}" height="${height}" fill="#060d18"/>` +
    renderArrowDefs() +
    `<text x="80" y="78" fill="#8a9ab0" font-size="22" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" letter-spacing="4">FINALWHISTLE MATCH ANALYSER · LOCAL</text>` +
    `<text x="80" y="135" fill="${HC}" font-size="30" font-weight="700" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(homeTeam)}</text>` +
    `<text x="800" y="135" text-anchor="middle" fill="#e4e9f5" font-size="38" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(score)}</text>` +
    `<text x="1520" y="135" text-anchor="end" fill="${AC}" font-size="30" font-weight="700" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXmlText(awayTeam)}</text>` +
    `<line x1="80" y1="165" x2="1520" y2="165" stroke="#1a2540" stroke-width="2"/>` +
    `<g transform="translate(90 210) scale(1.12)">${renderPitchOutline()}` +
      `<g opacity="${flowOpacity}">${homeFlow}${awayFlow}</g>${highlight}</g>` +
    `<rect x="750" y="235" width="770" height="700" rx="18" fill="#091321" stroke="#1a2540" stroke-width="2"/>` +
    `<text x="790" y="290" fill="#9fb0c4" font-size="25" font-weight="700" font-family="ui-sans-serif, system-ui, sans-serif">${scope === 'overview' ? 'MATCH OVERVIEW' : 'PINNED POSSESSION'}</text>` +
    summary +
    `<text x="80" y="1180" fill="#5a6f8c" font-size="17" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">Paired counter paths visualize the report parser’s existing CA boundary; no new match-analysis formula is applied.</text>` +
    `</svg>`;

  assertSelfContainedExportSvg(svg);
  return svg;
}

async function createExportJpeg(scope) {
  const svg = buildExportSvg(scope);
  const { width, height } = exportDimensions(scope);
  const filename = buildExportFilename(
    _currentScrape.url,
    scope,
    scope === 'possession' || (scope === 'full-view' && Number.isSafeInteger(_pinnedIdx))
      ? _pinnedIdx
      : null,
  );
  const svgUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const image = new Image();
    image.src = svgUrl;
    try { await image.decode(); }
    catch { throw new Error('EXPORT_RASTER_FAILED: The browser could not decode the local SVG presentation.'); }
    if (image.naturalWidth !== width || image.naturalHeight !== height) {
      throw new Error('EXPORT_RASTER_FAILED: The local presentation has unexpected dimensions.');
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('EXPORT_RASTER_FAILED: A local canvas could not be created.');
    context.fillStyle = '#060d18';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob || blob.type !== 'image/jpeg' || blob.size < 1_000 || blob.size > EXPORT_MAX_BYTES) {
      throw new Error('EXPORT_ENCODING_FAILED: The browser did not create a bounded JPG.');
    }
    return { blob, filename, svg };
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

async function saveJpg() {
  const scope = $('export-scope').value;
  $('btn-save-jpg').disabled = true;
  $('export-scope').disabled = true;
  $('status').textContent = 'Building JPG…';
  try {
    const { blob, filename } = await createExportJpeg(scope);
    const jpegUrl = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = jpegUrl;
      anchor.download = filename;
      anchor.hidden = true;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      await new Promise(resolve => setTimeout(resolve, 0));
    } finally {
      URL.revokeObjectURL(jpegUrl);
    }
    $('status').textContent = 'JPG download started';
  } catch (error) {
    $('status').textContent = 'Export failed';
    showErrors([String(error?.message || 'EXPORT_FAILED: The JPG could not be created.')]);
  } finally {
    updateExportControls();
  }
}

function resetViewer(message = 'Scrape a match to begin') {
  _hoveredIdx = null;
  _pinnedIdx = null;
  _teamFilter = 'both';
  _match = null;
  _currentScrape = null;
  _statusEvents = null;
  _statusCache.clear();
  $('errors').replaceChildren();
  $('meta-bar').replaceChildren();
  $('meta-bar').style.display = 'none';
  $('opp-summary').replaceChildren();
  $('opp-summary').style.display = 'none';
  $('tabs').style.display = 'none';
  const noData = document.createElement('div');
  noData.className = 'no-data';
  noData.textContent = message;
  $('opp-list').replaceChildren(noData);
  $('timeline-wrap').style.display = 'none';
  $('timeline-wrap').replaceChildren();
  $('raw-narrative-box').textContent = '';
  $('raw-telemetry-box').textContent = '';
  $('panel-stats').replaceChildren();
  $('panel-phases').replaceChildren();
  $('panel-squad').replaceChildren();
  _hFlowData = null;
  _aFlowData = null;
  buildBasePitch();
  $('pass-summary').style.display = 'none';
  $('pass-summary').replaceChildren();
  $('raw-panel').style.display = 'none';
  $('raw-text').textContent = '';
  $('export-scope').value = 'full-view';
  updateExportControls();
}

async function sendFlow(type) {
  if (!_hasRuntime || !_flowId || !_flowNonce) {
    throw new Error('NO_FLOW: Open a FinalWhistle match report and click the extension toolbar icon.');
  }
  const raw = await extensionApi.runtime.sendMessage({
    version: CONTRACT_VERSION,
    type,
    flowId: _flowId,
    nonce: _flowNonce,
  });
  const response = validateWorkerResponse(raw, _boundUrl);
  if (!response.ok) {
    const error = new Error(response.error.message);
    error.code = response.error.code;
    throw error;
  }
  return response;
}

async function performFlow(type, busyLabel) {
  $('status').textContent = busyLabel;
  $('btn-scrape').disabled = true;
  $('btn-load').disabled = true;
  try {
    const response = await sendFlow(type);
    render(response.result);
    $('status').textContent = response.result.ok
      ? (type === 'FLOW_GET' ? 'Loaded' : 'OK')
      : `${response.result.errors.length} error(s)`;
  } catch (error) {
    showErrors([String(error?.message || 'The session flow failed.')]);
    $('status').textContent = error?.code === 'EXPIRED_FLOW' ? 'Expired' : 'Error';
  } finally {
    $('btn-scrape').disabled = false;
    $('btn-load').disabled = false;
  }
}

$('btn-scrape').addEventListener('click', () => {
  void performFlow('FLOW_SCRAPE', 'Scraping…');
});

$('btn-load').addEventListener('click', () => {
  void performFlow('FLOW_GET', 'Loading…');
});

$('btn-whole').addEventListener('click', () => {
  _hoveredIdx = null;
  _pinnedIdx = null;
  document.querySelectorAll('.step-block').forEach(block => block.classList.remove('open'));
  refreshPossessionFocus();
});

$('export-scope').addEventListener('change', updateExportControls);
$('btn-save-jpg').addEventListener('click', () => { void saveJpg(); });

$('btn-clear').addEventListener('click', async () => {
  try {
    if (_hasRuntime && _flowId && _flowNonce) await sendFlow('FLOW_CLEAR');
  } catch {
    // The flow may already have expired. Local UI is still cleared safely.
  }
  resetViewer('Session data cleared. Return to the match report and click the toolbar icon for another scrape.');
  $('status').textContent = 'Cleared';
  $('btn-scrape').disabled = true;
  $('btn-load').disabled = true;
});

$('btn-guide').addEventListener('click', () => {
  showErrors([], [
    'SAFE_WORKFLOW: Open a completed https://www.finalwhistle.org/en/match/{UUID} report, then click this extension\'s toolbar icon. Each viewer is bound to that one tab and match.',
  ]);
  $('status').textContent = 'How to use';
});

// Local rendering fixture hook. It is available only over file:// or the exact
// loopback fixture origin and never in a packaged extension production context.
if (_isLocalFixture) {
  globalThis.FWMatchAnalyserTest = Object.freeze({
    render,
    reset: resetViewer,
    getMatch: () => _match,
    getState: () => Object.freeze({ hoveredIdx: _hoveredIdx, pinnedIdx: _pinnedIdx }),
    buildExportSvg,
    createExportJpeg,
  });
  $('status').textContent = 'Local fixture mode';
} else if (_launchParams.get('state') === 'wrong-page') {
  showErrors([
    'WRONG_PAGE: Open a completed https://www.finalwhistle.org/en/match/{UUID} report, then click the extension toolbar icon. No page controls were clicked.',
  ]);
  $('status').textContent = 'Wrong page';
  $('btn-scrape').disabled = true;
  $('btn-load').disabled = true;
} else if (_launchParams.get('state') === 'internal-error') {
  showErrors(['SCRAPE_FAILURE: The analyser could not create a safe session flow. No page data was stored.']);
  $('status').textContent = 'Error';
  $('btn-scrape').disabled = true;
  $('btn-load').disabled = true;
} else if (_launchParams.get('autoscrape') === '1' && _flowId && _flowNonce) {
  void performFlow('FLOW_SCRAPE', 'Scraping…');
} else if (_flowId && _flowNonce) {
  void performFlow('FLOW_GET', 'Loading…');
} else {
  showErrors([
    'WRONG_PAGE: This viewer is not bound to a match. Open a completed match report and click the extension toolbar icon.',
  ]);
  $('status').textContent = 'No match bound';
  $('btn-scrape').disabled = true;
  $('btn-load').disabled = true;
}
