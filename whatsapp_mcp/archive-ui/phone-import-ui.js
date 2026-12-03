(() => {
  const el=id=>document.getElementById('phone-import-'+id);
  if(!el('analyze'))return;
  const status=el('status');
  let active=false;
  let poll=null;
  async function call(action,options={}){
    const response=await fetch('api/phone-import/'+action,{cache:'no-store',...options});
    const data=await response.json().catch(()=>({error:'Private import request failed'}));
    if(!response.ok)throw Error(data.error||'Import request failed');
    return data;
  }
  async function refresh(){
    const s=await call('status');const p=s.preview;
    el('prepare').disabled=active||s.busy||s.requested||s.rollbackPresent||!!s.upload||!s.ready||!p?.additional;
    el('cancel').disabled=active||s.busy||s.requested||s.rollbackPresent||!(p||s.upload);
    el('finalise').disabled=active||!s.rollbackPresent||!s.report?.success;
    el('cancel').textContent=s.upload?'Discard replacement upload':'Discard preview';
    const retained=p&&s.upload?' Previous preview retained: '+p.additional+' eligible messages.':'';
    if(s.job?.state==='decrypting'||s.job?.state==='analysing')status.textContent=s.job.state==='decrypting'?'Authenticating and decrypting locally…':'Analysing message history locally…';
    else if(s.job?.state==='failed')status.textContent=s.job.error+retained;
    else if(s.report?.success&&s.rollbackPresent)status.textContent='Imported '+s.report.added+' messages. Verify search and history before finalising, then run a fresh encrypted backup.';
    else if(s.report?.success===false)status.textContent='Import failed at restart; contact the administrator. Existing archive should be retained.';
    else if(s.requested)status.textContent='Import approved. Restart the WhatsApp app in Home Assistant to apply it offline.';
    else if(s.upload)status.textContent='Encrypted upload: '+Math.floor(100*s.upload.received/s.upload.size)+'%. Select the same file to resume.'+retained;
    else if(p)status.textContent='Matched '+p.overlap+' existing messages; '+p.additional+' eligible messages (including '+p.newChatMessages+' in '+p.newChats+' phone-only conversations); '+p.skippedIdentity+' unresolved identities, '+p.skippedInRange+' in-range gaps skipped, '+(p.recoveredInRange||0)+' in-range gaps recovered, '+p.skippedSuppressed+' suppressed, '+p.skippedUnsupported+' unsupported and '+p.skippedDuplicate+' duplicate/ambiguous rows skipped.'+(p.unsupportedTypes?' Unsupported type counts: '+Object.entries(p.unsupportedTypes).map(([type,n])=>type+': '+n).join(', '):'');
    else status.textContent='No staged phone import.';
    if(s.job?.state==='decrypting'||s.job?.state==='analysing'){if(!poll)poll=setTimeout(()=>{poll=null;refresh().catch(()=>{});},2000);}
  }
  async function post(action,confirmText){
    const headers={'X-WhatsApp-Phone-Import':'1'};
    if(confirmText)headers['X-WhatsApp-Import-Confirm']=confirmText;
    await call(action,{method:'POST',headers});await refresh();
  }
  async function action(fn){if(active)return;active=true;el('analyze').disabled=true;try{await fn();}catch(e){status.textContent=e.message;}finally{active=false;el('analyze').disabled=false;try{const s=await call('status');el('prepare').disabled=s.busy||s.requested||s.rollbackPresent||!!s.upload||!s.ready||!s.preview?.additional;el('cancel').disabled=s.busy||s.requested||s.rollbackPresent||!(s.preview||s.upload);el('finalise').disabled=!s.rollbackPresent||!s.report?.success;}catch{}}}
  el('analyze').addEventListener('click',()=>action(async()=>{
    const file=el('file').files[0],key=el('key').value.replace(/\s/g,'');
    if(!file||!file.name.endsWith('.crypt15')||!(/^[0-9a-fA-F]{64}$/.test(key)))throw Error('Select a full .crypt15 database and enter its 64-character hex key.');
    if(file.size>16*1024**3)throw Error('File exceeds 16 GiB encrypted upload limit.');
    if(!crypto.subtle)throw Error('Use the trusted HTTPS Home Assistant interface for private imports.');
    const CHUNK=4*1024*1024;
    // Sampled fingerprint identifies the selected file for resuming; full
    // ciphertext authenticity is independently checked during decryption.
    const sample=await new Blob([String(file.size)+':'+file.lastModified,file.slice(0,65536),file.slice(Math.max(0,file.size-65536))]).arrayBuffer();
    const fingerprint=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',sample)),b=>b.toString(16).padStart(2,'0')).join('');
    const headers={'X-WhatsApp-Phone-Import':'1','Content-Type':'application/json'};
    let upload=await call('begin',{method:'POST',headers,body:JSON.stringify({size:file.size,fingerprint})});
    while(upload.received<file.size){
      status.textContent='Uploading encrypted backup: '+Math.floor(100*upload.received/file.size)+'%. Reselect the same file to resume if interrupted.';
      upload=await call('chunk',{method:'POST',headers:{'X-WhatsApp-Phone-Import':'1','Content-Type':'application/octet-stream','X-WhatsApp-Upload-Offset':String(upload.received),'X-WhatsApp-Upload-Fingerprint':fingerprint},body:file.slice(upload.received,upload.received+CHUNK)});
    }
    el('key').value='';
    await call('analyze',{method:'POST',headers:{...headers,'X-WhatsApp-Include-New-Chats':el('new-chats').checked?'1':'0','X-WhatsApp-Include-Gaps':el('gaps').checked?'1':'0'},body:JSON.stringify({key})});
    await refresh();
  }));
  el('prepare').addEventListener('click',()=>{if(window.confirm('Approve importing eligible messages at the next app restart?'))action(()=>post('prepare','IMPORT PHONE HISTORY'));});
  el('cancel').addEventListener('click',()=>action(()=>post('cancel')));
  el('finalise').addEventListener('click',()=>{if(window.confirm('Have you verified the imported archive? Finalising removes temporary plaintext files and the local rollback copy.'))action(()=>post('finalise','FINALISE VERIFIED IMPORT'));});
  refresh().catch(()=>{status.textContent='Could not read phone import status.';});
})();
