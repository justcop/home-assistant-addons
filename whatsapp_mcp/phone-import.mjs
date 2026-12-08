// Native Android msgstore -> content-only archive exchange. Never writes to live SQLite.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { mergeStatus, scheduleMerge, runScheduledArchiveMerge, finaliseMerge } from './archive-merge.mjs';

const GiB=1024**3;
export const LIMIT=16*GiB;
export const CHUNK=4*1024*1024;
const MAX_RUNTIME=30*60*1000;
const externalStorage=storage=>storage.startsWith('/media/storage/');
const validJid=s=>typeof s==='string' && /^\d+(?:-\d+)?@(?:s\.whatsapp\.net|g\.us|lid)$/.test(s) && s!=='13135550002@s.whatsapp.net';
const hash=(chat,id)=>createHash('sha256').update(chat).update('\0').update(id).digest('hex');
const check=db=>Object.values(db.prepare('PRAGMA quick_check').get())[0]==='ok';
const count=(db,t)=>db.prepare('SELECT COUNT(*) AS n FROM '+t).get().n;
const media={1:'image',2:'audio',3:'video',9:'document',20:'sticker'};
const paths=storage=>({dir:path.join(storage,'.phone-import'),transferFile:path.join(storage,'.phone-import','exchange.sqlite'),requestFile:path.join(storage,'.phone-import','request.json'),reportFile:path.join(storage,'.phone-import','merge-report.json'),preview:path.join(storage,'.phone-import','preview.json')});
function privateDir(p){fs.mkdirSync(p.dir,{mode:0o700,recursive:true});if(fs.lstatSync(p.dir).isSymbolicLink())throw Error('Unsafe import directory');fs.chmodSync(p.dir,0o700);}
function jsonRead(p){try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch{return null;}}
function writeJson(p,v){fs.writeFileSync(p+'.tmp',JSON.stringify(v),{mode:0o600});fs.renameSync(p+'.tmp',p);}
// New exchanges carry their preview: one atomic rename publishes both.
function readPreview(p){
  if(!fs.existsSync(p.transferFile))return null;
  const db=new DatabaseSync(p.transferFile,{readOnly:true});
  try{
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='phone_import_preview'").get()){
      const row=db.prepare('SELECT report FROM phone_import_preview').get();
      if(!row)throw Error('Missing embedded import preview');
      return JSON.parse(row.report);
    }
    return jsonRead(p.preview);
  }finally{db.close();}
}
export function publishPhonePreview(storage,candidate){
  const p=paths(storage);
  const preview=readPreview({...p,transferFile:candidate,preview:candidate+'.no-legacy'});
  if(!preview||!Number.isSafeInteger(preview.additional)||preview.additional<0)throw Error('Candidate preview invalid');
  const status=mergeStatus(storage,candidate,p.reportFile,p.requestFile);
  if(!status.ready||status.trial!==preview.overlap+preview.additional)throw Error('Candidate exchange does not match preview');
  fs.renameSync(candidate,p.transferFile);
  fs.rmSync(p.preview,{force:true});
  return preview;
}
function clean(p){for(const f of [p.transferFile,p.preview])fs.rmSync(f,{force:true});}
function columns(db,t){return new Set(db.prepare('PRAGMA table_info('+t+')').all().map(r=>r.name));}
function need(db,t,cols){const c=columns(db,t);if(cols.some(x=>!c.has(x)))throw Error('Unsupported Android database schema: '+t);}
function phoneJid(v){const s=String(v||'').replace(/^\+/,'');return /^\d{6,20}$/.test(s)?s+'@s.whatsapp.net':null;}
function createExchange(db){
  db.exec("PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON;"+
    "CREATE TABLE export_info(schema_version INTEGER,created_at TEXT);"+
    "CREATE TABLE chats(id TEXT PRIMARY KEY,name TEXT,is_group INTEGER,last_message_ts INTEGER,unread_count INTEGER,archived INTEGER,muted_until INTEGER,participant_count INTEGER,raw TEXT);"+
    "CREATE TABLE contacts(id TEXT PRIMARY KEY,phone_number TEXT,lid TEXT,name TEXT,notify TEXT,raw TEXT);"+
    "CREATE TABLE messages(chat_id TEXT,id TEXT,sender_id TEXT,ts INTEGER,from_me INTEGER,kind TEXT,text TEXT,transcript TEXT,quoted_id TEXT,status TEXT,edited_ts INTEGER,deleted_ts INTEGER,media_type TEXT,media_sha TEXT,raw BLOB,ptt INTEGER,duration_s INTEGER,transcript_model TEXT,transcript_language TEXT,PRIMARY KEY(chat_id,id));"+
    "CREATE TABLE reactions(chat_id TEXT,message_id TEXT,sender_id TEXT,emoji TEXT,ts INTEGER);"+
    "CREATE TABLE import_chat_aliases(chat_id TEXT,alias TEXT,PRIMARY KEY(chat_id,alias));"+
    "CREATE TABLE privacy_suppressed_messages(message_digest TEXT PRIMARY KEY,reason TEXT,observed_ts INTEGER);");
  db.prepare('INSERT INTO export_info VALUES(1,?)').run(new Date().toISOString());
}
export function convertPhoneHistory(nativeFile,liveFile,outFile,{ownPhone='',minimumOverlap=500,includeNewChats=false,includeGaps=false}={}){
  if(fs.existsSync(outFile))throw Error('Exchange already exists');
  const src=new DatabaseSync(nativeFile,{readOnly:true});
  const live=new DatabaseSync(liveFile,{readOnly:true});
  let out;
  try{
    src.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
    live.exec('PRAGMA query_only=ON; BEGIN;');
    if(!check(src)||!check(live))throw Error('SQLite integrity check failed');
    need(src,'message',['chat_row_id','from_me','key_id','sender_jid_row_id','timestamp','message_type','text_data']);
    need(src,'chat',['_id','jid_row_id']);need(src,'jid',['_id','raw_string']);
    const subject=columns(src,'chat').has('subject')?'c.subject':'NULL';
    const rows=src.prepare('SELECT m.key_id AS id,m.from_me AS mine,m.timestamp AS ms,m.message_type AS type,m.text_data AS body,j.raw_string AS chat,s.raw_string AS sender,'+subject+' AS subject FROM message m JOIN chat c ON c._id=m.chat_row_id JOIN jid j ON j._id=c.jid_row_id LEFT JOIN jid s ON s._id=m.sender_jid_row_id');
    const existing=new Map(live.prepare('SELECT id,MIN(ts) AS oldest FROM chats LEFT JOIN messages ON messages.chat_id=chats.id GROUP BY chats.id'.replace('SELECT id,','SELECT chats.id AS id,')).all().map(r=>[r.id,r.oldest]));
    const aliases=new Map(), conflicts=new Set();
    const link=(a,b)=>{if(!validJid(a)||!validJid(b)||a===b)return;
      if((existing.has(a)&&a!==b)||(aliases.has(a)&&aliases.get(a)!==b)){conflicts.add(a);return;}aliases.set(a,b);};
    for(const c of live.prepare('SELECT id,phone_number,lid FROM contacts').iterate()){
      if(!validJid(c.id))continue;
      const p=phoneJid(c.phone_number);const l=c.lid?String(c.lid).replace(/@lid$/,'')+'@lid':null;
      if(existing.has(c.id)){if(p)link(p,c.id);if(l)link(l,c.id);}
    }
    if(columns(src,'jid_map').has('lid_row_id')&&columns(src,'jid_map').has('jid_row_id')){
      for(const r of src.prepare('SELECT l.raw_string AS lid,p.raw_string AS phone FROM jid_map m JOIN jid l ON l._id=m.lid_row_id JOIN jid p ON p._id=m.jid_row_id').iterate()){
        if(existing.has(r.phone))link(r.lid,r.phone);
        if(existing.has(r.lid))link(r.phone,r.lid);
        if(!existing.has(r.lid)&&!existing.has(r.phone)&&includeNewChats&&validJid(r.phone)&&r.phone.endsWith('@s.whatsapp.net'))link(r.lid,r.phone);
      }
    }
    const idIndex=new Map();
    for(const m of live.prepare('SELECT id,chat_id,ts,from_me,sender_id FROM messages').iterate()){
      const matches=idIndex.get(m.id)||[];matches.push(m);idIndex.set(m.id,matches);
    }
    const byId={all:id=>idIndex.get(id)||[]};
    const suppressed=live.prepare('SELECT 1 FROM privacy_suppressed_messages WHERE message_digest=?');
    const self=phoneJid(ownPhone)||live.prepare("SELECT sender_id FROM messages WHERE from_me=1 AND sender_id LIKE '%@s.whatsapp.net' GROUP BY sender_id ORDER BY COUNT(*) DESC LIMIT 1").get()?.sender_id;
    // Corroborate identity by exact message IDs, direction and timestamp; conflicting
    // aliases cannot be guessed. First pass contains no message content in state.
    for(const r of rows.iterate()){
      if(!validJid(r.chat)||typeof r.id!=='string'||!Number.isSafeInteger(r.ms))continue;
      const matches=byId.all(r.id).filter(m=>m.from_me===r.mine&&Math.abs(m.ts-Math.floor(r.ms/1000))<=2);
      if(matches.length===1&&validJid(matches[0].chat_id)&&r.chat!==matches[0].chat_id)link(r.chat,matches[0].chat_id);
      if(matches.length>1)conflicts.add(r.chat);
    }
    const resolved=j=>conflicts.has(j)?null:existing.has(j)?j:aliases.get(j)||(includeNewChats&&validJid(j)&&!j.endsWith('@lid')?j:null);
    const reverse=new Map();
    for(const [alias,chat] of aliases){if(conflicts.has(alias))continue;const values=reverse.get(chat)||[];values.push(alias);reverse.set(chat,values);}
    out=new DatabaseSync(outFile);fs.chmodSync(outFile,0o600);createExchange(out);
    const chatInsert=out.prepare('INSERT INTO chats VALUES(?,?,?,?,0,0,NULL,NULL,NULL) ON CONFLICT(id) DO UPDATE SET last_message_ts=MAX(last_message_ts,excluded.last_message_ts)');
    const contactInsert=out.prepare('INSERT OR IGNORE INTO contacts VALUES(?,?,NULL,NULL,NULL,NULL)');
    const msgInsert=out.prepare('INSERT OR IGNORE INTO messages(chat_id,id,sender_id,ts,from_me,kind,text,media_type) VALUES(?,?,?,?,?,?,?,?)');
    const report={sourceRows:0,overlap:0,additional:0,skippedSuppressed:0,skippedUnsupported:0,skippedIdentity:0,skippedInRange:0,recoveredInRange:0,unsupportedTypes:{},unsupportedReasons:{},includeGaps,skippedDuplicate:0,newChatMessages:0,newChats:0,oldest:null,newest:null};
    const newChats=new Set();
    const unsupported=(r,reason)=>{report.skippedUnsupported++;const type=Number.isSafeInteger(r.type)?String(r.type):'unknown';const counts=report.unsupportedTypes;counts[type]=(counts[type]||0)+1;report.unsupportedReasons[reason]=(report.unsupportedReasons[reason]||0)+1;};
    out.exec('BEGIN');
    const aliasInsert=out.prepare('INSERT OR IGNORE INTO import_chat_aliases VALUES(?,?)');
    for(const [chat,values] of reverse)for(const alias of values)aliasInsert.run(chat,alias);
    for(const r of rows.iterate()){
      report.sourceRows++;
      if(!validJid(r.chat)||typeof r.id!=='string'||!r.id||r.id.length>200||![0,1].includes(r.mine)||!Number.isSafeInteger(r.ms)||r.ms<1000000000000||r.ms>Date.now()+86400000){unsupported(r,'invalid-row');continue;}
      const ts=Math.floor(r.ms/1000);
      const kind=r.type===0?'text':media[r.type];
      if(!kind||(kind==='text'&&(typeof r.body!=='string'||!r.body.trim()))){unsupported(r,kind?'empty-text':'unmapped-type');continue;}
      const chat=resolved(r.chat);
      // Existing chats use confirmed identities and their oldest message boundary.
      // New stable phone/group IDs are separately opt-in; unresolved LIDs are excluded.
      if(!chat||!validJid(chat)){report.skippedIdentity++;continue;}
      const matches=byId.all(r.id);
      const same=matches.find(m=>m.chat_id===chat&&m.from_me===r.mine&&Math.abs(m.ts-ts)<=2);
      if(matches.length&&!same){report.skippedDuplicate++;continue;}
      const candidates=new Set([r.chat,chat,...(reverse.get(chat)||[])]);
      if([...candidates].some(j=>suppressed.get(hash(j,r.id)))){report.skippedSuppressed++;continue;}
      const inRange=!same && existing.has(chat) && (existing.get(chat)==null||ts>=existing.get(chat));
      if(inRange&&!includeGaps){report.skippedInRange++;continue;}
      const sender=same?.sender_id||(r.mine?self:chat.endsWith('@g.us')?(resolved(r.sender)||r.sender):chat);
      if(!validJid(sender)){report.skippedIdentity++;continue;}
      chatInsert.run(chat,typeof r.subject==='string'?r.subject:null,Number(chat.endsWith('@g.us')),ts);
      if(!sender.endsWith('@g.us'))contactInsert.run(sender,sender.endsWith('@s.whatsapp.net')?sender.split('@')[0]:null);
      if(!chat.endsWith('@g.us'))contactInsert.run(chat,chat.endsWith('@s.whatsapp.net')?chat.split('@')[0]:null);
      const changed=msgInsert.run(chat,r.id,sender,ts,r.mine,kind,typeof r.body==='string'?r.body:null,kind==='text'?null:kind).changes;
      if(!changed){report.skippedDuplicate++;continue;}
      if(same)report.overlap++;else{report.additional++;if(inRange)report.recoveredInRange++;if(!existing.has(chat)){newChats.add(chat);report.newChatMessages++;}report.oldest=report.oldest===null?ts:Math.min(report.oldest,ts);report.newest=report.newest===null?ts:Math.max(report.newest,ts);}
    }
    report.newChats=newChats.size;
    const required=Math.min(minimumOverlap,Math.max(1,Math.floor(count(live,'messages')/2)));
    if(report.overlap<required)throw Error('Insufficient matching messages to verify this is the same account');
    out.exec('CREATE TABLE phone_import_preview(report TEXT NOT NULL)');
    out.prepare('INSERT INTO phone_import_preview VALUES(?)').run(JSON.stringify(report));
    out.exec('COMMIT');
    if(!check(out))throw Error('Exchange integrity check failed');
    return report;
  }catch(e){try{out?.exec('ROLLBACK');}catch{}out?.close();out=null;fs.rmSync(outFile,{force:true});throw e;}
  finally{out?.close();src.close();live.close();}
}
// CPU-intensive SQLite conversion runs outside the HTTP server event loop.
function convertInWorker(native,live,candidate,ownPhone,includeNewChats,includeGaps){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{workerData:{native,live,candidate,ownPhone,includeNewChats,includeGaps}});
    const timer=setTimeout(async()=>{await worker.terminate();reject(Error('Phone history analysis timed out'));},MAX_RUNTIME);
    worker.once('message',v=>{clearTimeout(timer);v.error?reject(Error(v.error)):resolve(v.report);});
    worker.once('error',()=>{clearTimeout(timer);reject(Error('Phone history analysis failed'));});
    worker.once('exit',code=>{clearTimeout(timer);if(code!==0)reject(Error('Phone history analysis failed'));});
  });
}
if(!isMainThread&&workerData){
  try{parentPort.postMessage({report:convertPhoneHistory(workerData.native,workerData.live,workerData.candidate,{ownPhone:workerData.ownPhone,includeNewChats:workerData.includeNewChats,includeGaps:workerData.includeGaps})});}
  catch{parentPort.postMessage({error:'Phone database schema, integrity or account overlap validation failed'});}
}
const busy=new Set();
const jobs=new Map();
const localObservations=new Map();
const LOCAL_FILENAME='msgstore.db.crypt15';
const LOCAL_SETTLE_MS=90_000; // Never interpret a newly appearing file as complete.

