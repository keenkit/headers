// Test harness: a local echo server and a Chromium with the unpacked extension.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from './playwright.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const EXTENSION_DIR = path.join(ROOT, 'extension');
export const TMP_DIR = path.join(ROOT, 'tests/.tmp');

/** Keeps every temporary file (browser profiles, downloads) inside tests/.tmp. */
export function useLocalTmp() {
  fs.mkdirSync(path.join(TMP_DIR, 'os'), { recursive: true });
  process.env.TMPDIR = path.join(TMP_DIR, 'os');
}

export function cleanTmp() {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
}

export const KNOWN_RESPONSE_HEADERS = { 'x-echo-server': 'keenkit-test', 'x-remove-me': 'present' };

/**
 * Echo server on 127.0.0.1 with a free high port chosen by the OS.
 *   /page            small HTML page to run fetch() from
 *   /stage/*         in-memory files registered with server.files.set()
 *   anything else    JSON {path, headers} with the request headers received
 * Every response carries KNOWN_RESPONSE_HEADERS.
 */
export async function startEchoServer({ tls = false } = {}) {
  const files = new Map();
  const respond = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const base = {
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': req.headers.origin ?? '*',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] ?? '',
      ...KNOWN_RESPONSE_HEADERS,
    };
    if (files.has(url.pathname)) {
      const { type, body } = files.get(url.pathname);
      res.writeHead(200, { ...base, 'Content-Type': type });
      res.end(body);
    } else if (url.pathname === '/redirect') {
      res.writeHead(302, { ...base, Location: url.searchParams.get('to') });
      res.end();
    } else if (url.pathname === '/page') {
      res.writeHead(200, { ...base, 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>Echo test page</title><p>Echo test page</p>');
    } else {
      res.writeHead(200, { ...base, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ path: url.pathname, headers: req.headers }, null, 2));
    }
  };
  let server;
  if (tls) {
    const key = path.join(TMP_DIR, 'tls-key.pem');
    const cert = path.join(TMP_DIR, 'tls-cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=api.headers.test',
      '-days', '1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, respond);
  } else server = http.createServer(respond);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    origin: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`,
    port,
    files,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

// Write fixture permissions only to the temporary copy of the extension.
export function prepareExtension(name, hostPermissions) {
  const dir = path.join(TMP_DIR, name);
  fs.cpSync(EXTENSION_DIR, dir, { recursive: true });
  const filename = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
  manifest.host_permissions = hostPermissions;
  fs.writeFileSync(filename, JSON.stringify(manifest));
  return dir;
}

/**
 * Launches the shared Playwright Chrome for Testing with the extension.
 */
export async function launchWithExtension(extensionDir, name, { args = [] } = {}) {
  const userDataDir = path.join(TMP_DIR, `profile-${name}`);
  fs.rmSync(userDataDir, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, ...args],
  });
  try {
    let [worker] = context.serviceWorkers();
    worker ??= await context.waitForEvent('serviceworker', { timeout: 15_000 });
    const extensionId = new URL(worker.url()).host;
    return { context, worker, extensionId, url: (page) => `chrome-extension://${extensionId}/${page}` };
  } catch (error) {
    await context.close();
    throw error;
  }
}

/** Polls fn() until check(value) is true; returns the last value or throws. */
export async function waitFor(fn, check, { timeout = 8000, interval = 100, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let value;
  for (;;) {
    value = await fn();
    if (check(value)) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${message}; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

/** fetch() from inside a page; returns the echoed request headers and the response headers. */
export function fetchEcho(page, url, headers = {}) {
  return page.evaluate(async ({ url: target, headers: sent }) => {
    const response = await fetch(target, { headers: sent, cache: 'no-store' });
    const body = await response.json();
    return { request: body.headers, response: Object.fromEntries(response.headers) };
  }, { url, headers });
}

/** Collects console errors and page errors (CSP violations show up here). */
export function watchErrors(page, sink) {
  page.on('console', (msg) => { if (msg.type() === 'error') sink.push(`${page.url()}: ${msg.text()}`); });
  page.on('pageerror', (error) => sink.push(`${page.url()}: ${error.message}`));
}
