import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read=file=>fs.readFileSync(new URL('../'+file,import.meta.url),'utf8');

test('WhatsApp preserves normal live and reconnect sync without background historical requests',()=>{
  const patch=read('patch-upstream.mjs');
  const launch=read('run.mjs');
  const docker=read('Dockerfile');
  // The pinned upstream supplies the normal syncFullHistory:false setting.
  // No forced FULL callbacks, per-chat requests, or legacy workers are installed.
  assert.doesNotMatch(patch,/syncFullHistory:\s*true|shouldSyncHistoryMessage|startResumableHistoryBackfill/);
  assert.doesNotMatch(launch,/WHATSAPP_HISTORY_BACKFILL|startHistoryRecoveryMonitor|runScheduledArchiveMerge/);
  assert.doesNotMatch(docker,/history-backfill\.ts|history-observer\.ts|history-metrics\.mjs|history-recovery\.mjs|history-alerts\.mjs/);
  // A reconnect/replay must still respect the user's prior deletions.
  assert.match(patch,/privacyRetention\.purge/);
  assert.match(patch,/deleted_ts IS NOT NULL/);
  assert.match(launch,/runScheduledPhoneImport/);
});

test('advanced Android import and verified rollback remain available without historical-sync controls',()=>{
  const html=read('archive-ui/index.html');
  const app=read('archive-ui/app.js');
  const server=read('archive-server.mjs');
  const a=html.indexOf('<details id="advanced-phone-import"');
  const b=html.indexOf('<div id="search-view"',a);
  assert.ok(a>=0 && b>a);
  assert.match(html.slice(a,b),/phone-import-local-analyze/);
  assert.match(html.slice(a,b),/phone-import-finalise/);
  assert.doesNotMatch(html,/show-backfill|backfill-view|history-recovery-ui\.js/);
  assert.doesNotMatch(app,/showBackfill|updateBackfill|backfill-view|api\/archive\/backfill/);
  assert.doesNotMatch(server,/api\/archive\/(backfill|recovery|merge)/);
  assert.match(server,/api\/phone-import\/status/);
  assert.match(server,/startLocalPhoneAnalysis/);
  assert.match(server,/finalisePhoneImport/);
});