export function phoneImportPending(storage){return fs.existsSync(paths(storage).requestFile);}
export function phoneImportOwnsRollback(storage){
  const p=paths(storage),report=jsonRead(p.reportFile);
  return !!(readPreview(p)&&report?.success&&report.rollbackPresent&&fs.existsSync(path.join(storage,'.whatsapp-before-trial-merge.sqlite')));
}
function uploadPaths(p){return {meta:path.join(p.dir,'upload.json'),file:path.join(p.dir,'upload.crypt15')};}
function getUpload(p){
  const u=uploadPaths(p),m=jsonRead(u.meta);
  if(!m||!fs.existsSync(u.file))return null;
  const stat=fs.lstatSync(u.file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>m.size)throw Error('Invalid upload state');
  return {...m,received:stat.size};
}
function removeUpload(p){const u=uploadPaths(p);fs.rmSync(u.meta,{force:true});fs.rmSync(u.file,{force:true});}
// Recognise a single, exact encrypted filename on /media/storage itself or
// in the dedicated import inbox. Never enumerate private files or accept a path
// from HTTP. A root-level copy (the common Samba workflow) takes precedence.
function localInbox(storage){
  if(!externalStorage(storage))throw Error('Local import requires external Media storage');
  return path.join(path.dirname(storage),'whatsapp-phone-import-inbox');
}
function localLocations(storage){
  const root=path.dirname(storage);
  // The configured storage directory lives directly under this media volume.
  if(root!=='/media/storage')throw Error('Unexpected storage layout for local import');
  return [root,localInbox(storage)];
}
function regularFile(file){
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return null;
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)
    throw Error('Unsafe local import file');
  if(stat.size>LIMIT)throw Error('Encrypted database exceeds 16 GiB');
  return stat;
}
export function localPhoneImportStatus(storage,now=Date.now()){
  let dir;
  try{
    const locations=localLocations(storage);
    const dedicated=locations[1];
    // Only the dedicated inbox can be created by the add-on, never the
    // shared media root. Do not change ownership of user-supplied files.
    fs.mkdirSync(dedicated,{recursive:true,mode:0o770});
    for(const candidate of locations){
      const directory=fs.lstatSync(candidate);
      if(!directory.isDirectory()||directory.isSymbolicLink())throw Error('Unsafe inbox directory');
    }
    // A copy in the root is recognised without requiring the user to move it.
    // Neither location may contain an unexpected file name as an implicit source.
    dir=locations.find(folder=>fs.lstatSync(path.join(folder,LOCAL_FILENAME),{throwIfNoEntry:false})||
      fs.lstatSync(path.join(folder,LOCAL_FILENAME+'.part'),{throwIfNoEntry:false}))||dedicated;
    const base={folder:dir,filename:LOCAL_FILENAME,settleSeconds:Math.ceil(LOCAL_SETTLE_MS/1000)};
    const partial=path.join(dir,LOCAL_FILENAME+'.part');
    const partialStat=regularFile(partial);
    if(partialStat){
      localObservations.delete(storage);
      return {...base,state:'copying',size:partialStat.size};
    }
    const file=path.join(dir,LOCAL_FILENAME);
    const stat=regularFile(file);
    if(!stat){
      localObservations.delete(storage);
      return {...base,state:'missing',size:0};
    }
    if(stat.size===0){
      localObservations.delete(storage);
      return {...base,state:'copying',size:0};
    }
    // Do not trust preserved source timestamps: the file must remain unchanged
    // across actual observations. This still requires explicit key submission;
    // a long pause during copying never triggers automatic decryption.
    const signature=[dir,stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
    let seen=localObservations.get(storage);
    if(!seen||seen.signature!==signature||now<seen.firstSeen){
      seen={signature,firstSeen:now};
      localObservations.set(storage,seen);
    }
    const stableFor=Math.max(0,now-seen.firstSeen);
    return {...base,state:stableFor>=LOCAL_SETTLE_MS?'ready':'settling',
      size:stat.size,stableSeconds:Math.floor(stableFor/1000),
      remainingSeconds:Math.max(0,Math.ceil((LOCAL_SETTLE_MS-stableFor)/1000))};
  }catch{
    localObservations.delete(storage);
    return {folder:dir||null,filename:LOCAL_FILENAME,state:'unavailable',
      error:'The external import location is unavailable or the file is invalid'};
  }
}
function freeBytes(storage){const f=fs.statfsSync(storage);return f.bavail*f.bsize;}
function diskBudget(storage,size,received=0){
  const live=fs.statSync(path.join(storage,'whatsapp.db')).size;
  // Budget encrypted input, decompressed SQLite (up to 8x), exchange,
  // production staging/rollback, and leave a 1 GiB free-space reserve.
  const maxPlain=Math.min(8*size,64*GiB);
  const required=size-received+2*maxPlain+3*live+GiB;
  if(freeBytes(storage)<required)throw Error('Insufficient external disk space for safe import staging');
  return maxPlain;
}
function assertIdle(storage,p){
  if(!externalStorage(storage))throw Error('Phone import requires private external Media storage');
  privateDir(p);
  if(busy.has(storage)||fs.existsSync(p.requestFile)||fs.existsSync(path.join(storage,'.whatsapp-before-trial-merge.sqlite'))||mergeStatus(storage).requested)throw Error('An import or trial merge is already active');
}
export async function readImportBody(req,limit){
  const chunks=[];let length=0;
  for await(const chunk of req){length+=chunk.length;if(length>limit)throw Error('Request too large');chunks.push(chunk);}
  return Buffer.concat(chunks,length);
}
export function beginPhoneUpload(storage,{size,fingerprint}={}){
  const p=paths(storage);assertIdle(storage,p);
  if(!Number.isSafeInteger(size)||size<=0||size>LIMIT||typeof fingerprint!=='string'||!(/^[a-f0-9]{64}$/.test(fingerprint)))throw Error('Invalid file size or fingerprint');
  const current=getUpload(p);
  if(current){
    if(current.size!==size||current.fingerprint!==fingerprint)throw Error('A different encrypted upload is pending; discard it first');
    diskBudget(storage,size,current.received);return current;
  }
  diskBudget(storage,size);
  const u=uploadPaths(p);removeUpload(p);
  fs.writeFileSync(u.file,Buffer.alloc(0),{flag:'wx',mode:0o600});
  writeJson(u.meta,{size,fingerprint});
  jobs.delete(storage);fs.rmSync(p.reportFile,{force:true});
  return getUpload(p);
}
export async function appendPhoneChunk(storage,req,offset,fingerprint){
  const p=paths(storage);assertIdle(storage,p);
  const u=getUpload(p);
  if(!u||u.fingerprint!==fingerprint||offset!==u.received||offset>=u.size)throw Error('Upload offset does not match; refresh and resume');
  busy.add(storage);
  try{
    // New clients may send smaller chunks to stay below ingress/proxy limits.
    // Old clients omit this header and retain the original 4 MiB protocol.
    const declared=req.headers?.['x-whatsapp-upload-length'];
    const expected=declared===undefined?Math.min(CHUNK,u.size-offset):Number(declared);
    if(!Number.isSafeInteger(expected)||expected<1||expected>CHUNK||expected>u.size-offset)
      throw Error('Invalid upload chunk length');
    const data=await readImportBody(req,expected);
    if(data.length!==expected)throw Error('Incomplete upload chunk; retry');
    if(freeBytes(storage)<GiB+data.length)throw Error('External disk reserve reached');
    const fd=fs.openSync(uploadPaths(p).file,'a');
    try{let written=0;while(written<data.length)written+=fs.writeSync(fd,data,written,data.length-written);fs.fsyncSync(fd);}
    catch(e){fs.ftruncateSync(fd,offset);throw e;}
    finally{fs.closeSync(fd);}
    return getUpload(p);
  }finally{busy.delete(storage);}
}
function queueAnalysis(storage,key,ownPhone,includeNewChats,includeGaps,input,{local=false,maxPlain,expectedStat=null}){
  const p=paths(storage);
  busy.add(storage);jobs.set(storage,{state:local?'copying-local':'decrypting'});
  // The key is used only for this explicit request and never written to disk.
  // A local source is copied to a private scratch snapshot so a Samba writer
  // cannot alter what the decryptor reads during the import.
  void (async()=>{
    let scratch;
    try{
      scratch=fs.mkdtempSync(path.join(p.dir,'scratch-'));fs.chmodSync(scratch,0o700);
      let source=input;
      if(local){
        source=path.join(scratch,'encrypted-source.crypt15');
        await fs.promises.copyFile(input,source,fs.constants.COPYFILE_EXCL);
        const after=fs.lstatSync(input);
        if(!after.isFile()||after.isSymbolicLink()||after.nlink!==1||
           !sameLocalStat(expectedStat,after))
          throw Error('Local encrypted file changed during snapshot');
      }
      jobs.set(storage,{state:'decrypting'});
      const native=path.join(scratch,'msgstore.db');
      await new Promise((resolve,reject)=>{
        const child=spawn('/opt/wa-phone-import/bin/python',['/opt/whatsapp-addon/phone-decrypt.py',source,native,String(maxPlain)],{stdio:['pipe','ignore','ignore'],timeout:MAX_RUNTIME,killSignal:'SIGKILL'});
        child.once('error',()=>reject(Error('Local decryption could not start')));
        child.once('exit',code=>code===0?resolve():reject(Error('Could not authenticate/decrypt backup; check key, format or disk limit')));
        child.stdin.on('error',()=>{});child.stdin.end(key+'\n');key=null;
      });
      if(fs.statSync(native).size>maxPlain)throw Error('Decrypted database exceeds safe staging limit');
      jobs.set(storage,{state:'analysing'});
      const candidate=path.join(scratch,'exchange.sqlite');
      await convertInWorker(native,path.join(storage,'whatsapp.db'),candidate,ownPhone,includeNewChats,includeGaps);
      publishPhonePreview(storage,candidate);
      // Also discard an obsolete incomplete browser upload after successful
      // local replacement so it does not block the explicit merge approval.
      removeUpload(p);
      jobs.set(storage,{state:'ready'});
    }catch(e){
      jobs.set(storage,{state:'failed',error:local
        ?'Local analysis failed: check the key, supported backup format, identity overlap and available disk space. The local encrypted file and previous preview are retained.'
        :'Analysis failed: check the key, supported format, account overlap and external disk space. The encrypted upload is retained for retry.'});
    }finally{
      key=null;
      if(scratch)fs.rmSync(scratch,{recursive:true,force:true});
      busy.delete(storage);
    }
  })();
  return {accepted:true};
}
function sameLocalStat(a,b){
  return a&&b&&a.dev===b.dev&&a.ino===b.ino&&a.size===b.size
    &&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
}
export function startPhoneAnalysis(storage,key,ownPhone,includeNewChats=false,includeGaps=false){
  const p=paths(storage);assertIdle(storage,p);
  const u=getUpload(p);
  if(!u||u.received!==u.size||typeof key!=='string'||!(/^[0-9a-fA-F]{64}$/.test(key)))
    throw Error('Upload is incomplete or key is invalid');
  const maxPlain=diskBudget(storage,u.size,u.received);
  return queueAnalysis(storage,key,ownPhone,includeNewChats,includeGaps,
    uploadPaths(p).file,{maxPlain});
}
export function startLocalPhoneAnalysis(storage,key,ownPhone,includeNewChats=false,includeGaps=false){
  const p=paths(storage);assertIdle(storage,p);
  const local=localPhoneImportStatus(storage);
  if(local.state!=='ready')throw Error('Local encrypted backup is still copying or settling');
  if(typeof key!=='string'||!(/^[0-9a-fA-F]{64}$/.test(key)))throw Error('Invalid encryption key');
  const source=path.join(local.folder,LOCAL_FILENAME);
  const st=fs.lstatSync(source);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size!==local.size)
    throw Error('Local file changed while preparing');
  const maxPlain=diskBudget(storage,st.size,0); // Includes a private encrypted snapshot.
  return queueAnalysis(storage,key,ownPhone,includeNewChats,includeGaps,source,
    {local:true,maxPlain,expectedStat:st});
}
export function phoneImportStatus(storage){
  const p=paths(storage);const preview=readPreview(p);const upload=getUpload(p);const job=jobs.get(storage)||null;
  const local=localPhoneImportStatus(storage);
  if(!preview)return {busy:busy.has(storage),preview:null,upload,local,job,requested:phoneImportPending(storage),rollbackPresent:phoneImportOwnsRollback(storage),report:jsonRead(p.reportFile)};
  return {busy:busy.has(storage),preview,upload,local,job,...mergeStatus(storage,p.transferFile,p.reportFile,p.requestFile)};
}
export function preparePhoneImport(storage){
  const p=paths(storage);if(busy.has(storage)||mergeStatus(storage).requested)throw Error('Another import is pending');
  if(getUpload(p))throw Error('Replacement upload pending; finish or discard it before approving');
  if(!readPreview(p)?.additional)throw Error('No additional eligible messages');
  return scheduleMerge(storage,p.transferFile,p.requestFile);
}
export function cancelPhoneImport(storage){
  const p=paths(storage);if(busy.has(storage)||fs.existsSync(p.requestFile)||fs.existsSync(path.join(storage,'.whatsapp-before-trial-merge.sqlite')))throw Error('Cannot discard an active or merged import');
  const pending=!!getUpload(p);if(!pending)clean(p);
  removeUpload(p);jobs.delete(storage);fs.rmSync(p.reportFile,{force:true});return {discarded:true,previewRetained:pending&&!!readPreview(p)};
}
export function runScheduledPhoneImport(storage){
  const p=paths(storage);if(!fs.existsSync(p.dir))return null;
  privateDir(p);
  for(const name of fs.readdirSync(p.dir))if(name.startsWith('scratch-'))fs.rmSync(path.join(p.dir,name),{recursive:true,force:true});
  if(phoneImportPending(storage)&&mergeStatus(storage).requested)return {success:false,error:'Conflicting import requests; neither applied'};
  return runScheduledArchiveMerge(storage,p);
}
export function finalisePhoneImport(storage){
  const p=paths(storage);if(!phoneImportOwnsRollback(storage))throw Error('No verified phone rollback to finalise');const result=finaliseMerge(storage,p);fs.rmSync(p.preview,{force:true});return result;
}
