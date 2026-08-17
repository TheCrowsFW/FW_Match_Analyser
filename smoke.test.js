'use strict';
// Script-load-order smoke test. MANDATORY: this protects against a production-breaking
// failure class node --check cannot see. (Adopted from upstream 0.4.0 — his 0.3.0
// release notes record exactly this incident: analytics.js and viewer.js both declared
// the same top-level consts, every file passed `node --check` in isolation, and the
// extension still threw `SyntaxError: Identifier ... has already been declared` the
// moment a real browser loaded them together in viewer.html's actual order.)
//
// Classic <script src="..."> tags loaded into the same page share ONE global lexical
// environment. A duplicate top-level `const`/`let` name across two files only throws
// when BOTH are evaluated together in that shared scope — `node --check` runs each file
// in isolation and is blind to it. This build additionally wraps the whole analytics
// layer in a single `FWAnalytics` namespace to shrink that collision surface to one
// name; this test still guards everything else (parser/contracts/presentation/viewer).
//
// The load order below is not hand-copied from viewer.html — it's extracted directly
// from viewer.html's own <script src="..."> tags, so a reordering or a newly added
// script file is picked up automatically instead of silently drifting out of sync with
// a second, hand-maintained "order" living only in this test.
//
// Run with:  node --test smoke.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function extractScriptOrder(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const re = /<script\s+src="([^"]+)"\s*><\/script>/g;
  const files = [];
  let m;
  while ((m = re.exec(html))) files.push(m[1]);
  return files;
}

function makeStubElement() {
  return {
    style: {}, dataset: {}, classList: { add(){}, remove(){}, toggle(){}, contains(){ return false; } },
    children: [], textContent: '', innerHTML: '',
    addEventListener(){}, replaceChildren(){}, querySelector(){ return null; }, querySelectorAll(){ return []; },
    setAttribute(){}, removeAttribute(){}, focus(){},
  };
}

function assertViewerLoads(namespace, scheme) {
  const files = extractScriptOrder(path.join(__dirname, 'viewer.html'));
  assert.ok(files.length >= 3, `expected viewer.html to reference several scripts; found: ${JSON.stringify(files)}`);
  // Fail loudly (not just "0 files found") if the extraction regex itself stops
  // matching viewer.html's actual markup — an empty/wrong list would make every check
  // below vacuously pass and silently stop protecting anything.
  assert.ok(files.includes('viewer.js'), 'viewer.html should reference viewer.js — script-order extraction may be broken');
  assert.ok(files.includes('analytics.js'), 'viewer.html should reference analytics.js — the Analysis tab cannot work without it');

  const extensionApi = {
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    runtime: { getURL: p => `${scheme}://test/${p}`, sendMessage: async () => ({}),
               getManifest: () => ({ version: '0.8.1' }),
               onMessage: { addListener() {} }, id: 'test' },
    tabs: { query: async () => [] },
  };
  const sandbox = {
    console,
    document: {
      getElementById() { return makeStubElement(); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      createElement() { return makeStubElement(); },
      body: { addEventListener() {} },
    },
    location: { search: '', href: `${scheme}://test/viewer.html`, protocol: `${scheme}:`, origin: 'null' },
    URLSearchParams,
    URL,
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
  sandbox[namespace] = extensionApi;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);

  // Every prior file must already be loaded into `context` when the next one runs
  // (never test each file in its own isolated context) — a duplicate top-level
  // const/let only surfaces once a LATER script in the SAME shared scope redeclares
  // the same name.
  for (const file of files) {
    const filePath = path.join(__dirname, file);
    assert.ok(fs.existsSync(filePath), `viewer.html references "${file}" but that file does not exist`);
    const src = fs.readFileSync(filePath, 'utf8');
    try {
      vm.runInContext(src, context, { filename: file });
    } catch (e) {
      assert.fail(`${file} failed to load into the shared context after [${files.slice(0, files.indexOf(file)).join(', ')}] were already loaded: ${e.message}`);
    }
  }

  // Public surface each layer is expected to expose to the next (contracts.js →
  // parser.js → analytics.js → viewer.js). Missing any of these means a script
  // silently failed to define what a later script depends on, even if nothing threw
  // outright. Checked with an in-context `typeof` expression because top-level
  // const/let bindings (e.g. FWAnalytics) live in the global lexical environment, not
  // as properties on the context object.
  const expectedGlobals = [
    'escapeHtml',                                                            // contracts.js
    'parseMatch', 'tacticalStateAt', 'buildTacticalPhases', 'phaseIdAt',     // parser.js
    'FWAnalytics',                                                           // analytics.js
    'render', 'renderAnalysisTab',                                           // viewer.js
  ];
  for (const name of expectedGlobals) {
    const type = vm.runInContext(`typeof ${name}`, context);
    assert.notEqual(type, 'undefined',
      `expected global "${name}" to be defined after loading all of viewer.html's scripts, but it was not`);
  }

  // The namespace itself must carry the functions the Analysis tab renders from.
  for (const fn of ['opportunityFunnel', 'phasePerformance', 'defensiveFailureChains',
                    'turnoverAnalysis', 'counterAttackAnalysis']) {
    const type = vm.runInContext(`typeof FWAnalytics.${fn}`, context);
    assert.equal(type, 'function', `FWAnalytics.${fn} should be a function`);
  }
}

for (const [namespace, scheme] of [
  ['chrome', 'chrome-extension'],
  ['browser', 'moz-extension'],
]) {
  test(`viewer.html's own script order loads cleanly through the ${namespace} namespace`, () => {
    assertViewerLoads(namespace, scheme);
  });
}
