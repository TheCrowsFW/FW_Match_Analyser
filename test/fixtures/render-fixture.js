'use strict';

const frame = document.getElementById('viewer');
const status = document.getElementById('fixture-status');

function nextPaint(win) {
  return new Promise(resolve => {
    // Double-rAF is the real-paint signal in interactive Chrome. Some embedded/
    // automation contexts never fire requestAnimationFrame at all (no active paint
    // loop — observed 2026-08-14 driving this fixture over the loopback origin), which
    // hung every await here forever. The timeout floor keeps the fixture honest there:
    // DOM mutations in the viewer are synchronous, so once handlers/microtasks have
    // flushed the assertions below see the same state a paint would.
    const timer = win.setTimeout(resolve, 120);
    win.requestAnimationFrame(() => win.requestAnimationFrame(() => {
      win.clearTimeout(timer);
      resolve();
    }));
  });
}

function dispatchMouse(win, node, type, relatedTarget) {
  node.dispatchEvent(new win.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    relatedTarget,
  }));
}

async function inspectJpeg(win, blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const objectUrl = win.URL.createObjectURL(blob);
  try {
    const image = new win.Image();
    // load-event based rather than image.decode(): decode() never settles in some
    // embedded/automation Chromium contexts (observed 2026-08-14 driving this fixture
    // over the sanctioned loopback origin), silently hanging the whole run. The load
    // event still proves the bytes parse as an image and populates naturalWidth/Height.
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('exported JPEG failed to load as an image'));
      image.src = objectUrl;
    });
    return {
      type: blob.type,
      byteLength: bytes.length,
      startsWithJpegSignature: bytes.length >= 3 &&
        bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
      endsWithJpegSignature: bytes.length >= 2 &&
        bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9,
      width: image.naturalWidth,
      height: image.naturalHeight,
    };
  } finally {
    win.URL.revokeObjectURL(objectUrl);
  }
}

function normaliseExportResult(result) {
  const blob = result?.blob || result;
  if (!blob || typeof blob.arrayBuffer !== 'function') {
    throw new Error('JPEG export did not return a Blob (or an object containing one).');
  }
  return {
    blob,
    filename: typeof result?.filename === 'string' ? result.filename : '',
  };
}

function exportSvgIsSelfContained(svg) {
  const withoutSvgNamespace = svg.replaceAll('http://www.w3.org/2000/svg', '');
  const openingTags = [...withoutSvgNamespace.matchAll(/<[^>]+>/g)].map(match => match[0]);
  const rawHostileOpeners = [
    '<img id="team-injected"',
    '<img id="player-injected"',
    '<script id="away-injected"',
    '<svg id="value-injected"',
    '<svg id="warning-injected"',
  ];
  return {
    noForeignObject: !/<foreignObject\b/i.test(svg),
    noImageElement: !/<image(?:\s|>)/i.test(svg),
    noHref: !/\b(?:xlink:)?href\s*=/i.test(svg),
    noExternalUrl: openingTags.every(tag => !/(?:https?:|\/\/)/i.test(tag)),
    noRawHostileMarkup: rawHostileOpeners.every(opener => !svg.includes(opener)),
  };
}

