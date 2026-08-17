'use strict';

// Packaged local code only. Manifest V3's CSP prevents remote or evaluated code.
// Chrome starts this file as a service worker, where contracts.js must be imported.
// Firefox starts the manifest's ordered background scripts in an event-page context,
// where contracts.js is already present and importScripts is unavailable.
if (!globalThis.FWAnalyserContracts) {
  if (typeof importScripts !== 'function') {
    throw new Error('Packaged analyser contracts failed to load.');
  }
  importScripts('contracts.js');
}

const extensionApi = globalThis.browser ?? globalThis.chrome;
if (!extensionApi?.runtime || !extensionApi?.storage?.session ||
    !extensionApi?.tabs || !extensionApi?.scripting || !extensionApi?.action) {
  throw new Error('Required browser extension APIs are unavailable.');
}

const {
  CONTRACT_VERSION,
  ContractError,
  FLOW_TTL_MS,
  canonicalMatchUrl,
  validateMessageRequest,
  validateMessageSender,
  validateFlowRecord,
  validateScrapeResult,
  makeFailureResult,
} = FWAnalyserContracts;

const FLOW_PREFIX = 'fw-analyser-flow:';

function flowKey(flowId) {
  return FLOW_PREFIX + flowId;
}

function randomHex128() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
}

function errorReply(error) {
  const code = error instanceof ContractError ? error.code : 'INTERNAL_ERROR';
  const safeMessages = {
    INVALID_REQUEST: 'The analyser rejected an invalid request.',
    INVALID_SENDER: 'The analyser rejected a request from an unbound viewer.',
    INVALID_FLOW: 'Stored session data was invalid and has been cleared.',
    EXPIRED_FLOW: 'STALE_DATA: This session scrape expired. Return to the match report and click the extension icon again.',
    STALE_DATA: 'STALE_DATA: No session scrape is available. Return to the match report and click the extension icon again.',
    FLOW_MISMATCH: 'The viewer is not authorized for this scrape flow.',
    INTERNAL_ERROR: 'The analyser hit an internal error. No page data was stored.',
  };
  return {
    version: CONTRACT_VERSION,
    ok: false,
    type: 'FLOW_ERROR',
    error: { code, message: safeMessages[code] || safeMessages.INTERNAL_ERROR },
  };
}

function resultReply(result) {
  return { version: CONTRACT_VERSION, ok: true, type: 'FLOW_RESULT', result };
}

function clearedReply() {
  return { version: CONTRACT_VERSION, ok: true, type: 'FLOW_CLEARED' };
}

async function lockSessionStorage() {
  // storage.session is memory-only and, explicitly, trusted-extension-context only.
  const session = extensionApi.storage.session;
  if (typeof session.setAccessLevel !== 'function') {
    // Firefox 150 does not expose setAccessLevel. Mozilla documents that its
    // session area is trusted-extension-context only by default, so accept the
    // missing mutator only after positively identifying the native Firefox API.
    // Unknown runtimes still fail closed.
    if (typeof extensionApi.runtime.getBrowserInfo !== 'function') {
      throw new Error('Trusted session-storage access cannot be verified.');
    }
    const browserInfo = await extensionApi.runtime.getBrowserInfo();
    if (browserInfo?.name !== 'Firefox') {
      throw new Error('Trusted session-storage access cannot be verified.');
    }
    return;
  }

  // Chrome documents an object parameter; Firefox documents the string directly.
  // Both values request the same least-privilege boundary. Nothing proceeds if
  // neither documented form succeeds.
  try {
    await session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    return;
  } catch {
    await session.setAccessLevel('TRUSTED_CONTEXTS');
  }
}

async function cleanupSessionFlows(now = Date.now()) {
  const all = await extensionApi.storage.session.get(null);
  const remove = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(FLOW_PREFIX)) continue;
    try {
      const flow = validateFlowRecord(value, now, { allowExpired: true });
      if (flow.expiresAt <= now) remove.push(key);
    } catch {
      remove.push(key);
    }
  }
  if (remove.length) await extensionApi.storage.session.remove(remove);
}

async function prepareSessionStorage() {
  await lockSessionStorage();
  await cleanupSessionFlows();
}

let sessionStorageReady;
function refreshSessionStorageReady() {
  const pending = prepareSessionStorage();
  // Attach a rejection handler immediately; callers still receive the original
  // rejected promise and fail closed before touching scrape/session data.
  pending.catch(() => {});
  sessionStorageReady = pending;
  return pending;
}

extensionApi.runtime.onInstalled.addListener(() => { void refreshSessionStorageReady(); });
extensionApi.runtime.onStartup.addListener(() => { void refreshSessionStorageReady(); });
refreshSessionStorageReady();

async function openStateViewer(state) {
  const url = new URL(extensionApi.runtime.getURL('viewer.html'));
  url.searchParams.set('state', state);
  await extensionApi.tabs.create({ url: url.href });
}

