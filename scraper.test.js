'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const contracts = require('./contracts.js');

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const MATCH_URL = 'https://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000';

function narrativeElement(text) {
  return {
    nodeType: ELEMENT_NODE,
    childNodes: [{ nodeType: TEXT_NODE, nodeValue: text }],
    cloneNode() {
      return { innerText: text, textContent: text, querySelectorAll: () => [] };
    },
  };
}

function telemetryLine(minute, side, kind, value = null) {
  return {
    textContent: `${minute}' - ${side} - ${kind}${value === null ? '' : ` - (${value})`}`,
    querySelector(selector) {
      if (selector === 'span.home, span.away') {
        return { classList: { contains: name => name === (side === 'H' ? 'home' : 'away') } };
      }
      if (selector === '[class^="tele-"]') return { textContent: kind };
      if (selector === '[class^="denom"]') return value === null ? null : { textContent: String(value) };
      return null;
    },
  };
}

function tacticsLabel(label, home, away) {
  return {
    textContent: label,
    parentElement: {
      querySelector(selector) {
        if (selector === '.text-end.fw-semibold, .text-end.tactic-side') return { textContent: home };
        if (selector === '.text-start.fw-semibold, .text-start.tactic-side') return { textContent: away };
        return null;
      },
    },
  };
}

function statsTable(rows) {
  return {
    querySelectorAll(selector) {
      if (selector !== 'tr') return [];
      return rows.map(cells => ({
        querySelectorAll(cellSelector) {
          return cellSelector === 'td, th' ? cells.map(textContent => ({ textContent })) : [];
        },
      }));
    },
  };
}

function treeWalker(root) {
  const nodes = [];
  const visit = node => {
    for (const child of node?.childNodes || []) {
      nodes.push(child);
      if (child.nodeType === ELEMENT_NODE) visit(child);
    }
  };
  visit(root);
  let index = 0;
  return { nextNode: () => nodes[index++] || null };
}

function loadScraper({
  narrative = 'Minute 5\nOpportunity for Home Team.\nMidfield\n[0-0]',
  telemetry = [telemetryLine(5, 'H', 'O_MID_START')],
  teams = ['Home Team', 'Away Team'],
  statistics = [['1', 'Shots', '0']],
  tactics = [],
} = {}) {
  const narrativeNode = narrative === null ? null : narrativeElement(narrative);
  const body = { nodeType: ELEMENT_NODE, childNodes: narrativeNode ? [narrativeNode] : [] };
  const telemetryContainer = telemetry === null ? null : {
    querySelectorAll: selector => selector === '.telemetry-line' ? telemetry : [],
  };
  const table = statistics === null ? null : statsTable(statistics);
  const sandbox = {
    console,
    URL,
    Node: { ELEMENT_NODE, TEXT_NODE },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    location: { href: MATCH_URL },
    FWAnalyserContracts: contracts,
    document: {
      body,
      createTreeWalker: root => treeWalker(root),
      querySelectorAll(selector) {
        if (selector === 'h5 a.text-decoration-none') {
          return teams.map(textContent => ({ textContent }));
        }
        if (selector === '.tactics-label') return tactics.map(row => tacticsLabel(...row));
        return [];
      },
      querySelector(selector) {
        if (selector === '.telemetry-body') return telemetryContainer;
        if (selector === 'table.match-stats-table') return table;
        return null;
      },
    },
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, 'scraper.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'scraper.js' });
  return { context, source };
}

test('scraper can be injected repeatedly and keeps the contract-versioned API', () => {
  const { context, source } = loadScraper();
  assert.doesNotThrow(() => vm.runInContext(source, context, { filename: 'scraper.js (again)' }));
  assert.equal(context.FWMatchAnalyserScraper.version, contracts.CONTRACT_VERSION);
  assert.equal(typeof context.FWMatchAnalyserScraper.scrape, 'function');
});

test('scraper reads and enum-normalizes all five observed kickoff tactics', () => {
  const { context } = loadScraper({
    tactics: [
      ['Team Mentality', 'Normal', 'Attacking'],
      ['Style of Play', 'Through balls', 'Short passes'],
      ['Marking', 'Zone', 'Man to Man'],
      ['Defence Focus', 'Normal', 'Normal'],
      ['Preferred Side', 'Normal', 'Left/Right'],
    ],
  });
  const raw = context.FWMatchAnalyserScraper.scrape();
  const result = JSON.parse(JSON.stringify(raw));
  assert.deepEqual(result.initialTactics, {
    home: {
      mentality: 'NORMAL', style: 'THROUGH_BALLS', marking: 'ZONE',
      defenceFocus: 'NORMAL', preferredSide: 'NORMAL',
    },
    away: {
      mentality: 'ATTACKING', style: 'SHORT_PASSES', marking: 'MAN_TO_MAN',
      defenceFocus: 'NORMAL', preferredSide: 'LEFT_RIGHT',
    },
  });
  assert.equal(result.warnings.some(message => message.startsWith('INITIAL_TACTICS_NOT_FOUND')), false);
  assert.doesNotThrow(() => contracts.validateScrapeResult(result, MATCH_URL));
});

test('missing supplementary statistics and kickoff tactics are warnings, not fatal errors', () => {
  const { context } = loadScraper({ statistics: null });
  const result = context.FWMatchAnalyserScraper.scrape();
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.errors.length, 0);
  assert.equal(result.initialTactics, null);
  assert.ok(result.warnings.some(message => message.startsWith('STATISTICS_NOT_FOUND')));
  assert.ok(result.warnings.some(message => message.startsWith('INITIAL_TACTICS_NOT_FOUND')));
});

test('opportunity-count mismatch is surfaced without discarding the scrape', () => {
  const narrative = [
    'Minute 5', 'Opportunity for Home Team.', 'Midfield', '[0-0]',
    'Minute 10', 'Opportunity for Away Team.', 'Midfield', '[0-0]',
  ].join('\n');
  const { context } = loadScraper({ narrative });
  const result = context.FWMatchAnalyserScraper.scrape();
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some(message =>
    message.startsWith('OPPORTUNITY_COUNT_MISMATCH: narrative has 2 opportunities, telemetry has 1 opportunity start')));
});

test('a captured narrative with no opportunities fails visibly', () => {
  const { context } = loadScraper({ narrative: 'Minute 5\nSummary: Opportunity for neither side\n[0-0]' });
  const result = context.FWMatchAnalyserScraper.scrape();
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(message => message.startsWith('NARRATIVE_NO_OPPORTUNITIES')));
});
