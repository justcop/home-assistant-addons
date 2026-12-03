(() => {
  const el=id=>document.getElementById('phone-import-'+id);
  if(!el('analyze'))return;
  const status=el('status');
  let active=false;
  async function call(action,options={}){
    const response=await fetch('api/phone-import/'+action,{cache:'no-store',...options});
    const data=await response.json().catch(()=>({error:'Private import request failed'}));
    if(!response.ok)throw Error(data.error||'Import request failed');
    return data;
  }
  async function refresh(){
    const s=await call('status');const p=s.preview;
    el('prepare').disabled=active||s.busy||s.requested||s.rollbackPresent||!s.ready||!p?.additional;
    el('cancel').disabled=active||s.busy||s.requested||s.rollbackPresent||!p;
    el('finalise').disabled=active||!s.rollbackPresent||!s.report?.success;
    if(s.report?.success&&s.rollbackPresent)status.textContent='Imported '+s.report.added+' messages. Verify search and history before finalising, then run a fresh encrypted backup.';
    else if(s.report?.success===false)status.textContent='Import failed at restart; contact the administrator. Existing archive should be retained.';
    else if(s.requested)status.textContent='Import approved. Restart the WhatsApp app in Home Assistant to apply it offline.';
    else if(p)status.textContent='Matched '+p.overlap+' existing messages; '+p.additional+' eligible messages (including '+p.newChatMessages+' in '+p.newChats+' phone-only conversations); '+p.skippedIdentity+' unresolved identities, '+p.skippedInRange+' in-range gaps, '+p.skippedSuppressed+' suppressed, '+p.skippedUnsupported+' unsupported and '+p.skippedDuplicate+' duplicate/ambiguous rows skipped.';
    else status.textContent='No staged phone import.';
  }
  async function post(action,confirmText){
    const headers={'X-WhatsApp-Phone-Import':'1'};
    if(confirmText)headers['X-WhatsApp-Import-Confirm']=confirmText;
    await call(action,{method:'POST',headers});await refresh();
  }
  async function action(fn){if(active)return;active=true;el('analyze').disabled=true;try{await fn();}catch(e){status.textContent=e.message;}finally{active=false;el('analyze').disabled=false;try{const s=await call('status');el('prepare').disabled=s.busy||s.requested||s.rollbackPresent||!s.ready||!s.preview?.additional;el('cancel').disabled=s.busy||s.requested||s.rollbackPresent||!s.preview;el('finalise').disabled=!s.rollbackPresent||!s.report?.success;}catch{}}}
  el('analyze').addEventListener('click',()=>action(async()=>{
    const file=el('file').files[0],key=el('key').value.replace(/\s/g,'');
    if(!file||!file.name.endsWith('.crypt15')||!(/^[0-9a-fA-F]{64}$/.test(key)))throw Error('Select a full .crypt15 database and enter its 64-character hex key.');
    if(file.size>512*1024*1024)throw Error('File exceeds the 512 MiB upload limit.');
    el('key').value='';status.textContent='Uploading and analysing privately. Do not close this page.';
    await call('analyze',{method:'POST',headers:{'X-WhatsApp-Phone-Import':'1','Content-Type':'application/octet-stream','X-WhatsApp-Include-New-Chats':el('new-chats').checked?'1':'0'},body:new Blob([key+'\n',file],{type:'application/octet-stream'})});await refresh();
  }));
  el('prepare').addEventListener('click',()=>{if(window.confirm('Approve importing eligible older messages at the next app restart?'))action(()=>post('prepare','IMPORT PHONE HISTORY'));});
  el('cancel').addEventListener('click',()=>action(()=>post('cancel')));
  el('finalise').addEventListener('click',()=>{if(window.confirm('Have you verified the imported archive? Finalising removes temporary plaintext files and the local rollback copy.'))action(()=>post('finalise','FINALISE VERIFIED IMPORT'));});
  refresh().catch(()=>{status.textContent='Could not read phone import status.';});
})();
