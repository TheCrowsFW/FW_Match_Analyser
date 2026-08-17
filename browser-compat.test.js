'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const contracts = require('./contracts.js');

const BACKGROUND_SOURCE = fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8');
const MATCH_URL = 'https://www.finalwhistle.org/en/match/123e4567-e89b-12d3-a456-426614174000';

function eventSlot() {
  const listeners = [];
  return {
    listeners,
    addListener(listener) { listeners.push(listener); },
    trigger(...args) { return listeners.map(listener => listener(...args)); },
  };
}

function makeApi({ scheme, runtimeId, accessLevel, browserInfo }) {
  const calls = {
    accessLevel: [], storageGet: 0, storageSet: [], storageRemove: [],
    tabsCreate: [], tabsUpdate: [], tabsGet: [], executeScript: [],
  };
  const events = {
    installed: eventSlot(), startup: eventSlot(), message: eventSlot(),
    action: eventSlot(), removed: eventSlot(),
  };
  const stored = Object.create(null);
  const session = {
    async get(key) {
      calls.storageGet += 1;
      if (key === null) return { ...stored };
      if (typeof key === 'string') {
        return Object.hasOwn(stored, key) ? { [key]: stored[key] } : {};
      }
      return {};
    },
    async set(entries) {
      calls.storageSet.push(entries);
      Object.assign(stored, entries);
    },
    async remove(keys) {
      calls.storageRemove.push(keys);
      for (const key of Array.isArray(keys) ? keys : [keys]) delete stored[key];
    },
  };
  if (accessLevel) {
    session.setAccessLevel = async value => {
      calls.accessLevel.push(value);
      return accessLevel(value, calls.accessLevel.length);
    };
  }
  const api = {
    runtime: {
      id: runtimeId,
      getURL: file => `${scheme}://${runtimeId}/${file}`,
      onInstalled: events.installed,
      onStartup: events.startup,
      onMessage: events.message,
    },
    storage: { session },
    tabs: {
      onRemoved: events.removed,
      async create(options) {
        calls.tabsCreate.push(options);
        return { id: 100 + calls.tabsCreate.length, ...options };
      },
      async update(tabId, options) {
        calls.tabsUpdate.push({ tabId, options });
        return { id: tabId, ...options };
      },
      async get(tabId) {
        calls.tabsGet.push(tabId);
        return { id: tabId, url: MATCH_URL };
      },
    },
    scripting: {
      async executeScript(options) {
        calls.executeScript.push(options);
        return [];
      },
    },
    action: { onClicked: events.action },
  };
  if (browserInfo) api.runtime.getBrowserInfo = async () => browserInfo;
  return { api, calls, events };
}

