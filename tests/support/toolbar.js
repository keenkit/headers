import { waitFor } from './harness.js';
import { normalizeState, applyProfile } from '../../extension/lib/model.js';

const DEMO_PROFILE = {
  id: 'demo', num: 1, name: 'Staging API', scopeMode: 'https', destinationOrigin: 'https://staging.example.com',
  requestHeaders: [
    { id: 'd1', name: 'Authorization', value: 'Bearer demo-token', operation: 'set' },
    { id: 'd2', name: 'X-Debug-Mode', value: '1', operation: 'set' },
  ],
  responseHeaders: [{ id: 'd3', name: 'Cache-Control', value: 'no-store', operation: 'set' }],
};

export async function openToolbarPopup({ options, popup, probe, browser }) {
  const state = normalizeState({ profiles: [DEMO_PROFILE] });
  applyProfile(state, state.profiles[0]);
  await probe.evaluate((data) => chrome.storage.local.set({ state: data }), state);
  const report = () => probe.evaluate(async () => (await chrome.storage.session.get('status')).status);
  const isMode = (mode) => (current) => current?.revision === state.revision && current.mode === mode;
  await waitFor(report, isMode('no_access'), { message: 'demo permission status' });

  // Open the actual toolbar surface to verify the extension action opens it.
  await options.reload();
  await options.bringToFront();
  await options.click('#access-button');
  await waitFor(report, isMode('active'), { message: 'demo site access granted' });
  const tabs = await browser.context.newCDPSession(options);
  try {
    await tabs.send('Target.setDiscoverTargets', { discover: true });
    const existing = new Set((await tabs.send('Target.getTargets')).targetInfos.map((target) => target.targetId));
    await options.evaluate(() => chrome.action.openPopup());
    await waitFor(() => tabs.send('Target.getTargets'), ({ targetInfos }) =>
      targetInfos.some((target) => !existing.has(target.targetId) && target.url === browser.url('popup.html')),
    { message: 'real Chrome toolbar popup' });
  } finally {
    await tabs.detach();
  }

  await popup.reload();
  await waitFor(() => popup.locator('#status').innerText(), (text) => text === '3 enabled modifications');
}
