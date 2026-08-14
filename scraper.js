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
  if (root.FWMatchAnalyserScraper?.version === 1) return;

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

      if (!result.narrative) {
        result.errors.push('NARRATIVE_NOT_FOUND: Finish match playback with the page\'s skip-to-end control, then Scrape again.');
      }
      if (!result.telemetry) {
        result.errors.push('TELEMETRY_NOT_FOUND: Show telemetry on the match report, then Scrape again.');
      }
      if (!result.statistics) {
        result.errors.push('STATISTICS_NOT_FOUND: Open the match Statistics tab once, then Scrape again.');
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
