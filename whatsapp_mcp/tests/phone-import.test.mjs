import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { convertPhoneHistory } from '../phone-import.mjs';
test('native conversion preserves live database, excludes suppressed and in-range gaps',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phone-import-'));
 try{
 const native=path.join(dir,'native'),prod=path.join(dir,'prod'),exchange=path.join(dir,'exchange');
 const src=new DatabaseSync(native), live=new DatabaseSync(prod);
 src.exec("CREATE TABLE jid(_id INTEGER,raw_string TEXT);CREATE TABLE chat(_id INTEGER,jid_row_id INTEGER,subject TEXT);CREATE TABLE message(chat_row_id INTEGER,from_me INTEGER,key_id TEXT,sender_jid_row_id INTEGER,timestamp INTEGER,message_type INTEGER,text_data TEXT);INSERT INTO jid VALUES(1,'1234567@s.whatsapp.net');INSERT INTO chat VALUES(1,1,NULL)");
 const m=src.prepare('INSERT INTO message VALUES(1,0,?,1,?,0,?)');
 src.exec("INSERT INTO jid VALUES(2,'7654321@s.whatsapp.net');INSERT INTO chat VALUES(2,2,NULL);INSERT INTO message VALUES(2,0,'new-chat',2,1500000000000,0,'phone-only')");
 m.run('matched',1700000000000,'phone version');m.run('older',1600000000000,'history');m.run('deleted',1590000000000,'private');m.run('gap',1710000000000,'ambiguous');
 src.exec("INSERT INTO message VALUES(1,0,'unsupported',1,1710000000000,99,'not a real message')");
 m.run('deleted-in-range',1710000001000,'private gap');
 src.close();
 live.exec("CREATE TABLE chats(id TEXT);CREATE TABLE messages(chat_id TEXT,id TEXT,ts INTEGER,from_me INTEGER,sender_id TEXT,text TEXT);CREATE TABLE contacts(id TEXT,phone_number TEXT,lid TEXT);CREATE TABLE privacy_suppressed_messages(message_digest TEXT);INSERT INTO chats VALUES('1234567@s.whatsapp.net');INSERT INTO messages VALUES('1234567@s.whatsapp.net','matched',1700000000,0,'1234567@s.whatsapp.net','live authority')");
 const hash=createHash('sha256').update('1234567@s.whatsapp.net').update('\0').update('deleted').digest('hex');
 live.prepare('INSERT INTO privacy_suppressed_messages VALUES(?)').run(hash);
 live.prepare('INSERT INTO privacy_suppressed_messages VALUES(?)').run(createHash('sha256').update('1234567@s.whatsapp.net').update('\0').update('deleted-in-range').digest('hex'));live.close();
 const result=convertPhoneHistory(native,prod,exchange,{minimumOverlap:1});
 assert.equal(result.skippedIdentity,1);assert.equal(result.newChats,0);
 const opt=convertPhoneHistory(native,prod,path.join(dir,'opt'),{minimumOverlap:1,includeNewChats:true});
 assert.equal(opt.newChats,1);assert.equal(opt.newChatMessages,1);assert.equal(opt.additional,2);
 assert.equal(result.overlap,1);assert.equal(result.additional,1);assert.equal(result.skippedSuppressed,2);assert.equal(result.skippedInRange,1);
 const gaps=convertPhoneHistory(native,prod,path.join(dir,'gaps'),{minimumOverlap:1,includeNewChats:true,includeGaps:true});
 assert.equal(gaps.additional,3);assert.equal(gaps.recoveredInRange,1);assert.equal(gaps.skippedInRange,0);assert.equal(gaps.skippedSuppressed,2);assert.equal(gaps.unsupportedTypes['99'],1);
 const gapDb=new DatabaseSync(path.join(dir,'gaps'),{readOnly:true});assert.equal(gapDb.prepare("SELECT COUNT(*) AS n FROM messages WHERE id='deleted-in-range'").get().n,0);assert.equal(JSON.parse(gapDb.prepare('SELECT report FROM phone_import_preview').get().report).recoveredInRange,1);gapDb.close();
 const out=new DatabaseSync(exchange,{readOnly:true});assert.deepEqual(out.prepare('SELECT id FROM messages ORDER BY id').all().map(r=>r.id),['matched','older']);out.close();
 const original=new DatabaseSync(prod,{readOnly:true});assert.equal(original.prepare('SELECT text FROM messages').get().text,'live authority');original.close();
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
