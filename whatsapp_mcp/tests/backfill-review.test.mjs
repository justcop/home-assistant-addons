// Legacy recovery endpoints must remain retired after the history archive is complete.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArchiveServer } from '../archive-server.mjs';

test('retired history backfill and trial-merge endpoints cannot restart old jobs',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wa-retired-history-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const checkpoint=path.join(dir,'.history-backfill-v2.json');
  const fixture='{"schema":2,"active":false,"chats":{}}';
  fs.writeFileSync(checkpoint,fixture);
  const app=createArchiveServer({apiToken:'test',storagePath:dir,allowPeer:()=>true});
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>app.close(resolve)));
  const base='http://127.0.0.1:'+app.address().port;
  for(const endpoint of ['/api/archive/recovery','/api/archive/backfill','/api/archive/backfill/recheck','/api/archive/merge']){
    assert.equal((await fetch(base+endpoint)).status,404,endpoint+' must not expose stale progress');
    assert.equal((await fetch(base+endpoint,{method:'POST',headers:{
      'Content-Type':'application/json','X-WhatsApp-Recovery-Action':'1',
      'X-WhatsApp-Backfill-Action':'1','X-WhatsApp-Merge-Action':'1'
    },body:'{"action":"resume"}'})).status,405,endpoint+' must not resume recovery');
  }
  assert.equal(fs.readFileSync(checkpoint,'utf8'),fixture,
    'Retired progress files are preserved but must never be modified');
});

test('non-ingress clients still receive access denial before route dispatch',async t=>{
  const app=createArchiveServer({apiToken:'test'});
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>app.close(resolve)));
  const base='http://127.0.0.1:'+app.address().port;
  assert.equal((await fetch(base+'/api/archive/recovery')).status,403);
});
