'use strict';

const frame = document.getElementById('viewer');
const status = document.getElementById('fixture-status');

function nextPaint(win) {
  return new Promise(resolve => {
    win.requestAnimationFrame(() => win.requestAnimationFrame(resolve));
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
    image.src = objectUrl;
    await image.decode();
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

frame.addEventListener('load', async () => {
  try {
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
      version: 1,
      ok: false,
      stage: 'complete',
      errors: ['Hostile error <img id="error-injected" src=x onerror="document.body.dataset.xss=1">'],
      warnings: ['Hostile warning <svg id="warning-injected" onload="document.body.dataset.xss=1">'],
      narrative,
      telemetry,
      statistics,
      homeTeam: hostileTeam,
      awayTeam: hostileAwayTeam,
      url: 'https://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000',
      scrapedAt: Date.now(),
    };
    // Match chrome.runtime's structured-clone boundary: create the received
    // object in the viewer realm before handing it to the renderer.
    hook.render(win.JSON.parse(JSON.stringify(payload)));
    await nextPaint(win);

    const forbiddenIds = [
      'stat-injected', 'value-injected', 'team-injected', 'player-injected',
      'error-injected', 'warning-injected', 'away-injected',
    ];
    const injected = forbiddenIds.filter(id => doc.getElementById(id));

    const rowAt = idx => doc.querySelector(`.opp-row[data-idx="${idx}"]`);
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

    const overviewSvg = hook.buildExportSvg('overview');
    const possessionSvg = hook.buildExportSvg('possession');
    const fullViewSvg = hook.buildExportSvg('full-view');
    const overviewExport = normaliseExportResult(await hook.createExportJpeg('overview'));
    const possessionExport = normaliseExportResult(await hook.createExportJpeg('possession'));
    const fullViewExport = normaliseExportResult(await hook.createExportJpeg('full-view'));
    const overviewJpeg = await inspectJpeg(win, overviewExport.blob);
    const possessionJpeg = await inspectJpeg(win, possessionExport.blob);
    const fullViewJpeg = await inspectJpeg(win, fullViewExport.blob);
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
    doc.getElementById('btn-whole').click();
    await nextPaint(win);
    const wholeMatchClearsPin = !doc.querySelector('.opp-row.pinned') &&
      !doc.querySelector('#chain-highlight [data-path]') &&
      doc.getElementById('export-scope').value === 'full-view';
    const wholeMatchFullView = hook.buildExportSvg('full-view');
    const fullViewWithoutPin = wholeMatchFullView.includes('WHOLE MATCH') &&
      wholeMatchFullView.includes('No possession pinned.');

    rowAt(1).click();
    doc.querySelector('.filter-pill[data-filter="home"]').click();
    await nextPaint(win);
    const filterClearsPin = !doc.querySelector('.opp-row.pinned') &&
      !doc.querySelector('#chain-highlight [data-path]') &&
      doc.getElementById('export-possession-option').disabled &&
      doc.querySelectorAll('.opp-row').length === 1;
    const filteredFullView = hook.buildExportSvg('full-view');
    const fullViewUsesCurrentFilter = filteredFullView.includes('HOME STARTING OPPORTUNITIES');

    hook.render(win.JSON.parse(JSON.stringify(payload)));
    rowAt(1).click();
    hook.render(win.JSON.parse(JSON.stringify(payload)));
    await nextPaint(win);
    const rerenderClearsFocus = !doc.querySelector('.opp-row.pinned') &&
      !doc.querySelector('#chain-highlight [data-path]') &&
      doc.getElementById('pass-summary').childElementCount === 0 &&
      doc.getElementById('pass-summary').style.display === 'none' &&
      doc.getElementById('raw-text').textContent === '' &&
      doc.querySelectorAll('.opp-row').length === 2;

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

    const checks = {
      injectedElements: injected.length,
      bodyXssMarker: doc.body.dataset.xss || null,
      opportunitiesTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Opportunities'),
      statisticsTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Statistics'),
      narrativeTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Narrative'),
      telemetryTab: [...doc.querySelectorAll('.tab')].some(node => node.textContent === 'Telemetry'),
      pitchSvg: !!doc.querySelector('#pitch-container svg'),
      opportunityRows: doc.querySelectorAll('.opp-row').length,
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
      checks.opportunitiesTab && checks.statisticsTab && checks.narrativeTab &&
      checks.telemetryTab && checks.pitchSvg && checks.opportunityRows === 2 &&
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
});
