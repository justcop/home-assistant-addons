// Runs only in the disposable CI image, never against production data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { beginPhoneUpload,appendPhoneChunk,phoneImportStatus,cancelPhoneImport,startPhoneAnalysis,CHUNK,LIMIT } from './phone-import.mjs';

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
