import { SidecarApp, Response } from 'sidecar_sdk';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MONITOR_DIR,
  UI_SCRIPTS,
  hasLsAddress,
  buildTelemetryPayload,
  getLastTelemetryCallMs,
  handleActionRequest,
} from './telemetry/index.mjs';
import { startBackgroundUpdateChecker } from './updater/index.mjs';

const app = new SidecarApp();

const noCacheHeaders = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  Pragma: 'no-cache',
};

function renderAssembledIndexHtml() {
  let html = readFileSync(join(MONITOR_DIR, 'index.html'), 'utf-8');
  for (const f of UI_SCRIPTS) {
    html = html.replace(
      `<script src="/${f}"></script>`,
      `<script>\n${readFileSync(join(MONITOR_DIR, f), 'utf-8')}\n</script>`
    );
  }
  return html;
}

for (const p of ['/', '/index.html']) {
  app.page(p, () => new Response(renderAssembledIndexHtml(), { contentType: 'text/html; charset=utf-8', headers: noCacheHeaders }));
}
for (const f of UI_SCRIPTS) {
  app.page(`/${f}`, () => new Response(readFileSync(join(MONITOR_DIR, f), 'utf-8'), { contentType: 'application/javascript; charset=utf-8', headers: noCacheHeaders }));
}
app.api('/api/telemetry', async (data) => buildTelemetryPayload(data?.conversationId), 'POST');
app.api('/api/telemetry', async (data) => buildTelemetryPayload(data?.conversationId), 'GET');
app.api('/api/action', async (data) => handleActionRequest(data), 'POST');
app.run();
startBackgroundUpdateChecker();

// Background sampler so turn history & quota deltas stay tracked even when HUD pane is closed
let bgSampleRunning = false;
setInterval(async () => {
  if (bgSampleRunning || !hasLsAddress() || Date.now() - getLastTelemetryCallMs() < 3500) return;
  bgSampleRunning = true;
  try {
    await buildTelemetryPayload('auto');
  } catch {
    // ignore background sampling errors
  } finally {
    bgSampleRunning = false;
  }
}, 4000).unref();
