// Runs only in the disposable CI image, never against production data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { beginPhoneUpload,appendPhoneChunk,phoneImportStatus,cancelPhoneImport,startPhoneAnalysis,startLocalPhoneAnalysis,localPhoneImportStatus,CHUNK,LIMIT } from './phone-import.mjs';

test('bounded resumable upload survives interrupted requests and rejects inconsistent offsets',async()=>{
  fs.mkdirSync('/media/storage',{recursive:true});
  const storage=fs.mkdtempSync('/media/storage/ci-phone-upload-');
  try{
    const db=new DatabaseSync(path.join(storage,'whatsapp.db'));db.exec('CREATE TABLE fixture(id INTEGER)');db.close();
    const fingerprint='a'.repeat(64),size=CHUNK+13;
    const input=(buffer)=>Readable.from([buffer]);
    assert.equal(LIMIT,16*1024**3);
    assert.throws(()=>beginPhoneUpload(storage,{size:LIMIT+1,fingerprint}),/Invalid file size/);
    assert.equal(beginPhoneUpload(storage,{size,fingerprint}).received,0);
    await assert.rejects(appendPhoneChunk(storage,input(Buffer.alloc(100)),0,fingerprint),/Incomplete upload chunk/);
    assert.equal(phoneImportStatus(storage).upload.received,0);
    await assert.rejects(appendPhoneChunk(storage,input(Buffer.alloc(CHUNK+1)),0,fingerprint),/Request too large/);
    const first=Buffer.alloc(CHUNK,0x42);
    assert.equal((await appendPhoneChunk(storage,input(first),0,fingerprint)).received,CHUNK);
    // A new request after a dropped response reads the persisted offset.
    assert.equal(beginPhoneUpload(storage,{size,fingerprint}).received,CHUNK);
    assert.throws(()=>beginPhoneUpload(storage,{size,fingerprint:'b'.repeat(64)}),/different encrypted upload/);
    await assert.rejects(appendPhoneChunk(storage,input(first),0,fingerprint),/offset does not match/);
    assert.throws(()=>startPhoneAnalysis(storage,'c'.repeat(64),'',false),/incomplete/);
    const tail=Buffer.alloc(13,0x43);
    assert.equal((await appendPhoneChunk(storage,input(tail),CHUNK,fingerprint)).received,size);
    const uploaded=path.join(storage,'.phone-import','upload.crypt15');
    assert.deepEqual(fs.readFileSync(uploaded),Buffer.concat([first,tail]));
    assert.equal(fs.statSync(uploaded).mode&0o777,0o600);
    assert.equal(cancelPhoneImport(storage).discarded,true);
    assert.equal(phoneImportStatus(storage).upload,null);
    assert.equal(fs.existsSync(uploaded),false);
  }finally{fs.rmSync(storage,{recursive:true,force:true});}
});

test('replacement upload can be discarded without deleting legacy staged exchange',async()=>{
 const storage=fs.mkdtempSync('/media/storage/ci-phone-replacement-');
 try{
  const db=new DatabaseSync(path.join(storage,'whatsapp.db'));db.exec('CREATE TABLE fixture(id INTEGER)');db.close();
  const dir=path.join(storage,'.phone-import');fs.mkdirSync(dir);
  const exchange=path.join(dir,'exchange.sqlite'),old=new DatabaseSync(exchange);old.exec('CREATE TABLE fixture(id INTEGER);INSERT INTO fixture VALUES(1)');old.close();
  const preview=path.join(dir,'preview.json');fs.writeFileSync(preview,JSON.stringify({additional:123}));
  const before=fs.readFileSync(exchange);
  const fingerprint='c'.repeat(64);
  beginPhoneUpload(storage,{size:13,fingerprint});
  await appendPhoneChunk(storage,Readable.from([Buffer.alloc(13)]),0,fingerprint);
  assert.deepEqual(fs.readFileSync(exchange),before);
  assert.equal(cancelPhoneImport(storage).previewRetained,true);
  assert.deepEqual(fs.readFileSync(exchange),before);
  assert.equal(JSON.parse(fs.readFileSync(preview,'utf8')).additional,123);
 }finally{fs.rmSync(storage,{recursive:true,force:true});}
});