async function openBoundViewer(targetTab) {
  const targetUrl = canonicalMatchUrl(targetTab.url);
  if (!targetUrl || !Number.isSafeInteger(targetTab.id)) {
    await openStateViewer('wrong-page');
    return;
  }

  await cleanupSessionFlows();
  const now = Date.now();
  const flowId = randomHex128();
  const nonce = randomHex128();

  // Create a network-free placeholder first so the viewer tab id is bound in
  // storage before any viewer script can send a privileged runtime message.
  let viewerTab;
  try {
    viewerTab = await extensionApi.tabs.create({ url: 'about:blank', active: false });
    if (!Number.isSafeInteger(viewerTab.id)) throw new Error('Viewer tab was not created.');

    const record = {
      version: CONTRACT_VERSION,
      flowId,
      nonce,
      targetTabId: targetTab.id,
      viewerTabId: viewerTab.id,
      targetUrl,
      createdAt: now,
      expiresAt: now + FLOW_TTL_MS,
      result: null,
    };
    validateFlowRecord(record, now);
    await extensionApi.storage.session.set({ [flowKey(flowId)]: record });

    const viewerUrl = new URL(extensionApi.runtime.getURL('viewer.html'));
    viewerUrl.searchParams.set('flow', flowId);
    viewerUrl.searchParams.set('nonce', nonce);
    viewerUrl.searchParams.set('autoscrape', '1');
    await extensionApi.tabs.update(viewerTab.id, { url: viewerUrl.href, active: true });
  } catch (error) {
    await extensionApi.storage.session.remove(flowKey(flowId)).catch(() => {});
    if (!Number.isSafeInteger(viewerTab?.id)) throw error;
    const failedUrl = new URL(extensionApi.runtime.getURL('viewer.html'));
    failedUrl.searchParams.set('state', 'internal-error');
    await extensionApi.tabs.update(viewerTab.id, { url: failedUrl.href, active: true });
  }
}

extensionApi.action.onClicked.addListener(tab => {
  void sessionStorageReady
    .then(() => openBoundViewer(tab))
    .catch(() => openStateViewer('internal-error'));
});

function injectionFailure(error, targetUrl) {
  const message = String(error?.message || error || '');
  if (/cannot access|permission|extensions gallery|(?:chrome|about):\/\//i.test(message)) {
    return makeFailureResult(
      'permission-denied',
      'SCRAPE_FAILURE: The browser did not grant access to this tab. Return to the match report and click the extension icon again.',
      targetUrl,
    );
  }
  return makeFailureResult(
    'scrape-failed',
    'SCRAPE_FAILURE: The match report could not be scraped safely. Reload the report, finish playback, show telemetry/statistics, and try again.',
    targetUrl,
  );
}

async function scrapeFlow(flow) {
  let tab;
  try {
    tab = await extensionApi.tabs.get(flow.targetTabId);
  } catch {
    return makeFailureResult(
      'stale-page',
      'STALE_DATA: The original match-report tab was closed. Open the report and click the extension icon again.',
      flow.targetUrl,
    );
  }

  const currentUrl = canonicalMatchUrl(tab.url);
  if (!currentUrl || currentUrl !== flow.targetUrl) {
    return makeFailureResult(
      'stale-page',
      'WRONG_PAGE: The bound tab is no longer on the original match report. No page controls were clicked.',
      flow.targetUrl,
    );
  }

  try {
    await extensionApi.scripting.executeScript({
      target: { tabId: flow.targetTabId },
      files: ['contracts.js', 'scraper.js'],
    });
    const frames = await extensionApi.scripting.executeScript({
      target: { tabId: flow.targetTabId },
      func: () => globalThis.FWMatchAnalyserScraper?.scrape(),
    });
    if (!Array.isArray(frames) || frames.length !== 1 || frames[0].frameId !== 0) {
      throw new Error('Unexpected injected frame result.');
    }
    return validateScrapeResult(frames[0].result, flow.targetUrl);
  } catch (error) {
    return injectionFailure(error, flow.targetUrl);
  }
}

async function readFlow(request, sender) {
  const stored = await extensionApi.storage.session.get(flowKey(request.flowId));
  const raw = stored[flowKey(request.flowId)];
  if (!raw) throw new ContractError('STALE_DATA', 'No session flow exists.');

  let flow;
  try {
    flow = validateFlowRecord(raw, Date.now(), { allowExpired: true });
  } catch (error) {
    await extensionApi.storage.session.remove(flowKey(request.flowId));
    throw error;
  }
  validateMessageSender(
    sender,
    extensionApi.runtime.id,
    flow.viewerTabId,
    extensionApi.runtime.getURL('viewer.html'),
  );
  if (request.nonce !== flow.nonce || request.flowId !== flow.flowId) {
    throw new ContractError('FLOW_MISMATCH', 'Flow credentials do not match.');
  }
  if (flow.expiresAt <= Date.now()) {
    await extensionApi.storage.session.remove(flowKey(request.flowId));
    throw new ContractError('EXPIRED_FLOW', 'Flow expired.');
  }
  return flow;
}

async function handleMessage(message, sender) {
  await sessionStorageReady;
  const request = validateMessageRequest(message);
  const flow = await readFlow(request, sender);

  if (request.type === 'FLOW_CLEAR') {
    await extensionApi.storage.session.remove(flowKey(flow.flowId));
    return clearedReply();
  }
  if (request.type === 'FLOW_GET') {
    if (!flow.result) throw new ContractError('STALE_DATA', 'No scrape has been stored for this flow.');
    return resultReply(flow.result);
  }

  const result = await scrapeFlow(flow);
  const updated = { ...flow, result };
  validateFlowRecord(updated);
  await extensionApi.storage.session.set({ [flowKey(flow.flowId)]: updated });
  return resultReply(result);
}

extensionApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleMessage(message, sender)
    .then(sendResponse)
    .catch(error => sendResponse(errorReply(error)));
  return true;
});

// Closing a viewer clears its report automatically, in addition to the browser-
// session boundary and 30-minute TTL.
extensionApi.tabs.onRemoved.addListener(tabId => {
  void (async () => {
    await sessionStorageReady;
    const all = await extensionApi.storage.session.get(null);
    const remove = [];
    for (const [key, value] of Object.entries(all)) {
      if (key.startsWith(FLOW_PREFIX) && value?.viewerTabId === tabId) remove.push(key);
    }
    if (remove.length) await extensionApi.storage.session.remove(remove);
  })().catch(() => {});
});