function loadBackground({
  namespace = 'chrome', preloadContracts = false, accessLevel,
  includeBothNamespaces = false, browserInfo,
}) {
  const primary = makeApi({
    scheme: namespace === 'browser' ? 'moz-extension' : 'chrome-extension',
    runtimeId: namespace === 'browser' ? 'firefox-runtime-id' : 'chrome-runtime-id',
    accessLevel, browserInfo,
  });
  const secondary = includeBothNamespaces
    ? makeApi({
        scheme: 'chrome-extension', runtimeId: 'unused-chrome-runtime-id',
        accessLevel: async () => {},
      })
    : null;
  const importCalls = [];
  const sandbox = {
    URL,
    crypto: webcrypto,
    console: { error() {}, warn() {}, log() {} },
  };
  if (preloadContracts) sandbox.FWAnalyserContracts = contracts;
  if (!preloadContracts) {
    sandbox.importScripts = file => {
      importCalls.push(file);
      if (file !== 'contracts.js') throw new Error(`Unexpected import: ${file}`);
      sandbox.FWAnalyserContracts = contracts;
    };
  }
  sandbox[namespace] = primary.api;
  if (includeBothNamespaces) {
    sandbox.browser = primary.api;
    sandbox.chrome = secondary.api;
  }
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(BACKGROUND_SOURCE, context, { filename: 'background.js' });
  return { ...primary, secondary, importCalls, context };
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('Chrome service-worker boot imports contracts once and locks trusted session storage with the object form', async () => {
  const env = loadBackground({
    namespace: 'chrome',
    preloadContracts: false,
    accessLevel: async value => {
      assert.equal(value?.accessLevel, 'TRUSTED_CONTEXTS');
    },
  });
  await settle();
  assert.deepEqual(env.importCalls, ['contracts.js']);
  assert.equal(env.calls.accessLevel.length, 1);
  assert.equal(env.calls.accessLevel[0]?.accessLevel, 'TRUSTED_CONTEXTS');
  assert.equal(env.calls.storageGet, 1);
});

test('an event-page runtime with setAccessLevel falls back to the documented string form', async () => {
  const env = loadBackground({
    namespace: 'browser',
    preloadContracts: true,
    accessLevel: async value => {
      if (typeof value !== 'string') throw new TypeError('Firefox expects a string.');
      assert.equal(value, 'TRUSTED_CONTEXTS');
    },
  });
  await settle();
  assert.deepEqual(env.importCalls, []);
  assert.equal(env.calls.accessLevel.length, 2);
  assert.equal(env.calls.accessLevel[0]?.accessLevel, 'TRUSTED_CONTEXTS');
  assert.equal(env.calls.accessLevel[1], 'TRUSTED_CONTEXTS');
  assert.equal(env.calls.storageGet, 1);
});

test('Firefox without setAccessLevel accepts its documented trusted-only session default', async () => {
  const env = loadBackground({
    namespace: 'browser',
    preloadContracts: true,
    browserInfo: { name: 'Firefox', version: '150.0' },
  });
  await settle();
  assert.deepEqual(env.importCalls, []);
  assert.equal(env.calls.accessLevel.length, 0);
  assert.equal(env.calls.storageGet, 1);
});

test('the compatibility boundary prefers the Firefox browser namespace when both globals exist', async () => {
  const env = loadBackground({
    namespace: 'browser',
    preloadContracts: true,
    includeBothNamespaces: true,
    accessLevel: async () => {},
  });
  await settle();
  assert.equal(env.calls.accessLevel.length, 1);
  assert.equal(env.secondary.calls.accessLevel.length, 0);
  assert.equal(env.calls.storageGet, 1);
  assert.equal(env.secondary.calls.storageGet, 0);
});

test('failure of both trusted access-level forms blocks flow storage and opens only a safe error viewer', async () => {
  const env = loadBackground({
    namespace: 'browser',
    preloadContracts: true,
    accessLevel: async () => { throw new Error('unsupported'); },
  });
  await settle();
  env.events.action.trigger({ id: 41, url: MATCH_URL });
  await settle();

  assert.equal(env.calls.accessLevel.length, 2);
  assert.equal(env.calls.storageGet, 0);
  assert.equal(env.calls.storageSet.length, 0);
  assert.equal(env.calls.tabsUpdate.length, 0);
  assert.equal(env.calls.tabsCreate.length, 1);
  const opened = new URL(env.calls.tabsCreate[0].url);
  assert.equal(opened.protocol, 'moz-extension:');
  assert.equal(opened.pathname, '/viewer.html');
  assert.equal(opened.searchParams.get('state'), 'internal-error');
});

test('a runtime without setAccessLevel or positive Firefox identity fails closed', async () => {
  const env = loadBackground({
    namespace: 'browser',
    preloadContracts: true,
  });
  await settle();
  env.events.action.trigger({ id: 41, url: MATCH_URL });
  await settle();

  assert.equal(env.calls.accessLevel.length, 0);
  assert.equal(env.calls.storageGet, 0);
  assert.equal(env.calls.storageSet.length, 0);
  assert.equal(env.calls.tabsCreate.length, 1);
  const opened = new URL(env.calls.tabsCreate[0].url);
  assert.equal(opened.searchParams.get('state'), 'internal-error');
});
