'use strict';

/**
 * FinalWhistle match-report page scraper.
 *
 * Runs only after a toolbar click grants activeTab access. It performs no
 * network requests, reads no credentials/cookies/storage, and never clicks or
 * changes the page. Playback, Telemetry, and Statistics remain explicit user
 * actions on FinalWhistle itself.
 */
(function installScraper(root) {
  if (root.FWMatchAnalyserScraper?.version === root.FWAnalyserContracts?.CONTRACT_VERSION) return;

  const { CONTRACT_VERSION, LIMITS, canonicalMatchUrl } = root.FWAnalyserContracts || {};
  if (!canonicalMatchUrl || !LIMITS) throw new Error('Scraper contracts were not injected.');

  const SCRAPER_LIMITS = Object.freeze({
    domNodes: 50_000,
    pageTextChars: 2_000_000,
    maxDomDepth: 200,
    telemetryLines: 5_000,
    statsRows: LIMITS.statisticRows,
  });

  class ScrapeError extends Error {
    constructor(code, message) {
      super(`${code}: ${message}`);
      this.name = 'ScrapeError';
      this.code = code;
    }
  }

  function assertStringBudget(value, label, max) {
    if (typeof value !== 'string') throw new ScrapeError('INVALID_DATA', `${label} is not text.`);
    if (value.length > max) {
      throw new ScrapeError('INPUT_LIMIT', `${label} exceeds the safe ${max.toLocaleString()}-character limit.`);
    }
    return value;
  }

  function inspectPageBudget() {
    if (!document.body) throw new ScrapeError('WRONG_PAGE', 'The match report has no document body.');
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    );
    let nodes = 0;
    let textChars = 0;
    let node;
    while ((node = walker.nextNode())) {
      nodes += 1;
      if (nodes > SCRAPER_LIMITS.domNodes) {
        throw new ScrapeError('INPUT_LIMIT', `The page exceeds ${SCRAPER_LIMITS.domNodes.toLocaleString()} DOM nodes.`);
      }
      if (node.nodeType === Node.TEXT_NODE) {
        textChars += node.nodeValue?.length || 0;
        if (textChars > SCRAPER_LIMITS.pageTextChars) {
          throw new ScrapeError(
            'INPUT_LIMIT',
            `The page exceeds ${SCRAPER_LIMITS.pageTextChars.toLocaleString()} characters of text.`,
          );
        }
      }
    }
  }

  function findNarrativeElement() {
    const marker = 'Opportunity for';
    const score = /\[\d+-\d+\]/;
    let best = null;
    let bestDepth = -1;

    function visit(element, depth) {
      if (depth > SCRAPER_LIMITS.maxDomDepth) {
        throw new ScrapeError('INPUT_LIMIT', `The page exceeds the safe DOM depth of ${SCRAPER_LIMITS.maxDomDepth}.`);
      }
      let hasMarker = false;
      let hasScore = false;
      for (const child of element.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          const text = child.nodeValue || '';
          if (!hasMarker && text.includes(marker)) hasMarker = true;
          if (!hasScore && score.test(text)) hasScore = true;
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          const childResult = visit(child, depth + 1);
          hasMarker ||= childResult[0];
          hasScore ||= childResult[1];
        }
      }
      if (hasMarker && hasScore && depth > bestDepth) {
        best = element;
        bestDepth = depth;
      }
      return [hasMarker, hasScore];
    }

    visit(document.body, 0);
    return best;
  }

  function extractNarrative() {
    const element = findNarrativeElement();
    if (!element) return null;
    if ((element.textContent || '').length > LIMITS.narrativeChars) {
      throw new ScrapeError(
        'INPUT_LIMIT',
        `Narrative exceeds ${LIMITS.narrativeChars.toLocaleString()} characters.`,
      );
    }

    const clone = element.cloneNode(true);
    clone.querySelectorAll('.telemetry-body, .telemetry-line, fw-match-telemetry')
      .forEach(node => node.remove());
    clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));

    let raw = (clone.innerText || clone.textContent || '').trim();
    raw = raw.split('\n').map(line =>
      line.trimStart().replace(/[ \t]{2,}/g, ' ').trimEnd()).join('\n');
    raw = raw.replace(/(\[\d+-\d+\])(Minute)/g, '$1\n$2');
    raw = raw.replace(/(\.)( *Minute \d)/g, '$1\n$2');
    raw = raw.replace(/\n{3,}/g, '\n\n');
    return assertStringBudget(raw, 'Narrative', LIMITS.narrativeChars);
  }

  function extractTelemetry() {
    const container = document.querySelector('.telemetry-body');
    if (!container) return null;
    const lines = [...container.querySelectorAll('.telemetry-line')];
    if (!lines.length) return null;
    if (lines.length > SCRAPER_LIMITS.telemetryLines) {
      throw new ScrapeError('INPUT_LIMIT', `Telemetry exceeds ${SCRAPER_LIMITS.telemetryLines} rows.`);
    }

    const tokens = [];
    for (const line of lines) {
      const raw = assertStringBudget(line.textContent || '', 'Telemetry row', 1_000);
      const minuteMatch = raw.match(/(\d+)'/);
      if (!minuteMatch) continue;
      const sideElement = line.querySelector('span.home, span.away');
      const kindElement = line.querySelector('[class^="tele-"]');
      if (!sideElement || !kindElement) continue;
      const side = sideElement.classList.contains('home') ? 'H' : 'A';
      const kind = assertStringBudget(kindElement.textContent.trim(), 'Telemetry kind', 80);
      const valueElement = line.querySelector('[class^="denom"]');
      const value = valueElement
        ? assertStringBudget(valueElement.textContent.trim(), 'Telemetry value', 40)
        : null;
      tokens.push(value !== null
        ? `${minuteMatch[1]}' - ${side} - ${kind} - (${value})`
        : `${minuteMatch[1]}' - ${side} - ${kind}`);
    }
    const result = tokens.length ? tokens.join('\n') : null;
    return result === null ? null : assertStringBudget(result, 'Telemetry', LIMITS.telemetryChars);
  }

  function extractStats() {
    const candidates = [
      'table.match-stats-table', 'fw-hide-spoils table',
      '.match-stats-table', 'fw-match-stats table', '[class*="stats-table"]',
    ];
    let table = null;
    for (const selector of candidates) {
      table = document.querySelector(selector);
      if (table) break;
    }
    if (!table) return null;

    const rows = [...table.querySelectorAll('tr')];
    if (rows.length > SCRAPER_LIMITS.statsRows) {
      throw new ScrapeError('INPUT_LIMIT', `Statistics exceed ${SCRAPER_LIMITS.statsRows} rows.`);
    }
    const stats = Object.create(null);
    for (const row of rows) {
      const cells = [...row.querySelectorAll('td, th')].map(cell => cell.textContent.trim());
      if (cells.length !== 3 || !cells[1]) continue;
      const label = assertStringBudget(cells[1], 'Statistic label', LIMITS.statisticLabelChars);
      const home = assertStringBudget(cells[0], 'Statistic home value', LIMITS.statisticValueChars);
      const away = assertStringBudget(cells[2], 'Statistic away value', LIMITS.statisticValueChars);
      Object.defineProperty(stats, label, {
        value: { home, away }, enumerable: true, configurable: true, writable: true,
      });
    }
    return Object.keys(stats).length ? stats : null;
  }

  // The match page's pre-match summary is the only observed source for the five main
  // tactics at kickoff. Narrative events report later changes only. These selectors are
  // read-only and fail soft: a page-layout change leaves the seed null and adds a warning
  // instead of guessing a starting state or blocking the rest of the scrape.
  const INITIAL_TACTIC_FIELDS = new Map([
    ['Team Mentality', 'mentality'],
    ['Style of Play', 'style'],
    ['Marking', 'marking'],
    ['Defence Focus', 'defenceFocus'],
    ['Preferred Side', 'preferredSide'],
  ]);

  function enumifyTactic(value) {
    if (typeof value !== 'string') return null;
    assertStringBudget(value, 'Initial tactic value', 200);
    const token = value.trim().toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!token) return null;
    return assertStringBudget(token, 'Initial tactic token', LIMITS.tacticValueChars);
  }

  function extractInitialTactics() {
    const home = Object.create(null);
    const away = Object.create(null);
    let valuesFound = 0;
    for (const label of document.querySelectorAll('.tactics-label')) {
      const field = INITIAL_TACTIC_FIELDS.get((label.textContent || '').trim());
      if (!field) continue;
      const row = label.parentElement;
      const homeValue = enumifyTactic(
        row?.querySelector('.text-end.fw-semibold, .text-end.tactic-side')?.textContent,
      );
      const awayValue = enumifyTactic(
        row?.querySelector('.text-start.fw-semibold, .text-start.tactic-side')?.textContent,
      );
      if (homeValue) { home[field] = homeValue; valuesFound += 1; }
      if (awayValue) { away[field] = awayValue; valuesFound += 1; }
    }
    return valuesFound ? { home, away } : null;
  }

  function baseResult(url) {
    return {
      version: CONTRACT_VERSION,
      ok: false,
      stage: 'complete',
      errors: [],
      warnings: [],
      narrative: null,
      telemetry: null,
      statistics: null,
      initialTactics: null,
      homeTeam: null,
      awayTeam: null,
      url,
      scrapedAt: Date.now(),
    };
  }

  function scrape() {
    const url = canonicalMatchUrl(location.href);
    if (!url) {
      // The service worker rejects this shape too; returning a typed error makes
      // local scraper tests and unexpected races fail clearly rather than click.
      throw new ScrapeError('WRONG_PAGE', 'Open a valid FinalWhistle /en/match/{UUID} report first.');
    }
    const result = baseResult(url);

    try {
      inspectPageBudget();
      const teamLinks = [...document.querySelectorAll('h5 a.text-decoration-none')];
      if (teamLinks.length !== 2) {
        throw new ScrapeError('WRONG_PAGE', 'Expected match-report team headings were not found; nothing was clicked.');
      }
      result.homeTeam = assertStringBudget(teamLinks[0].textContent.trim(), 'Home team', LIMITS.teamNameChars);
      result.awayTeam = assertStringBudget(teamLinks[1].textContent.trim(), 'Away team', LIMITS.teamNameChars);

      inspectPageBudget();
      result.narrative = extractNarrative();
      result.telemetry = extractTelemetry();
      result.statistics = extractStats();
      result.initialTactics = extractInitialTactics();

      if (!result.narrative) {
        result.errors.push('NARRATIVE_NOT_FOUND: Finish match playback with the page\'s skip-to-end control, then Scrape again.');
      }
      if (!result.telemetry) {
        result.errors.push('TELEMETRY_NOT_FOUND: Show telemetry on the match report, then Scrape again.');
      }
      if (!result.statistics) {
        // Narrative and telemetry are the core inputs. Statistics are useful context,
        // but their absence must not discard an otherwise valid analysis.
        result.warnings.push('STATISTICS_NOT_FOUND: Open the match Statistics tab once to include site totals.');
      }
      if (!result.initialTactics) {
        result.warnings.push('INITIAL_TACTICS_NOT_FOUND: Pre-match tactics summary was not found; kickoff settings remain unknown.');
      }

      // One narrative opportunity should map to one O_* telemetry start. A mismatch
      // cannot be repaired here, but surfacing it before parsing prevents a partial DOM
      // capture from looking silently authoritative. Counter-attacks are E_* boundaries,
      // so they do not inflate this 1:1 count.
      if (result.narrative) {
        const narrativeCount = (result.narrative.match(/^Opportunity for /gm) || []).length;
        if (narrativeCount === 0) {
          result.errors.push('NARRATIVE_NO_OPPORTUNITIES: The captured narrative contains no opportunity lines.');
        } else if (result.telemetry) {
          const telemetryCount = (result.telemetry.match(/- O_[A-Z0-9_]+/g) || []).length;
          if (telemetryCount !== narrativeCount) {
            result.warnings.push(
              `OPPORTUNITY_COUNT_MISMATCH: narrative has ${narrativeCount} ` +
              `opportunit${narrativeCount === 1 ? 'y' : 'ies'}, telemetry has ${telemetryCount} ` +
              `opportunity start${telemetryCount === 1 ? '' : 's'}; values may be misaligned.`,
            );
          }
        }
      }
    } catch (error) {
      const code = error instanceof ScrapeError ? error.code : 'SCRAPE_FAILURE';
      const safe = error instanceof ScrapeError
        ? error.message
        : 'SCRAPE_FAILURE: The match report could not be read safely.';
      result.stage = 'scrape-failed';
      result.errors = [`${code}: ${safe.replace(/^[A-Z_]+:\s*/, '')}`];
    }

    result.ok = result.errors.length === 0;
    result.scrapedAt = Date.now();
    return result;
  }

  root.FWMatchAnalyserScraper = Object.freeze({ version: CONTRACT_VERSION, scrape });
})(globalThis);
