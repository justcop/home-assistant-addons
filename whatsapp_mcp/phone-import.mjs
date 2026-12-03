// Native Android msgstore -> content-only archive exchange. Never writes to live SQLite.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { mergeStatus, scheduleMerge, runScheduledArchiveMerge, finaliseMerge } from './archive-merge.mjs';

const LIMIT=512*1024*1024;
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
export function convertPhoneHistory(nativeFile,liveFile,outFile,{ownPhone='',minimumOverlap=500,includeNewChats=false}={}){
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
    const report={sourceRows:0,overlap:0,additional:0,skippedSuppressed:0,skippedUnsupported:0,skippedIdentity:0,skippedInRange:0,skippedDuplicate:0,newChatMessages:0,newChats:0,oldest:null,newest:null};
    const newChats=new Set();
    out.exec('BEGIN');
    const aliasInsert=out.prepare('INSERT OR IGNORE INTO import_chat_aliases VALUES(?,?)');
    for(const [chat,values] of reverse)for(const alias of values)aliasInsert.run(chat,alias);
    for(const r of rows.iterate()){
      report.sourceRows++;
      if(!validJid(r.chat)||typeof r.id!=='string'||!r.id||r.id.length>200||![0,1].includes(r.mine)||!Number.isSafeInteger(r.ms)||r.ms<1000000000000||r.ms>Date.now()+86400000){report.skippedUnsupported++;continue;}
      const ts=Math.floor(r.ms/1000);
      const kind=r.type===0?'text':media[r.type];
      if(!kind||(kind==='text'&&(typeof r.body!=='string'||!r.body.trim()))){report.skippedUnsupported++;continue;}
      const chat=resolved(r.chat);
      // Existing chats use confirmed identities and their oldest message boundary.
      // New stable phone/group IDs are separately opt-in; unresolved LIDs are excluded.
      if(!chat||!validJid(chat)){report.skippedIdentity++;continue;}
      const matches=byId.all(r.id);
      const same=matches.find(m=>m.chat_id===chat&&m.from_me===r.mine&&Math.abs(m.ts-ts)<=2);
      if(matches.length&&!same){report.skippedDuplicate++;continue;}
      const candidates=new Set([r.chat,chat,...(reverse.get(chat)||[])]);
      if([...candidates].some(j=>suppressed.get(hash(j,r.id)))){report.skippedSuppressed++;continue;}
      if(!same && existing.has(chat) && (existing.get(chat)==null||ts>=existing.get(chat))){report.skippedInRange++;continue;}
      const sender=same?.sender_id||(r.mine?self:chat.endsWith('@g.us')?(resolved(r.sender)||r.sender):chat);
      if(!validJid(sender)){report.skippedIdentity++;continue;}
      chatInsert.run(chat,typeof r.subject==='string'?r.subject:null,Number(chat.endsWith('@g.us')),ts);
      if(!sender.endsWith('@g.us'))contactInsert.run(sender,sender.endsWith('@s.whatsapp.net')?sender.split('@')[0]:null);
      if(!chat.endsWith('@g.us'))contactInsert.run(chat,chat.endsWith('@s.whatsapp.net')?chat.split('@')[0]:null);
      const changed=msgInsert.run(chat,r.id,sender,ts,r.mine,kind,typeof r.body==='string'?r.body:null,kind==='text'?null:kind).changes;
      if(!changed){report.skippedDuplicate++;continue;}
      if(same)report.overlap++;else{report.additional++;if(!existing.has(chat)){newChats.add(chat);report.newChatMessages++;}report.oldest=report.oldest===null?ts:Math.min(report.oldest,ts);report.newest=report.newest===null?ts:Math.max(report.newest,ts);}
    }
    report.newChats=newChats.size;
    const required=Math.min(minimumOverlap,Math.max(1,Math.floor(count(live,'messages')/2)));
    if(report.overlap<required)throw Error('Insufficient matching messages to verify this is the same account');
    out.exec('COMMIT');
    if(!check(out))throw Error('Exchange integrity check failed');
    return report;
  }catch(e){try{out?.exec('ROLLBACK');}catch{}out?.close();out=null;fs.rmSync(outFile,{force:true});throw e;}
  finally{out?.close();src.close();live.close();}
}
// CPU-intensive SQLite conversion runs outside the HTTP server event loop.
function convertInWorker(native,live,candidate,ownPhone,includeNewChats){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{workerData:{native,live,candidate,ownPhone,includeNewChats}});
    const timer=setTimeout(()=>{worker.terminate();reject(Error('Phone history analysis timed out'));},300000);
    worker.once('message',v=>{clearTimeout(timer);v.error?reject(Error(v.error)):resolve(v.report);});
    worker.once('error',()=>{clearTimeout(timer);reject(Error('Phone history analysis failed'));});
    worker.once('exit',code=>{clearTimeout(timer);if(code!==0)reject(Error('Phone history analysis failed'));});
  });
}
if(!isMainThread&&workerData){
  try{parentPort.postMessage({report:convertPhoneHistory(workerData.native,workerData.live,workerData.candidate,{ownPhone:workerData.ownPhone,includeNewChats:workerData.includeNewChats})});}
  catch{parentPort.postMessage({error:'Phone database schema, integrity or account overlap validation failed'});}
}
const busy=new Set();
export function phoneImportPending(storage){return fs.existsSync(paths(storage).requestFile);}
export function phoneImportOwnsRollback(storage){
  const p=paths(storage),report=jsonRead(p.reportFile);
  return !!(jsonRead(p.preview)&&report?.success&&report.rollbackPresent&&fs.existsSync(path.join(storage,'.whatsapp-before-trial-merge.sqlite')));
}
export function phoneImportStatus(storage){
  const p=paths(storage);const preview=jsonRead(p.preview);
  if(!preview)return {busy:busy.has(storage),preview:null,requested:phoneImportPending(storage),rollbackPresent:phoneImportOwnsRollback(storage),report:jsonRead(p.reportFile)};
  return {busy:busy.has(storage),preview,...mergeStatus(storage,p.transferFile,p.reportFile,p.requestFile)};
}
export async function analyzePhoneUpload(storage,req,ownPhone,includeNewChats=false){
  if(!externalStorage(storage))throw Error('Phone import requires the verified private external Media storage');
  const p=paths(storage);privateDir(p);
  if(busy.has(storage)||fs.existsSync(p.requestFile)||fs.existsSync(path.join(storage,'.whatsapp-before-trial-merge.sqlite')))throw Error('An import is already pending or awaiting verification');
  if(mergeStatus(storage).requested)throw Error('A trial merge is already pending');
  if(!fs.statfsSync)throw Error('Cannot verify free space');
  const stat=fs.statfsSync(storage);if(stat.bavail*stat.bsize<4*LIMIT)throw Error('Not enough free space for private import staging');
  busy.add(storage);let scratch;
  try{
    clean(p);fs.rmSync(p.reportFile,{force:true});
    scratch=fs.mkdtempSync(path.join(p.dir,'scratch-'));fs.chmodSync(scratch,0o700);
    const encrypted=path.join(scratch,'backup.crypt15'),native=path.join(scratch,'msgstore.db');
    let prefix=Buffer.alloc(0),key,total=0;
    const framing=new Transform({transform(chunk,enc,cb){
      total+=chunk.length;if(total>LIMIT+65)return cb(Error('Upload exceeds 512 MiB limit'));
      if(key)return cb(null,chunk);
      prefix=Buffer.concat([prefix,chunk]);if(prefix.length<65)return cb();
      key=prefix.subarray(0,64).toString('ascii');if(!/^[0-9a-fA-F]{64}$/.test(key)||prefix[64]!==10)return cb(Error('Invalid 64-character encryption key'));
      const remaining=prefix.subarray(65);prefix.fill(0,0,65);prefix=Buffer.alloc(0);cb(null,remaining);
    }});
    await pipeline(req,framing,fs.createWriteStream(encrypted,{mode:0o600,flags:'wx'}));
    if(!key||total<=65)throw Error('Missing encrypted database');
    await new Promise((resolve,reject)=>{
      const child=spawn('/opt/wa-phone-import/bin/python',['/opt/whatsapp-addon/phone-decrypt.py',encrypted,native],{stdio:['pipe','ignore','ignore'],timeout:300000});
      child.once('error',()=>reject(Error('Local decryption could not start')));
      child.once('exit',code=>code===0?resolve():reject(Error('Could not authenticate/decrypt this crypt15 backup; check the key and select a full backup')));
      child.stdin.on('error',()=>{});child.stdin.end(key+'\n');key=null;
    });
    if(fs.statSync(native).size>2*LIMIT)throw Error('Decrypted database exceeds supported limit');
    const candidate=path.join(scratch,'exchange.sqlite');
    const preview=await convertInWorker(native,path.join(storage,'whatsapp.db'),candidate,ownPhone,includeNewChats);
    clean(p);fs.renameSync(candidate,p.transferFile);writeJson(p.preview,preview);
    return phoneImportStatus(storage);
  }finally{if(scratch)fs.rmSync(scratch,{recursive:true,force:true});busy.delete(storage);}
}
export function preparePhoneImport(storage){
  const p=paths(storage);if(busy.has(storage)||mergeStatus(storage).requested)throw Error('Another import is pending');
  if(!jsonRead(p.preview)?.additional)throw Error('No additional eligible messages');
  return scheduleMerge(storage,p.transferFile,p.requestFile);
}
export function cancelPhoneImport(storage){
  const p=paths(storage);if(busy.has(storage)||fs.existsSync(p.requestFile)||fs.existsSync(path.join(storage,'.whatsapp-before-trial-merge.sqlite')))throw Error('Cannot discard an active or merged import');
  clean(p);return {discarded:true};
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
