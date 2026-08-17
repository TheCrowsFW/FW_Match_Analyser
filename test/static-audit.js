'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const suppliedFiles = [
  'analytics.js',
  'analytics.test.js',
  'background.js',
  'browser-compat.test.js',
  'contracts.js',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
  'integration.test.js',
  'manifest.json',
  'package.json',
  'parser.js',
  'parser.test.js',
  'presentation.js',
  'scraper.js',
  'scraper.test.js',
  'smoke.test.js',
  'viewer.html',
  'viewer.js',
  'viewer.test.js',
];

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

function assertRegular(relative) {
  const target = path.join(root, relative);
  const stat = fs.lstatSync(target);
  assert.equal(stat.isSymbolicLink(), false, `${relative} must not be a symlink`);
  assert.equal(stat.isFile(), true, `${relative} must be a regular file`);
}

for (const relative of suppliedFiles) assertRegular(relative);

const manifest = JSON.parse(read('manifest.json'));
const pkg = JSON.parse(read('package.json'));
const background = read('background.js');
const contracts = read('contracts.js');
const parser = read('parser.js');
const analytics = read('analytics.js');
const presentation = read('presentation.js');
const scraper = read('scraper.js');
const viewer = read('viewer.js');
const html = read('viewer.html');
const runtime = [background, contracts, parser, analytics, presentation, scraper, viewer].join('\n');

assert.equal(manifest.manifest_version, 3);
assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage']);
assert.equal(Object.hasOwn(manifest, 'host_permissions'), false);
assert.equal(Object.hasOwn(manifest, 'content_scripts'), false);
assert.equal(Object.hasOwn(manifest, 'externally_connectable'), false);
assert.deepEqual(manifest.background.scripts, ['contracts.js', 'background.js']);
assert.equal(manifest.background.service_worker, 'background.js');
assert.equal(manifest.version, '0.8.1');
assert.equal(manifest.version_name, '0.8.1-local');
assert.equal(manifest.minimum_chrome_version, '102');
assert.equal(
  manifest.content_security_policy.extension_pages,
  "script-src 'self'; connect-src 'none'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
);

assert.equal(Object.hasOwn(pkg, 'dependencies'), false);
assert.equal(Object.hasOwn(pkg, 'devDependencies'), false);
assert.equal(Object.hasOwn(pkg, 'scripts') && typeof pkg.scripts.verify === 'string', true);