let _fixtureStarted = false;
async function runFixture() {
  if (_fixtureStarted) return;
  _fixtureStarted = true;
  // Progress marker for diagnosing a mid-flight hang (an await that never settles
  // leaves the last completed step name behind in document.body.dataset.fixtureStep).
  const step = name => { document.body.dataset.fixtureStep = name; };
  try {
    step('hook');
    const win = frame.contentWindow;
    const doc = frame.contentDocument;
    const hook = win.FWMatchAnalyserTest;
    if (!hook) throw new Error('Local test hook was not exposed.');
    for (const method of ['render', 'buildExportSvg', 'createExportJpeg']) {
      if (typeof hook[method] !== 'function') {
        throw new Error(`Local test hook is missing ${method}().`);
      }
    }

    const statistics = Object.create(null);
    Object.defineProperty(statistics, '<img id="stat-injected" src=x onerror="document.body.dataset.xss=1">', {
      enumerable: true,
      value: { home: '<svg id="value-injected" onload="document.body.dataset.xss=1">', away: '4' },
    });
    Object.defineProperty(statistics, '__proto__', {
      enumerable: true,
      value: { home: '1', away: '2' },
    });

    const hostileTeam = 'Home url(evil) <img id="team-injected" href="https://evil.invalid/x" src=x onerror="document.body.dataset.xss=1">';
    const hostileAwayTeam = 'Away & <script id="away-injected">alert(1)</script>';
    const hostilePlayer = '<img id="player-injected" src=x onerror="document.body.dataset.xss=1">';
    const narrative = [
      'Minute 10',
      '[0-0]',
      `Opportunity for ${hostileTeam}.`,
      'Midfield',
      `${hostilePlayer} [RB] attempted low constructor pass to constructor [CM]`,
      'toString [DM] got weak assistance, and was close.',
      'constructor [CM] made good reception and took control of the ball.',
      'Penalty Box',
      'constructor [CM] attempted low risky pass to Forward [FW]',
      'Defender [CB] got decent assistance, and was in decent position.',
      'Forward [FW] made good reception, Defender [CB] made weak tackle.',
      'Forward [FW] took control of the ball.',
      'Goal Attempt',
      'Forward [FW] made superb shot.',
      'Keeper [GK] was fooled.',
      'GOAL!',
      '[1-0]',
      // A material tactical change between the two opportunities: away now has two
      // tactical phases (kickoff + this change), exercising the Tactics tab's event list
      // and the Analysis tab's phase comparison — with a hostile team name flowing
      // through both panels' escaping.
      'Minute 60',
      '[1-0]',
      `${hostileAwayTeam} - Issued order- Change mentality to ATTACKING`,
      'Minute 70',
      '[1-0]',
      `Opportunity for ${hostileAwayTeam}.`,
      'Midfield',
      'Away Runner [RWB] attempted low good pass to Away Wing [RW]',
      'Home Marker [LB] got poor assistance, and was close.',
      'Away Wing [RW] made excellent reception and took control of the ball.',
      'Penalty Box',
      'Away Wing [RW] attempted low good pass to Away Striker [FW]',
      'Home Centre Back [CB] got decent assistance, and was in decent position.',
      'Away Striker [FW] made good reception, Home Centre Back [CB] made weak tackle.',
      'Away Striker [FW] took control of the ball.',
      'Goal Attempt',
      'Away Striker [FW] made superb shot.',
      'Home Keeper [GK] managed to get hold of the ball.',
      'Counter attack',
      'Penalty Box',
      'Home Keeper [GK] attempted low decent pass to Home Striker [FW]',
      'Away Centre Back [CB] got good assistance, and was in decent position.',
      'Home Striker [FW] made good reception, Away Centre Back [CB] made weak tackle.',
      'Home Striker [FW] took control of the ball.',
      'Goal Attempt',
      'Home Striker [FW] made superb shot.',
      'Away Keeper [GK] was fooled.',
      'GOAL!',
      '[2-0]',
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
      "70' - A - O_MID_START",
      "70' - A - V_PASS - (60)",
      "70' - H - V_ASSISTANCE - (30)",
      "70' - A - V_RECEPTION - (70)",
      "70' - A - V_PASS - (58)",
      "70' - H - V_ASSISTANCE - (45)",
      "70' - A - V_RECEPTION - (62)",
      "70' - H - V_TACKLING - (30)",
      "70' - A - V_SHOT - (68)",
      "70' - H - V_REFLEX - (82)",
      "70' - H - E_COUNTER_ATTACK",
      "70' - H - V_PASS - (50)",
      "70' - A - V_ASSISTANCE - (40)",
      "70' - H - V_RECEPTION - (60)",
      "70' - A - V_TACKLING - (35)",
      "70' - H - V_SHOT - (75)",
      "70' - A - V_REFLEX - (25)",
      "70' - H - E_GOAL",
    ].join('\n');

    const payload = {
      version: 2,
      ok: false,
      stage: 'complete',
      errors: ['Hostile error <img id="error-injected" src=x onerror="document.body.dataset.xss=1">'],
      warnings: ['Hostile warning <svg id="warning-injected" onload="document.body.dataset.xss=1">'],
      narrative,
      telemetry,
      statistics,
      initialTactics: {
        home: {
          mentality: 'NORMAL', style: 'THROUGH_BALLS', marking: 'ZONE',
          defenceFocus: 'NORMAL', preferredSide: 'NORMAL',
        },
        away: {
          mentality: 'NORMAL', style: 'SHORT_PASSES', marking: 'MAN_TO_MAN',
          defenceFocus: 'NORMAL', preferredSide: 'LEFT_RIGHT',
        },
      },
      homeTeam: hostileTeam,
      awayTeam: hostileAwayTeam,
      url: 'https://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000',
      scrapedAt: Date.now(),
    };
    // Match chrome.runtime's structured-clone boundary: create the received
    // object in the viewer realm before handing it to the renderer.
    step('render');
    hook.render(win.JSON.parse(JSON.stringify(payload)));
    await nextPaint(win);
    step('rendered');

    const forbiddenIds = [
      'stat-injected', 'value-injected', 'team-injected', 'player-injected',
      'error-injected', 'warning-injected', 'away-injected',
    ];
    const injected = forbiddenIds.filter(id => doc.getElementById(id));

    // Scoped to the Opportunities list: the Analysis tab's defensive-breakdown rows
    // reuse the same .opp-row class for shared hover/click delegation, so unscoped
    // .opp-row selectors would now also count those.
    const rowAt = idx => doc.querySelector(`#opp-list .opp-row[data-idx="${idx}"]`);
    const ordinaryRow = rowAt(0);
    const counterRow = rowAt(1);
    if (!ordinaryRow || !counterRow) throw new Error('Expected both opportunity rows.');

    // Hover the counter opportunity, click it to pin, then leave the row. The
    // paired primary/counter paths must remain visible after mouseout.
    dispatchMouse(win, counterRow, 'mouseover', doc.body);
    counterRow.click();
    dispatchMouse(win, counterRow, 'mouseout', doc.body);
    await nextPaint(win);

    const pinnedCounterRow = rowAt(1);
    const pinnedGroups = [...doc.querySelectorAll('#chain-highlight [data-path]')];
    const pinnedPrimary = pinnedGroups.find(node => node.dataset.path === 'primary');
    const pinnedCounter = pinnedGroups.find(node => node.dataset.path === 'counterattack');
    const pinnedSides = new Set(pinnedGroups.map(node => node.dataset.side));

    // Hovering the ordinary opportunity is a temporary preview. Leaving it must
    // restore the already-pinned counter opportunity and both of its paths.
    dispatchMouse(win, rowAt(0), 'mouseover', doc.body);
    await nextPaint(win);
    const previewGroups = [...doc.querySelectorAll('#chain-highlight [data-path]')];
    const previewIsOrdinary = previewGroups.length === 1 &&
      previewGroups[0].dataset.path === 'primary';
    dispatchMouse(win, rowAt(0), 'mouseout', doc.body);
    await nextPaint(win);
    const restoredGroups = [...doc.querySelectorAll('#chain-highlight [data-path]')];
    const restoredPaths = new Set(restoredGroups.map(node => node.dataset.path));

    // Keyboard activation must expose the same state transition as a mouse click.
    pinnedCounterRow.dispatchEvent(new win.KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true,
    }));
    await nextPaint(win);
    const keyboardUnpinned = !pinnedCounterRow.classList.contains('pinned') &&
      pinnedCounterRow.getAttribute('aria-pressed') === 'false';
    pinnedCounterRow.dispatchEvent(new win.KeyboardEvent('keydown', {
      key: ' ', bubbles: true, cancelable: true,
    }));
    await nextPaint(win);
    const keyboardRepinned = pinnedCounterRow.classList.contains('pinned') &&
      pinnedCounterRow.getAttribute('aria-pressed') === 'true' &&
      pinnedCounterRow.getAttribute('aria-expanded') === 'true';

    step('exports');
    const overviewSvg = hook.buildExportSvg('overview');
    const possessionSvg = hook.buildExportSvg('possession');
    const fullViewSvg = hook.buildExportSvg('full-view');
    const overviewExport = normaliseExportResult(await hook.createExportJpeg('overview'));
    const possessionExport = normaliseExportResult(await hook.createExportJpeg('possession'));
    const fullViewExport = normaliseExportResult(await hook.createExportJpeg('full-view'));
    const overviewJpeg = await inspectJpeg(win, overviewExport.blob);
    const possessionJpeg = await inspectJpeg(win, possessionExport.blob);
    const fullViewJpeg = await inspectJpeg(win, fullViewExport.blob);
    step('exports-inspected');
    const svgAudit = exportSvgIsSelfContained(`${overviewSvg}\n${possessionSvg}\n${fullViewSvg}`);

    const literalHostileText = doc.body.textContent.includes('<img id="team-injected"');
    const prototypeStatKeyRendered = doc.body.textContent.includes('__proto__');
    const prototypePlayerNamesRendered = doc.body.textContent.includes('constructor') &&
      doc.body.textContent.includes('toString');
    const counterFinalStepSide = hook.getMatch().opportunities[1].steps.at(-1)?.shooter?.side === 'home';
    const fullViewSections = ['left-workspace', 'opportunity-list', 'chain-detail', 'narrative']
      .every(section => fullViewSvg.includes(`data-export-section="${section}"`));
    const fullViewPinnedContent = fullViewSvg.includes('PINNED POSSESSION 2') &&
      fullViewSvg.includes('Home Keeper') && fullViewSvg.includes('Counter attack') &&
      fullViewSvg.includes('FULL ANALYSER VIEW');

    // Whole match, filtering, a fresh render, scrape failure, and explicit reset must
    // all dispose of the pin rather than leave a hidden/stale possession behind.
    step('whole-match');
    doc.getElementById('btn-whole').click();
    await nextPaint(win);
    const wholeMatchClearsPin = !doc.querySelector('.opp-row.pinned') &&
      !doc.querySelector('#chain-highlight [data-path]') &&
      doc.getElementById('export-scope').value === 'full-view';
    const wholeMatchFullView = hook.buildExportSvg('full-view');
    const fullViewWithoutPin = wholeMatchFullView.includes('WHOLE MATCH') &&
      wholeMatchFullView.includes('No possession pinned.');

    step('filter');
    rowAt(1).click();
    doc.querySelector('.filter-pill[data-filter="home"]').click();
    await nextPaint(win);
    const filterClearsPin = !doc.querySelector('.opp-row.pinned') &&
      !doc.querySelector('#chain-highlight [data-path]') &&
      doc.getElementById('export-possession-option').disabled &&
      doc.querySelectorAll('#opp-list .opp-row').length === 1;
    const filteredFullView = hook.buildExportSvg('full-view');
    const fullViewUsesCurrentFilter = filteredFullView.includes('HOME STARTING OPPORTUNITIES');

    step('rerender');
    hook.render(win.JSON.parse(JSON.stringify(payload)));
    rowAt(1).click();
    hook.render(win.JSON.parse(JSON.stringify(payload)));
    await nextPaint(win);
    const rerenderClearsFocus = !doc.querySelector('.opp-row.pinned') &&
      !doc.querySelector('#chain-highlight [data-path]') &&
      doc.getElementById('pass-summary').childElementCount === 0 &&
      doc.getElementById('pass-summary').style.display === 'none' &&
      doc.getElementById('raw-text').textContent === '' &&
      doc.querySelectorAll('#opp-list .opp-row').length === 2;

    step('failure');
    rowAt(1).click();
    hook.render(win.JSON.parse(JSON.stringify({
      ...payload,
      ok: false,
      stage: 'scrape-failed',
      errors: ['SCRAPE_FAILURE: Local fixture failure.'],
      warnings: [],
      narrative: null,
      telemetry: null,
      statistics: null,
      homeTeam: null,
      awayTeam: null,
    })));
    await nextPaint(win);
    const failureClearsStaleUi = doc.getElementById('opp-summary').style.display === 'none' &&
      !doc.querySelector('.opp-row.pinned') &&
      !doc.querySelector('#chain-highlight [data-path]') &&
      doc.getElementById('pass-summary').childElementCount === 0 &&
      doc.getElementById('raw-text').textContent === '' &&
      doc.getElementById('btn-save-jpg').disabled;

    step('reset');
    hook.reset('Fixture reset');
    await nextPaint(win);
    const resetPurgesSourceData = !doc.body.textContent.includes('team-injected') &&
      !doc.body.textContent.includes('player-injected') &&
      !doc.body.textContent.includes('Hostile warning') &&
      doc.getElementById('panel-stats').childElementCount === 0 &&
      doc.getElementById('raw-narrative-box').textContent === '' &&
      doc.getElementById('raw-telemetry-box').textContent === '';

    // Leave a valid pinned model available so the outer harness can click the real
    // Save JPG button and observe Chrome's download event after fixture readiness.
    hook.render(win.JSON.parse(JSON.stringify(payload)));
    rowAt(1).click();
    await nextPaint(win);

    // A real match can contain dozens of opportunities. Expand the validated in-memory
    // fixture temporarily to prove the full-view list stays bounded and emits an explicit
    // continuation marker instead of growing beyond the fixed 1920×1080 canvas.
    step('dense');
    const denseMatch = hook.getMatch();
    const originalOpportunityCount = denseMatch.opportunities.length;
    for (let index = originalOpportunityCount; index < 34; index += 1) {
      const clone = win.JSON.parse(win.JSON.stringify(denseMatch.opportunities[index % originalOpportunityCount]));
      clone.minute = 10 + index * 2;
      denseMatch.opportunities.push(clone);
    }
    const denseFullViewSvg = hook.buildExportSvg('full-view');
    const denseFullViewExport = normaliseExportResult(await hook.createExportJpeg('full-view'));
    const denseFullViewJpeg = await inspectJpeg(win, denseFullViewExport.blob);
    denseMatch.opportunities.length = originalOpportunityCount;
    const denseFullViewBounded = denseFullViewSvg.length < 1_000_000 &&
      denseFullViewSvg.includes('later opportunities') &&
      denseFullViewJpeg.width === 1920 && denseFullViewJpeg.height === 1080 &&
      denseFullViewJpeg.byteLength <= 5_000_000;

    step('checks');
    const checks = {
      injectedElements: injected.length,
      bodyXssMarker: doc.body.dataset.xss || null,
      opportunitiesTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Opportunities'),
      statisticsTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Statistics'),
      phasesTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Phases'),
      squadTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Tactics'),
      analysisTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Analysis'),
      narrativeTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Narrative'),
      telemetryTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Telemetry'),
      pitchSvg: !!doc.querySelector('#pitch-container svg'),
      opportunityRows: doc.querySelectorAll('#opp-list .opp-row').length,
      timelineMarkers: doc.querySelectorAll('.tl-marker').length,
      // MA-C11 closure — every secondary view renders real content from this fixture:
      phasesPanelContent: doc.getElementById('panel-phases').textContent.includes('Opportunity share'),
      squadPanelReflectsEvent: doc.getElementById('panel-squad').textContent.includes('ATTACKING'),
      analysisFunnel: doc.getElementById('panel-analysis').textContent.includes('Opportunity Funnel'),
      // Home never changed tactics (1 phase); away's minute-60 mentality change makes 2.
      analysisPhaseCards: doc.getElementById('panel-analysis').textContent.includes('Tactical Phase Comparison (1)') &&
        doc.getElementById('panel-analysis').textContent.includes('Tactical Phase Comparison (2)'),
      // Shots conceded: home defends away's saved shot (1 row); away defends home's
      // opening goal and home's counter-attack goal (2 rows).
      analysisBreakdownRows: doc.querySelectorAll('#panel-analysis .opp-row').length,
      analysisRowsResolveToOpportunities: [...doc.querySelectorAll('#panel-analysis .opp-row')]
        .every(node => ['0', '1'].includes(node.dataset.idx)),
      // The full-view export's tab-bar replica must list EVERY live tab (the 0.6.1
      // field defect: Phases/Tactics were missing from the exported header).
      exportTabBarComplete: ['OPPORTUNITIES', 'STATISTICS', 'PHASES', 'TACTICS', 'ANALYSIS', 'NARRATIVE', 'TELEMETRY']
        .every(label => fullViewSvg.includes(`>${label}</text>`)),
      literalHostileText,
      prototypeStatKeyRendered,
      prototypePlayerNamesRendered,
      pinnedCounterPersists: pinnedCounterRow?.classList.contains('pinned') === true &&
        pinnedCounterRow.getAttribute('aria-pressed') === 'true',
      pinnedPrimaryPath: !!pinnedPrimary,
      pinnedCounterPath: !!pinnedCounter,
      pinnedHomeAndAwayPaths: pinnedSides.has('home') && pinnedSides.has('away'),
      counterPathDashed: !!pinnedCounter?.querySelector('[stroke-dasharray]'),
      primaryPathArrow: !!pinnedPrimary?.querySelector('[marker-end*="#fw-arrow-"]'),
      counterPathArrow: !!pinnedCounter?.querySelector('[marker-end*="#fw-arrow-"]'),
      ordinaryHoverPreview: previewIsOrdinary,
      pinnedRestoredAfterPreview: rowAt(1)?.classList.contains('pinned') === true &&
        restoredPaths.has('primary') && restoredPaths.has('counterattack'),
      keyboardUnpinned,
      keyboardRepinned,
      counterFinalStepSide,
      counterFinalTeamInExport: possessionSvg.includes('Home') &&
        possessionSvg.includes('Final attacking path') && possessionSvg.includes('Outcome') &&
        possessionSvg.includes('GOAL'),
      overviewJpegType: overviewJpeg.type,
      possessionJpegType: possessionJpeg.type,
      fullViewJpegType: fullViewJpeg.type,
      overviewJpegSignature: overviewJpeg.startsWithJpegSignature && overviewJpeg.endsWithJpegSignature,
      possessionJpegSignature: possessionJpeg.startsWithJpegSignature && possessionJpeg.endsWithJpegSignature,
      fullViewJpegSignature: fullViewJpeg.startsWithJpegSignature && fullViewJpeg.endsWithJpegSignature,
      overviewJpegDimensions: `${overviewJpeg.width}x${overviewJpeg.height}`,
      possessionJpegDimensions: `${possessionJpeg.width}x${possessionJpeg.height}`,
      fullViewJpegDimensions: `${fullViewJpeg.width}x${fullViewJpeg.height}`,
      overviewJpegBounded: overviewJpeg.byteLength > 1_000 && overviewJpeg.byteLength <= 5_000_000,
      possessionJpegBounded: possessionJpeg.byteLength > 1_000 && possessionJpeg.byteLength <= 5_000_000,
      fullViewJpegBounded: fullViewJpeg.byteLength > 1_000 && fullViewJpeg.byteLength <= 5_000_000,
      overviewFilename: overviewExport.filename,
      possessionFilename: possessionExport.filename,
      fullViewFilename: fullViewExport.filename,
      fullViewSections,
      fullViewPinnedContent,
      exportNoForeignObject: svgAudit.noForeignObject,
      exportNoImageElement: svgAudit.noImageElement,
      exportNoHref: svgAudit.noHref,
      exportNoExternalUrl: svgAudit.noExternalUrl,
      exportNoRawHostileMarkup: svgAudit.noRawHostileMarkup,
      wholeMatchClearsPin,
      fullViewWithoutPin,
      filterClearsPin,
      fullViewUsesCurrentFilter,
      denseFullViewBounded,
      rerenderClearsFocus,
      failureClearsStaleUi,
      resetPurgesSourceData,
    };
    const pass = checks.injectedElements === 0 && !checks.bodyXssMarker &&
      checks.opportunitiesTab && checks.statisticsTab && checks.phasesTab &&
      checks.squadTab && checks.analysisTab && checks.narrativeTab &&
      checks.telemetryTab && checks.pitchSvg && checks.opportunityRows === 2 &&
      checks.timelineMarkers === 2 && checks.phasesPanelContent &&
      checks.squadPanelReflectsEvent && checks.analysisFunnel &&
      checks.analysisPhaseCards && checks.analysisBreakdownRows === 3 &&
      checks.analysisRowsResolveToOpportunities && checks.exportTabBarComplete &&
      checks.literalHostileText && checks.prototypeStatKeyRendered &&
      checks.prototypePlayerNamesRendered && checks.pinnedCounterPersists &&
      checks.pinnedPrimaryPath && checks.pinnedCounterPath &&
      checks.pinnedHomeAndAwayPaths && checks.counterPathDashed &&
      checks.primaryPathArrow && checks.counterPathArrow &&
      checks.ordinaryHoverPreview && checks.pinnedRestoredAfterPreview &&
      checks.keyboardUnpinned && checks.keyboardRepinned &&
      checks.counterFinalStepSide && checks.counterFinalTeamInExport &&
      checks.overviewJpegType === 'image/jpeg' && checks.possessionJpegType === 'image/jpeg' &&
      checks.fullViewJpegType === 'image/jpeg' && checks.overviewJpegSignature &&
      checks.possessionJpegSignature && checks.fullViewJpegSignature &&
      checks.overviewJpegDimensions === '1600x1200' &&
      checks.possessionJpegDimensions === '1600x1200' &&
      checks.fullViewJpegDimensions === '1920x1080' && checks.overviewJpegBounded &&
      checks.possessionJpegBounded && checks.fullViewJpegBounded &&
      checks.overviewFilename === 'finalwhistle-match-123e4567-e89b-12d3-a456-426614174000-overview.jpg' &&
      checks.possessionFilename === 'finalwhistle-match-123e4567-e89b-12d3-a456-426614174000-possession-002.jpg' &&
      checks.fullViewFilename === 'finalwhistle-match-123e4567-e89b-12d3-a456-426614174000-full-view-possession-002.jpg' &&
      checks.fullViewSections && checks.fullViewPinnedContent &&
      checks.exportNoForeignObject && checks.exportNoImageElement &&
      checks.exportNoHref && checks.exportNoExternalUrl && checks.exportNoRawHostileMarkup &&
      checks.wholeMatchClearsPin && checks.fullViewWithoutPin && checks.filterClearsPin &&
      checks.fullViewUsesCurrentFilter && checks.denseFullViewBounded && checks.rerenderClearsFocus &&
      checks.failureClearsStaleUi && checks.resetPurgesSourceData;
    document.body.dataset.fixtureReady = 'true';
    document.body.dataset.fixturePass = String(pass);
    status.textContent = `${pass ? 'PASS' : 'FAIL'} ${JSON.stringify(checks)}`;
    status.style.color = pass ? '#79d99b' : '#ff8a80';
  } catch (error) {
    document.body.dataset.fixtureReady = 'true';
    document.body.dataset.fixturePass = 'false';
    status.textContent = `FAIL ${String(error?.message || error)}`;
    status.style.color = '#ff8a80';
  }
}

frame.addEventListener('load', () => { void runFixture(); });
// A fast server (the sanctioned 127.0.0.1:8765 loopback) can finish loading the iframe
// before this script's listener attaches — the load event then never fires for us and
// the fixture sat at "fixture loading" forever. If the viewer document is already
// complete and has exposed its hook, run immediately; the _fixtureStarted guard keeps
// the two entry points from double-running.
if (frame.contentDocument?.readyState === 'complete' && frame.contentWindow?.FWMatchAnalyserTest) {
  void runFixture();
}