test('adaptive 2 MiB chunks reject truncated or oversized bodies and resume exactly',async()=>{
  fs.mkdirSync('/media/storage',{recursive:true});
  const storage=fs.mkdtempSync('/media/storage/ci-phone-adaptive-');
  try{
    const db=new DatabaseSync(path.join(storage,'whatsapp.db'));db.exec('CREATE TABLE fixture(id INTEGER)');db.close();
    const fingerprint='d'.repeat(64),total=3*1024*1024+7;
    const chunk=(data,declared=data.length)=>{
      const request=Readable.from([data]);
      request.headers={'x-whatsapp-upload-length':String(declared)};
      return request;
    };
    beginPhoneUpload(storage,{size:total,fingerprint});
    await assert.rejects(appendPhoneChunk(storage,chunk(Buffer.alloc(10),2*1024*1024),0,fingerprint),/Incomplete upload chunk/);
    assert.equal(phoneImportStatus(storage).upload.received,0);
    await assert.rejects(appendPhoneChunk(storage,chunk(Buffer.alloc(10),CHUNK+1),0,fingerprint),/Invalid upload chunk length/);
    const first=Buffer.alloc(2*1024*1024,0x31);
    assert.equal((await appendPhoneChunk(storage,chunk(first),0,fingerprint)).received,first.length);
    // A response lost *after* fsync can be recovered from the persistent position.
    assert.equal(phoneImportStatus(storage).upload.received,first.length);
    assert.equal(beginPhoneUpload(storage,{size:total,fingerprint}).received,first.length);
    await assert.rejects(appendPhoneChunk(storage,chunk(first),0,fingerprint),/offset does not match/);
    const second=Buffer.alloc(total-first.length,0x32);
    assert.equal((await appendPhoneChunk(storage,chunk(second),first.length,fingerprint)).received,total);
    const saved=fs.readFileSync(path.join(storage,'.phone-import','upload.crypt15'));
    assert.deepEqual(saved,Buffer.concat([first,second]));
  }finally{fs.rmSync(storage,{recursive:true,force:true});}
});

test('local inbox detects in-progress copy, waits for stability and never requires browser upload',()=>{
  fs.mkdirSync('/media/storage',{recursive:true});
  const root=fs.mkdtempSync('/media/storage/ci-phone-local-');
  const storage=path.join(root,'private');
  fs.mkdirSync(storage);
  try{
    const db=new DatabaseSync(path.join(storage,'whatsapp.db'));db.exec('CREATE TABLE fixture(id INTEGER)');db.close();
    const folder=path.join(root,'whatsapp-phone-import-inbox');
    assert.equal(localPhoneImportStatus(storage,1000).state,'missing');
    const partial=path.join(folder,'msgstore.db.crypt15.part');
    fs.writeFileSync(partial,Buffer.alloc(1024));
    assert.equal(localPhoneImportStatus(storage,2000).state,'copying');
    fs.appendFileSync(partial,Buffer.alloc(1024));
    assert.equal(localPhoneImportStatus(storage,80000).state,'copying');
    const final=partial.slice(0,-5);
    fs.renameSync(partial,final);
    assert.equal(localPhoneImportStatus(storage,90000).state,'settling');
    assert.equal(localPhoneImportStatus(storage,150000).state,'settling');
    assert.equal(localPhoneImportStatus(storage,180001).state,'ready');
    assert.equal(localPhoneImportStatus(storage,180001).size,2048);
    // No decryption or database merge occurs without an explicit key request.
    assert.equal(fs.statSync(final).size,2048);
    assert.throws(()=>startLocalPhoneAnalysis(storage,'bad-key',''),/Invalid encryption key/);
    // A change in size invalidates the ready state.
    fs.appendFileSync(final,Buffer.alloc(10));
    assert.equal(localPhoneImportStatus(storage,181000).state,'settling');
    assert.equal(localPhoneImportStatus(storage,272000).state,'ready');
    fs.rmSync(final);
    fs.symlinkSync(path.join(storage,'whatsapp.db'),final);
    assert.equal(localPhoneImportStatus(storage,300000).state,'unavailable');
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('detects a direct /media/storage file already copying and prefers it over inbox',()=>{
  fs.mkdirSync('/media/storage',{recursive:true});
  const root=fs.mkdtempSync('/media/storage/ci-phone-root-');
  const storage=path.join(root,'private');
  fs.mkdirSync(storage);
  try{
    const db=new DatabaseSync(path.join(storage,'whatsapp.db'));db.exec('CREATE TABLE fixture(id INTEGER)');db.close();
    const file=path.join(root,'msgstore.db.crypt15');
    const inbox=path.join(root,'whatsapp-phone-import-inbox');
    // Existing dedicated inbox still works; a file in the media root wins.
    const first=localPhoneImportStatus(storage,1000);
    assert.equal(first.state,'missing');
    assert.equal(first.folder,inbox);
    fs.writeFileSync(path.join(inbox,'msgstore.db.crypt15'),Buffer.alloc(1000));
    assert.equal(localPhoneImportStatus(storage,2000).folder,inbox);
    fs.writeFileSync(file,Buffer.alloc(1000));
    const second=localPhoneImportStatus(storage,3000);
    assert.equal(second.folder,root);
    assert.equal(second.state,'settling');
    fs.appendFileSync(file,Buffer.alloc(200));
    const third=localPhoneImportStatus(storage,30000);
    assert.equal(third.state,'settling');
    assert.equal(third.size,1200);
    assert.ok(third.remainingSeconds>=89);
    assert.equal(localPhoneImportStatus(storage,120001).state,'ready');
    assert.equal(localPhoneImportStatus(storage,120001).folder,root);
    // Encryption remains untouched until a separate explicitly supplied key.
    assert.equal(fs.statSync(file).size,1200);
    assert.throws(()=>startLocalPhoneAnalysis(storage,'not-a-key',''),/Invalid encryption key/);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