const scriptSources = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map(match => match[1]);
assert.deepEqual(scriptSources, ['contracts.js', 'parser.js', 'analytics.js', 'presentation.js', 'viewer.js']);
for (const source of scriptSources) {
  assert.equal(/^https?:|^\/\//i.test(source), false, `remote script source: ${source}`);
  assert.equal(fs.existsSync(path.join(root, source)), true, `missing local script: ${source}`);
}
assert.equal(/<(?:iframe|object|embed)\b/i.test(html), false);
assert.equal(/\son\w+\s*=/i.test(html), false, 'inline event handlers are forbidden');

const forbiddenRuntimePatterns = [
  [/\bfetch\s*\(/, 'fetch'],
  [/\bXMLHttpRequest\b/, 'XMLHttpRequest'],
  [/\bWebSocket\b/, 'WebSocket'],
  [/\bEventSource\b/, 'EventSource'],
  [/\bsendBeacon\b/, 'sendBeacon'],
  [/\b(?:chrome|browser|extensionApi)\.downloads\b/, 'downloads API'],
  [/\b(?:chrome|browser|extensionApi)\.tabs\.captureVisibleTab\b/, 'tab screenshot API'],
  [/\b(?:chrome|browser|extensionApi)\.tabCapture\b/, 'tab capture API'],
  [/\b(?:chrome|browser|extensionApi)\.desktopCapture\b/, 'desktop capture API'],
  [/\bgetDisplayMedia\b/, 'screen capture API'],
  [/\b(?:chrome|browser|extensionApi)\.cookies\b/, 'cookies API'],
  [/\bdocument\.cookie\b/, 'document.cookie'],
  [/\blocalStorage\b/, 'localStorage'],
  [/\bsessionStorage\b/, 'sessionStorage'],
  [/\bindexedDB\b/, 'IndexedDB'],
  [/\b(?:chrome|browser|extensionApi)\.storage\.(?:local|sync)\b/, 'persistent extension storage'],
  [/\beval\s*\(/, 'eval'],
  [/\bnew\s+Function\b/, 'Function constructor'],
  [/\bdocument\.write\b/, 'document.write'],
];
for (const [pattern, label] of forbiddenRuntimePatterns) {
  assert.equal(pattern.test(runtime), false, `${label} must not appear in runtime code`);
}

assert.match(background, /globalThis\.browser \?\? globalThis\.chrome/);
assert.match(background, /extensionApi\.runtime\.getURL\('viewer\.html'\)/);
assert.match(background, /validateScrapeResult\(frames\[0\]\.result, flow\.targetUrl\)/);
assert.match(background, /extensionApi\.storage\.session/);
assert.match(background, /setAccessLevel\(\{ accessLevel: 'TRUSTED_CONTEXTS' \}\)/);
assert.match(background, /setAccessLevel\('TRUSTED_CONTEXTS'\)/);
assert.match(background, /expiresAt: now \+ FLOW_TTL_MS/);
assert.equal(/(?:chrome|browser|extensionApi)\.tabs\.query/.test(background), false, 'global tab scanning is forbidden');
assert.equal(/chrome-extension:/.test(contracts), false, 'sender validation must not be Chrome-protocol-specific');

assert.equal(/\.click\s*\(/.test(scraper), false, 'the scraper must never synthesize page clicks');
assert.equal(/dispatchEvent|\.focus\s*\(|\.submit\s*\(/.test(scraper), false, 'the scraper must not drive page controls');
assert.equal(/MutationObserver/.test(scraper), false, 'the read-only scraper must not wait on self-triggered page mutations');

for (const unsafe of [
  /\$\{e\.message\}/,
  /\$\{s\.passType\}/,
  /\$\{s\.shotType\}/,
  /<span class="out-badge \$\{oc\}">\$\{ol\}<\/span>/,
]) assert.equal(unsafe.test(viewer), false, `unescaped renderer interpolation: ${unsafe}`);
assert.match(viewer, /escapeHtml\(s\.passType\)/);
assert.match(viewer, /escapeHtml\(s\.shotType\)/);
assert.match(viewer, /showErrors\(\[String\(error\?\.message/);
assert.match(viewer, /canvas\.toBlob\(resolve, 'image\/jpeg', 0\.92\)/);
assert.match(viewer, /anchor\.download = filename/);
assert.match(viewer, /data-export-scope="full-view"/);
assert.match(viewer, /FULL_VIEW_EXPORT_WIDTH = 1920/);
assert.match(viewer, /FULL_VIEW_EXPORT_HEIGHT = 1080/);
assert.match(viewer, /renderPossessionHighlight\(opp\)/);
assert.match(viewer, /marker-end="url\(#\$\{id\}\)"/);
assert.equal(/<foreignObject\s|<image\s/i.test(viewer), false, 'JPG export must not embed DOM or images');

for (const relative of ['icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png']) {
  const data = fs.readFileSync(path.join(root, relative));
  assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${relative} PNG signature`);
  const chunks = [];
  for (let offset = 8; offset + 12 <= data.length;) {
    const length = data.readUInt32BE(offset);
    const type = data.subarray(offset + 4, offset + 8).toString('ascii');
    chunks.push(type);
    offset += 12 + length;
  }
  assert.deepEqual([...new Set(chunks)].sort(), ['IDAT', 'IEND', 'IHDR']);
}

const secretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:password|passwd|secret)\s*[:=]\s*['"][^'"]{8,}/i,
  /\bBearer\s+eyJ[A-Za-z0-9_-]+\./,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
];
for (const relative of fs.readdirSync(root, { recursive: true })) {
  const target = path.join(root, relative);
  if (!fs.lstatSync(target).isFile() || /\.png$/.test(relative)) continue;
  const text = fs.readFileSync(target, 'utf8');
  for (const pattern of secretPatterns) {
    assert.equal(pattern.test(text), false, `possible secret in ${relative}`);
  }
}

const hashes = Object.fromEntries(suppliedFiles.map(relative => [
  relative,
  crypto.createHash('sha256').update(fs.readFileSync(path.join(root, relative))).digest('hex'),
]));
console.log(`Static security audit PASS: ${suppliedFiles.length} supplied files re-audited.`);
console.log(`Runtime network/dynamic-execution/persistent-storage sinks: 0.`);
console.log(`Supplied-file SHA-256 entries recorded: ${Object.keys(hashes).length}.`);
