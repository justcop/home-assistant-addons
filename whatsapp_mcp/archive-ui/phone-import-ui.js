(() => {
  const el=id=>document.getElementById('phone-import-'+id);
  if(!el('analyze'))return;
  const status=el('status');
  let active=false;
  let poll=null;
  let localPoll=null;
  let lastBlocked=false;
  const mib=n=>(n/1048576).toFixed(1)+' MiB';
  function localMessage(s){
    switch(s?.state){
      case 'missing': return 'Waiting for msgstore.db.crypt15 in /media/storage or /media/storage/whatsapp-phone-import-inbox. Copy as .part when possible, then rename after transfer.';
      case 'copying': return 'Copy in progress ('+mib(s.size||0)+') in '+s.folder+'. Once the .part file is renamed, the app will check that it has stopped changing.';
      case 'settling': return 'Encrypted file detected in '+s.folder+' ('+mib(s.size)+'). Checking that copying has finished: '+s.remainingSeconds+' seconds remaining.';
      case 'ready': return 'Encrypted backup ready in '+s.folder+' ('+mib(s.size)+'). Enter the 64-character key and select Analyse database from Home Assistant folder.';
      default: return 'Local import inbox unavailable. Verify the folder and its permissions on /media/storage.';
    }
  }
  async function refreshLocal(){
    try{
      const local=await call('local-status');
      el('local-status').textContent=localMessage(local);
      el('local-analyze').disabled=active||lastBlocked||local.state!=='ready';
    }catch{
      el('local-status').textContent='Cannot check local inbox right now. Will retry automatically.';
      el('local-analyze').disabled=true;
    }finally{
      if(localPoll)clearTimeout(localPoll);
      localPoll=setTimeout(refreshLocal,5000);
      localPoll?.unref?.(); // Node synthetic UI tests must not be held open by the watcher.
    }
  }

  async function call(action,options={}){
    const response=await fetch('api/phone-import/'+action,{cache:'no-store',...options});
    const data=await response.json().catch(()=>({error:'Private import request failed'}));
    if(!response.ok)throw Error(data.error||'Import request failed');
    return data;
  }
  const uploadChunkBytes=2*1024*1024;
  const maxChunkRetries=6;
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  // Ingress can lose a response after the server has durably fsynced a chunk.
  // Bound each request, then reconcile against the server's recorded offset.
  async function uploadCall(action,options={}){
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),120000);
    try{return await call(action,{...options,signal:controller.signal});}
    finally{clearTimeout(timer);}
  }
  const uploadedLabel=(bytes,total)=>
    (bytes/(1024*1024)).toFixed(1)+' / '+(total/(1024*1024)).toFixed(1)+' MiB ('+Math.floor(bytes*100/total)+'%)';
  function matchingUpload(upload,size,fingerprint){
    return upload&&upload.size===size&&upload.fingerprint===fingerprint
      &&Number.isSafeInteger(upload.received)&&upload.received>=0&&upload.received<=size;
  }
  async function sendEncryptedUpload(file,fingerprint){
    const beginHeaders={'X-WhatsApp-Phone-Import':'1','Content-Type':'application/json'};
    let upload;
    try{
      upload=await uploadCall('begin',{method:'POST',headers:beginHeaders,body:JSON.stringify({size:file.size,fingerprint})});
    }catch(error){
      const previous=await uploadCall('status').catch(()=>null);
      if(!matchingUpload(previous?.upload,file.size,fingerprint))throw error;
      upload=previous.upload;
    }
    if(!matchingUpload(upload,file.size,fingerprint))throw Error('Upload state did not match the selected file. No data was overwritten.');
    let retries=0;
    while(upload.received<file.size){
      const offset=upload.received;
      const length=Math.min(uploadChunkBytes,file.size-offset);
      status.textContent='Uploading encrypted backup: '+uploadedLabel(offset,file.size)+'. You can reselect the same file to resume after an interruption.';
      try{
        const next=await uploadCall('chunk',{method:'POST',
          headers:{'X-WhatsApp-Phone-Import':'1','Content-Type':'application/octet-stream',
            'X-WhatsApp-Upload-Offset':String(offset),
            'X-WhatsApp-Upload-Fingerprint':fingerprint,
            'X-WhatsApp-Upload-Length':String(length)},
          body:file.slice(offset,offset+length)});
        if(!matchingUpload(next,file.size,fingerprint)||next.received!==offset+length)
          throw Error('Unexpected upload acknowledgement');
        upload=next;
        retries=0;
      }catch(error){
        // A lost HTTP response is not proof that the chunk failed to commit.
        const server=await uploadCall('status').catch(()=>null);
        const current=server?.upload;
        if(matchingUpload(current,file.size,fingerprint)){
          if(current.received>offset){
            if(current.received>offset+length)throw Error('Upload advanced unexpectedly; reselect the same file to resume safely.');
            upload=current;
            retries=0;
            continue;
          }
        }else if(current){
          throw Error('Another encrypted upload is present. Discard it explicitly if you intend to replace it.');
        }
        if(++retries>maxChunkRetries)
          throw Error('Upload paused at '+uploadedLabel(offset,file.size)+'. '+(error?.message||'Connection lost')+
            '. Select the same .crypt15 file and press Analyse to resume; the saved bytes and previous preview are retained.');
        status.textContent='Upload interrupted at '+uploadedLabel(offset,file.size)+
          '. Reconnecting ('+retries+'/'+maxChunkRetries+')…';
        await sleep(Math.min(1000*2**(retries-1),10000));
        // Recheck after a delayed filesystem flush before resending the same offset.
        const updated=await uploadCall('status').catch(()=>null);
        if(matchingUpload(updated?.upload,file.size,fingerprint)&&updated.upload.received>offset){
          upload=updated.upload;
          retries=0;
        }
      }
    }
    status.textContent='Encrypted upload complete ('+uploadedLabel(file.size,file.size)+'). Starting local analysis…';
    return upload;
  }
  async function refresh(){
    const s=await call('status');const p=s.preview;
    lastBlocked=!!(s.busy||s.requested||s.rollbackPresent);
    el('local-analyze').disabled=active||lastBlocked||s.local?.state!=='ready';
    el('prepare').disabled=active||s.busy||s.requested||s.rollbackPresent||!!s.upload||!s.ready||!p?.additional;
    el('cancel').disabled=active||s.busy||s.requested||s.rollbackPresent||!(p||s.upload);
    el('finalise').disabled=active||!s.rollbackPresent||!s.report?.success;
    el('cancel').textContent=s.upload?'Discard replacement upload':'Discard preview';
    const retained=p&&s.upload?' Previous preview retained: '+p.additional+' eligible messages.':'';
    if(['copying-local','decrypting','analysing'].includes(s.job?.state))status.textContent=s.job.state==='copying-local'?'Taking private snapshot of local encrypted backup…':s.job.state==='decrypting'?'Authenticating and decrypting locally…':'Analysing message history locally…';
    else if(s.job?.state==='failed')status.textContent=s.job.error+retained;
    else if(s.report?.success&&s.rollbackPresent)status.textContent='Imported '+s.report.added+' messages. Verify search and history before finalising, then run a fresh encrypted backup.';
    else if(s.report?.success===false)status.textContent='Import failed at restart; contact the administrator. Existing archive should be retained.';
    else if(s.requested)status.textContent='Import approved. Restart the WhatsApp app in Home Assistant to apply it offline.';
    else if(s.upload)status.textContent='Encrypted upload: '+Math.floor(100*s.upload.received/s.upload.size)+'%. Select the same file to resume.'+retained;
    else if(p)status.textContent='Matched '+p.overlap+' existing messages; '+p.additional+' eligible messages (including '+p.newChatMessages+' in '+p.newChats+' phone-only conversations); '+p.skippedIdentity+' unresolved identities, '+p.skippedInRange+' in-range gaps skipped, '+(p.recoveredInRange||0)+' in-range gaps recovered, '+p.skippedSuppressed+' suppressed, '+p.skippedUnsupported+' unsupported and '+p.skippedDuplicate+' duplicate/ambiguous rows skipped.'+(p.unsupportedTypes?' Unsupported type counts: '+Object.entries(p.unsupportedTypes).map(([type,n])=>type+': '+n).join(', '):'');
    else status.textContent='No staged phone import.';
    if(['copying-local','decrypting','analysing'].includes(s.job?.state)){if(!poll)poll=setTimeout(()=>{poll=null;refresh().catch(()=>{});},2000);}
  }
  async function post(action,confirmText){
    const headers={'X-WhatsApp-Phone-Import':'1'};
    if(confirmText)headers['X-WhatsApp-Import-Confirm']=confirmText;
    await call(action,{method:'POST',headers});await refresh();
  }
  async function action(fn){
    if(active)return;
    active=true;
    el('analyze').disabled=true;
    el('local-analyze').disabled=true;
    try{await fn();}
    catch(e){status.textContent=e.message;}
    finally{
      active=false;el('analyze').disabled=false;
      try{await refresh();}catch{}
      refreshLocal().catch(()=>{});
    }
  }
  el('local-analyze').addEventListener('click',()=>action(async()=>{
    const key=el('key').value.replace(/\s/g,'');
    if(!(/^[0-9a-fA-F]{64}$/.test(key)))throw Error('Enter the 64-character WhatsApp backup encryption key.');
    const local=await call('local-status');
    if(local.state!=='ready')throw Error('Local encrypted file is not ready. Keep copying or allow the stability check to finish.');
    const headers={'X-WhatsApp-Phone-Import':'1','Content-Type':'application/json',
      'X-WhatsApp-Include-New-Chats':el('new-chats').checked?'1':'0',
      'X-WhatsApp-Include-Gaps':el('gaps').checked?'1':'0'};
    await call('analyze-local',{method:'POST',headers,body:JSON.stringify({key})});
    el('key').value='';
    await refresh();
  }));
  el('analyze').addEventListener('click',()=>action(async()=>{
    const file=el('file').files[0],key=el('key').value.replace(/\s/g,'');
    if(!file||!file.name.endsWith('.crypt15')||!(/^[0-9a-fA-F]{64}$/.test(key)))throw Error('Select a full .crypt15 database and enter its 64-character hex key.');
    if(file.size>16*1024**3)throw Error('File exceeds 16 GiB encrypted upload limit.');
    if(!crypto.subtle)throw Error('Use the trusted HTTPS Home Assistant interface for private imports.');
    // Sampled fingerprint permits safe, bounded resumption without hashing the whole file.
    const sample=await new Blob([String(file.size)+':'+file.lastModified,file.slice(0,65536),file.slice(Math.max(0,file.size-65536))]).arrayBuffer();
    const fingerprint=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',sample)),b=>b.toString(16).padStart(2,'0')).join('');
    await sendEncryptedUpload(file,fingerprint);
    el('key').value='';
    await call('analyze',{method:'POST',headers:{'X-WhatsApp-Phone-Import':'1','Content-Type':'application/json','X-WhatsApp-Include-New-Chats':el('new-chats').checked?'1':'0','X-WhatsApp-Include-Gaps':el('gaps').checked?'1':'0'},body:JSON.stringify({key})});
    await refresh();
  }));
  el('prepare').addEventListener('click',()=>{if(window.confirm('Approve importing eligible messages at the next app restart?'))action(()=>post('prepare','IMPORT PHONE HISTORY'));});
  el('cancel').addEventListener('click',()=>action(()=>post('cancel')));
  el('finalise').addEventListener('click',()=>{if(window.confirm('Have you verified the imported archive? Finalising removes temporary plaintext files and the local rollback copy.'))action(()=>post('finalise','FINALISE VERIFIED IMPORT'));});
  refresh().catch(()=>{status.textContent='Could not read phone import status.';});
  refreshLocal().catch(()=>{});
})();
