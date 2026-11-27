// Static checks of the extension folder: manifest, permissions, CSP, messages,
// and "trust lint" (no remote code, no network APIs, no HTML injection).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const read = (f) => fs.readFileSync(path.join(EXT, f), 'utf8');
const files = (ext) => fs.readdirSync(EXT, { recursive: true }).filter((f) => f.endsWith(ext)).map(String);
const manifest = JSON.parse(read('manifest.json'));
const messages = JSON.parse(read('_locales/en/messages.json'));
const msg = (key) => messages[key].message;

describe('manifest', () => {
  test('H4 uses host-gated DNR and optional HTTP(S) permissions', () => {
    assert.equal(manifest.manifest_version, 3);
    assert.deepEqual(manifest.permissions, ['declarativeNetRequestWithHostAccess', 'storage']);
    assert.deepEqual(manifest.optional_host_permissions, ['http://*/*', 'https://*/*']);
    for (const key of ['host_permissions', 'optional_permissions', 'content_scripts', 'web_accessible_resources', 'externally_connectable', 'declarative_net_request', 'key', 'update_url']) {
      assert.equal(manifest[key], undefined, key);
    }
  });

  test('has a strict CSP for extension pages', () => {
    const csp = manifest.content_security_policy.extension_pages;
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.doesNotMatch(csp, /unsafe|https?:|\*/);
  });

  test('store title and summary fit the limits and avoid the removed tool name', () => {
    assert.equal(manifest.name, '__MSG_extName__');
    assert.ok(msg('extName').length <= 75, msg('extName'));
    assert.ok(msg('extDescription').length <= 132, msg('extDescription'));
    assert.match(msg('extName'), /Modify HTTP/);
    const all = JSON.stringify(messages) + JSON.stringify(manifest);
    assert.doesNotMatch(all, /modheader/i);
  });

  test('every referenced file exists and the icons have the right sizes', () => {
    const pngSize = (f) => { const b = fs.readFileSync(path.join(EXT, f)); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
    for (const [size, file] of Object.entries(manifest.icons)) assert.deepEqual(pngSize(file), [Number(size), Number(size)], file);
    for (const file of [manifest.background.service_worker, manifest.action.default_popup, manifest.options_ui.page, 'icons/icon.svg']) {
      assert.ok(fs.existsSync(path.join(EXT, file)), file);
    }
  });
});

describe('messages', () => {
  test('placeholders are defined for every $NAME$', () => {
    for (const [key, entry] of Object.entries(messages)) {
      assert.match(key, /^[A-Za-z0-9_]+$/);
      for (const [, name] of entry.message.matchAll(/\$([A-Z0-9_]+)\$/g)) {
        assert.ok(entry.placeholders?.[name.toLowerCase()], `${key}: ${name}`);
      }
    }
  });

  const html = files('.html').map(read).join('\n');
  // UI scripts only: lib/rules.js, model.js and io.js are pure and hold no UI text.
  const js = files('.js').filter((f) => !/lib\/(rules|model|io)\.js$/.test(f)).map(read).join('\n');
  const htmlKeys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1])
    .concat([...html.matchAll(/data-i18n-attr="([^"]+)"/g)].flatMap((m) => m[1].split(';').map((p) => p.split(':')[1].trim())));
  // Message keys in JS are camelCase string literals; a few literals are API values.
  const NOT_MESSAGES = new Set(['regexFilter', 'urlFilter', 'viewBox', 'saveState', 'destinationHosts', 'initiatorHosts', 'destinationOrigin']);
  const jsKeys = [...js.matchAll(/'([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)'/g)].map((m) => m[1]).filter((k) => !NOT_MESSAGES.has(k));
  const manifestKeys = [...JSON.stringify(manifest).matchAll(/__MSG_(\w+)__/g)].map((m) => m[1]);

  test('every key used by the pages and scripts exists', () => {
    for (const key of [...htmlKeys, ...jsKeys, ...manifestKeys]) assert.ok(messages[key], `missing message: ${key}`);
  });

  test('every message is used somewhere', () => {
    const used = new Set([...htmlKeys, ...jsKeys, ...manifestKeys]);
    assert.deepEqual(Object.keys(messages).filter((k) => !used.has(k)), []);
  });
});

describe('trust lint', () => {
  const sources = [...files('.js'), ...files('.html'), ...files('.css')].map((f) => [f, read(f)]);

  test('no remote URLs (only the SVG namespace and example.com syntax examples)', () => {
    const allowed = (u) => ['http://www.w3.org/2000/svg', 'https://api.example.com', 'http://*/*',
      'https://*/*', 'https://${host}/', 'http://localhost:3000'].includes(u) || /^https?:\/\/(\[a-z\]\+\\+\.)?example\\*\.com\//.test(u);
    for (const [file, text] of sources) {
      const urls = [...text.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((m) => m[0]).filter((u) => !allowed(u));
      assert.deepEqual(urls, [], file);
    }
  });

  test('no eval, HTML injection or network APIs', () => {
    const banned = [/\beval\s*\(/, /new\s+Function\s*\(/, /\.innerHTML\b/, /\.outerHTML\s*=/, /insertAdjacentHTML/, /document\.write/,
      /\bfetch\s*\(/, /XMLHttpRequest/, /new\s+WebSocket/, /sendBeacon/, /importScripts/, /EventSource/];
    for (const [file, text] of sources.filter(([f]) => f.endsWith('.js'))) {
      for (const pattern of banned) assert.doesNotMatch(text, pattern, `${file}: ${pattern}`);
    }
  });

  test('no inline scripts, inline styles or inline event handlers in pages', () => {
    for (const [file, text] of sources.filter(([f]) => f.endsWith('.html'))) {
      assert.doesNotMatch(text, /<script(?![^>]*\bsrc=)[^>]*>/, file);
      assert.doesNotMatch(text, /\sstyle=/, file);
      assert.doesNotMatch(text, /\son[a-z]+=/i, file);
      assert.doesNotMatch(text, /<style/, file);
    }
  });

  test('no leftover debugging', () => {
    for (const [file, text] of sources.filter(([f]) => f.endsWith('.js'))) {
      assert.doesNotMatch(text, /console\.(log|debug|info)\b|debugger;/, file);
    }
  });
});

test('S1 privacy page affirms Limited Use compliance', () => {
  const policy = read('../site/privacy.html');
  assert.match(policy, /KeenKit Headers’ use of information received from Chrome APIs adheres to the/);
  assert.match(policy, /Chrome Web Store User Data Policy<\/a>, including the Limited Use requirements/);
  assert.match(policy, /Your browser sends configured request header names and values/);
  assert.match(policy, /plaintext header values/);
});

test('H1 the placeholder and filter help show the hostname separator', () => {
  assert.match(msg('filterUrlPlaceholder'), /\|\|example\.com\^/);
  assert.match(read('options.js'), /'\|\|example\.com\^', 'syntaxDomain'/);
});
