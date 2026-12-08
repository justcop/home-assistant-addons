import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDisposableProtocolMessage } from './protocol-retention.mjs';

// These are WhatsApp protocol/control events, not human conversation activity.
// Preserve the raw rows for audit and to avoid changing the upstream MCP API.
export const VISIBLE_MESSAGE = `m.kind != 'system' AND (
  m.kind != 'other'
  OR NULLIF(TRIM(COALESCE(m.text, '')), '') IS NOT NULL
  OR NULLIF(TRIM(COALESCE(m.transcript, '')), '') IS NOT NULL
  OR m.media_type IS NOT NULL OR m.media_sha IS NOT NULL
)`;
const MAX_PAGE = 200;
// Only this confirmed WhatsApp account, not a chat named "Meta AI" by a user.
export const META_AI_JID = '13135550002@s.whatsapp.net';
const normalize = value => String(value || '').trim();
function integer(value, fallback, min, max) {
  if (value === null || value === undefined || value === '') return fallback;
  if (!/^[0-9]+$/.test(String(value))) throw new RangeError('Invalid pagination value');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max)
    throw new RangeError('Invalid pagination value');
  return number;
}
function numberFromJid(jid) {
  if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return null;
  return jid.split('@')[0].split(':')[0];
}
export function normalisePhone(value) {
  let digits = String(value ?? '').replace(/[^0-9]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  // Some exported UK address books include an optional domestic trunk zero.
  if (/^4407\d{9}$/.test(digits)) digits = '44' + digits.slice(3);
  if (/^07\d{9}$/.test(digits)) digits = '44' + digits.slice(1);
  return /^[1-9][0-9]{6,14}$/.test(digits) ? digits : null;
}
export function isHumanName(value) {
  const text = normalize(value);
  if (!text || /^(?:unknown contact|unknown sender|unknown conversation|unnamed chat|unnamed group)$/i.test(text))
    return false;
  return !/^\+?[0-9 ()-]{7,}$/.test(text) &&
    !/^[a-z0-9_.:-]+@(?:lid|s\.whatsapp\.net|broadcast|newsletter|g\.us)$/i.test(text);
}
function lidKey(value) {
  const text=String(value??'').replace(/@lid$/,'').split(':')[0];
  return /^\d+$/.test(text) ? text : null;
}
function preferredContactName(contact) {
  return [contact?.name,contact?.notify].find(isHumanName)||null;
}
function page(items, offset, limit) {
  return { items: items.slice(offset,offset+limit), nextCursor:offset+limit<items.length?String(offset+limit):null };
}

export class ArchiveData {
  constructor(storagePath, options = {}) {
    const dbPath = options.dbPath || path.join(storagePath, 'whatsapp.db');
    this.db = new DatabaseSync(dbPath, { readOnly: true });
    this.db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 2000;');
    this.refreshContacts();
    this.chatsStmt = this.db.prepare(`
      SELECT c.id, c.name, c.is_group AS isGroup, c.unread_count AS unreadCount,
             c.archived, c.muted_until AS mutedUntil, c.participant_count AS participantCount,
             (SELECT m.ts FROM messages m WHERE m.chat_id = c.id AND ${VISIBLE_MESSAGE}
              ORDER BY m.ts DESC, m.rowid DESC LIMIT 1) AS lastMessageTs
      FROM chats c
    `);
    this.chatNameStmt = this.db.prepare('SELECT name, is_group AS isGroup FROM chats WHERE id = ?');
    // Exact count of user-visible messages in this *local archive*, distinct
    // from the backfill worker's estimated number of delivered messages.
    this.chatMessageCountStmt = this.db.prepare(`
      SELECT COUNT(*) AS total FROM messages m
      WHERE m.chat_id = ? AND ${VISIBLE_MESSAGE}
    `);
    this.messagesStmt = this.db.prepare(`
      SELECT m.id, m.chat_id AS chat, m.sender_id AS senderId, m.ts,
             m.from_me AS fromMe, m.kind, m.text, m.transcript,
             m.quoted_id AS quotedId, m.status, m.edited_ts AS editedTs,
             m.deleted_ts AS deletedTs, m.media_type AS mediaType,
             m.media_sha AS mediaSha,
             (SELECT count(*) FROM reactions r WHERE r.chat_id = m.chat_id AND r.message_id = m.id) AS reactionCount
      FROM messages m
      WHERE m.chat_id = :chat AND ${VISIBLE_MESSAGE}
        AND (:before IS NULL OR m.ts <= :before)
        AND (:after IS NULL OR m.ts >= :after)
      ORDER BY m.ts DESC, m.rowid DESC LIMIT :limit OFFSET :offset
    `);
  }
  close() { this.db.close(); }
  refreshContacts() {
    const all=this.db.prepare('SELECT id, phone_number, lid, name, notify FROM contacts').all();
    this.contacts=new Map(all.map(c=>[c.id,c]));
    this.lidContacts=new Map();
    this.phoneContacts=new Map();
    // Build only corroborated links already stored by WhatsApp: a LID is not
    // a phone number, and must never be guessed from message text or ordering.
    for (const c of all) {
      const lid=lidKey(c.lid)||(c.id?.endsWith('@lid')?lidKey(c.id):null);
      if (lid && (!this.lidContacts.has(lid) ||
          (!preferredContactName(this.lidContacts.get(lid)) && preferredContactName(c))))
        this.lidContacts.set(lid,c);
      const phone=normalisePhone(c.phone_number||numberFromJid(c.id));
      if (phone && (!this.phoneContacts.has(phone) ||
          (!preferredContactName(this.phoneContacts.get(phone)) && preferredContactName(c))))
        this.phoneContacts.set(phone,c);
    }
  }
  contactFor(id) {
    const direct=this.contacts.get(id);
    const linkedLid=id?.endsWith('@lid')?this.lidContacts.get(lidKey(id)):null;
    const phone=normalisePhone(numberFromJid(id));
    const linkedPhone=phone?this.phoneContacts.get(phone):null;
    // A placeholder contact shell must not obscure a named linked contact.
    return [direct,linkedLid,linkedPhone].find(preferredContactName) ||
      direct || linkedLid || linkedPhone || null;
  }
  displayName(id, currentName = null, isGroup = false) {
    if (isGroup) return isHumanName(currentName)?currentName:'Unnamed group';
    if (id?.endsWith('@broadcast')) {
      if(isHumanName(currentName))return currentName.trim();
      return id==='status@broadcast'?'WhatsApp status updates':'Broadcast list';
    }
    if (id?.endsWith('@newsletter'))return isHumanName(currentName)?currentName.trim():'WhatsApp channel';
    const contact=this.contactFor(id);
    const phone=normalisePhone(numberFromJid(id)||contact?.phone_number||numberFromJid(contact?.id));
    for(const n of [contact?.name,currentName,contact?.notify])
      if (isHumanName(n)) return n.trim();
    if(phone) return '+'+phone;
    return 'Unknown contact';
  }
  listChats(searchParams) {
    this.refreshContacts();
    const limit=integer(searchParams.get('limit'),80,1,MAX_PAGE);
    const offset=integer(searchParams.get('cursor'),0,0,1000000);
    const q=normalize(searchParams.get('query')).toLocaleLowerCase();
    const group=searchParams.get('isGroup'), archived=searchParams.get('archived'), unread=searchParams.get('unread');
    const rows=this.chatsStmt.all().map(c=>({
      id:c.id, name:this.displayName(c.id,c.name,!!c.isGroup), isGroup:!!c.isGroup,
      lastMessageTs:c.lastMessageTs,unreadCount:c.unreadCount,archived:!!c.archived,
      mutedUntil:c.mutedUntil,participantCount:c.participantCount
    })).filter(c=>{
      if(c.id===META_AI_JID)return false;
      if(q && !(c.name.toLocaleLowerCase().includes(q)||c.id.toLocaleLowerCase().includes(q)))return false;
      if(group!==null && group!==String(c.isGroup))return false;
      if(archived!==null && archived!==String(c.archived))return false;
      if(unread==='true' && c.unreadCount<=0)return false;
      if(unread==='false' && c.unreadCount>0)return false;
      return true;
    }).sort((a,b)=>(b.lastMessageTs??-1)-(a.lastMessageTs??-1)||a.id.localeCompare(b.id));
    return page(rows,offset,limit);
  }
  listMessages(searchParams) {
    const chat=searchParams.get('chat');
    if(!chat || chat.length>300)throw new RangeError('Invalid chat');
    if(chat===META_AI_JID)return {items:[],nextCursor:null};
    this.refreshContacts();
    const limit=integer(searchParams.get('limit'),100,1,MAX_PAGE);
    const offset=integer(searchParams.get('cursor'),0,0,1000000);
    const before=integer(searchParams.get('before'),null,0,9999999999);
    const after=integer(searchParams.get('after'),null,0,9999999999);
    const rows=this.messagesStmt.all({chat,before,after,limit:limit+1,offset});
    return {
      items:rows.slice(0,limit).map(m=>({
        id:m.id,chat:m.chat,ts:m.ts,fromMe:!!m.fromMe,
        sender:{id:m.senderId,name:m.fromMe?'You':this.displayName(m.senderId)},
        kind:m.kind,text:m.text,transcript:m.transcript,quotedId:m.quotedId,
        status:m.status,edited:m.editedTs!==null,deleted:m.deletedTs!==null,
        media:m.mediaType===null&&m.mediaSha===null?null:{type:m.mediaType,cached:m.mediaSha!==null},
        reactionCount:m.reactionCount
      })),
      nextCursor:rows.length>limit?String(offset+limit):null
    };
  }
  renameHit(hit) {
    if(!hit || typeof hit!=='object' || hit.chat===META_AI_JID)return null;
    const chat=this.chatNameStmt.get(hit.chat);
    return {...hit,
      chatName:this.displayName(hit.chat,chat?.name,!!chat?.isGroup),
      sender:hit.sender?{...hit.sender,name:hit.fromMe?'You':this.displayName(hit.sender.id,hit.sender.name)}:hit.sender};
  }
  // Bounded multi-chat query used by admin Ingress and read-only MCP.
  // Matches resolved contact/group names or message text/transcripts.
  searchArchive(params) {
    this.refreshContacts();
    const get = name => params.get(name);
    const term=normalize(get('q')).toLocaleLowerCase();
    if(term.length>160) throw new RangeError('Query is too long');
    const scope=get('scope') || 'any';
    if(!['any','name','message'].includes(scope)) throw new RangeError('Invalid search scope');
    const after=integer(get('after'),null,0,9999999999);
    const before=integer(get('before'),null,0,9999999999);
    if(!term && after===null && before===null) throw new RangeError('Enter a search term or date');
    if(after!==null && before!==null && after>before) throw new RangeError('Invalid date range');
    const group=get('isGroup');
    if(group!==null && !['true','false'].includes(group)) throw new RangeError('Invalid conversation type');
    const limit=integer(get('limit'),40,1,100);
    const offset=integer(get('cursor'),0,0,1000000);
    const chats=this.db.prepare('SELECT id,name,is_group AS isGroup FROM chats').all();
    const names=new Map(chats.map(c=>[c.id,this.displayName(c.id,c.name,!!c.isGroup)]));
    const nameIds=term ? chats.filter(c=>c.id!==META_AI_JID &&
      names.get(c.id).toLocaleLowerCase().includes(term) &&
      (group===null || (!!c.isGroup) === (group==='true'))).map(c=>c.id) : [];
    if(term && scope==='name' && !nameIds.length) return {items:[],nextCursor:null};
    const args={meta:META_AI_JID,limit:limit+1,offset};
    const where=[VISIBLE_MESSAGE,'m.chat_id != :meta','m.deleted_ts IS NULL'];
    if(after!==null){where.push('m.ts >= :after');args.after=after;}
    if(before!==null){where.push('m.ts <= :before');args.before=before;}
    if(group!==null){where.push('c.is_group = :group');args.group=group==='true'?1:0;}
    if(term) {
      if(scope!=='name') args.q=term;
      const content="(instr(lower(coalesce(m.text,'')),:q)>0 OR instr(lower(coalesce(m.transcript,'')),:q)>0)";
      const ids=nameIds.map((id,i)=>{args['chat'+i]=id;return ':chat'+i;});
      const matchedNames=ids.length?'m.chat_id IN ('+ids.join(',')+')':'0';
      where.push(scope==='message'?content:scope==='name'?matchedNames:'('+content+' OR '+matchedNames+')');
    }
    const sql='SELECT m.id,m.chat_id AS chat,m.sender_id AS senderId,m.ts,m.from_me AS fromMe,'+
       'm.kind,m.text,m.transcript,m.deleted_ts AS deletedTs,m.media_type AS mediaType,'+
       'm.media_sha AS mediaSha FROM messages m JOIN chats c ON c.id=m.chat_id WHERE '+
       where.join(' AND ')+' ORDER BY m.ts DESC,m.rowid DESC LIMIT :limit OFFSET :offset';
    const rows=this.db.prepare(sql).all(args);
    return {
      items:rows.slice(0,limit).map(m=>({
        id:m.id,chat:m.chat,chatName:names.get(m.chat)||'Unknown conversation',
        ts:m.ts,fromMe:!!m.fromMe,kind:m.kind,
        sender:{id:m.senderId,name:m.fromMe?'You':this.displayName(m.senderId)},
        text:m.text,transcript:m.transcript,
        snippet:String(m.text||m.transcript||'').slice(0,320),
        deleted:false,media:m.mediaType===null&&m.mediaSha===null?null:{type:m.mediaType,cached:m.mediaSha!==null}
      })),
      nextCursor:rows.length>limit?String(offset+limit):null
    };
  }
  archiveDateRange() {
    // Count both raw WhatsApp events and actual user-visible messages.
    // No message text, contact names or identifiers are returned.
    const raw = this.db.prepare(
      'SELECT COUNT(*) AS count, MIN(ts) AS oldest, MAX(ts) AS newest FROM messages'
    ).get();
    const meaningful = this.db.prepare(`
      SELECT COUNT(*) AS count, MIN(m.ts) AS oldest, MAX(m.ts) AS newest
      FROM messages m WHERE ${VISIBLE_MESSAGE}
    `).get();
    const chats = this.db.prepare(
      'SELECT COUNT(*) AS count FROM chats'
    ).get();
    return {
      raw: { count:raw.count, oldest:raw.oldest, newest:raw.newest },
      messages: { count:meaningful.count, oldest:meaningful.oldest, newest:meaningful.newest },
      chatCount: chats.count,
      kindCounts: Object.fromEntries(this.db.prepare('SELECT kind, COUNT(*) AS n FROM messages GROUP BY kind').all().map(r=>[r.kind,r.n])),
      emptyOtherCount: this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='other' AND NULLIF(TRIM(COALESCE(text,'')),'') IS NULL AND NULLIF(TRIM(COALESCE(transcript,'')),'') IS NULL AND media_type IS NULL AND media_sha IS NULL").get().n
    };
  }
  /** Read-only, metadata-only classification of currently hidden records. */
  async classifyEmptyOther() {
    // The sibling upstream WhatsApp API has Baileys already installed. Do not
    // add a second copy of a protobuf implementation or export raw messages.
    const { proto } = await import('file:///opt/whatsapp-api/node_modules/baileys/lib/index.js');
    const rows = this.db.prepare(`
      SELECT m.raw, m.chat_id, m.id, m.ts FROM messages m
      WHERE m.kind='other'
        AND NULLIF(TRIM(COALESCE(m.text,'')),'') IS NULL
        AND NULLIF(TRIM(COALESCE(m.transcript,'')),'') IS NULL
        AND m.media_type IS NULL AND m.media_sha IS NULL
    `).all();
    const byPayload = {}, byStub = {}, byMonth = {}, byLength = {};
    let missingRaw=0, decodeErrors=0, withStub=0, referenced=0, withReactions=0, disposable=0, preserved=0, disposableReferenced=0;
    const quoted = this.db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND quoted_id=? LIMIT 1');
    const reactions = this.db.prepare('SELECT 1 FROM reactions WHERE chat_id=? AND message_id=? LIMIT 1');
    for (const row of rows) {
      const month = new Date(row.ts*1000).toISOString().slice(0,7);
      byMonth[month] = (byMonth[month]||0)+1;
      if (quoted.get(row.chat_id,row.id)) referenced++;
      if (reactions.get(row.chat_id,row.id)) withReactions++;
      if (!row.raw) {missingRaw++;byPayload['<no raw>']=(byPayload['<no raw>']||0)+1;continue;}
      const len = row.raw.length;
      const band=len<100?'<100':len<1000?'100-999':len<10000?'1000-9999':'10000+';
      byLength[band]=(byLength[band]||0)+1;
      try {
        const decoded=proto.WebMessageInfo.decode(row.raw);
        const safe=isDisposableProtocolMessage(decoded);
        if(safe){disposable++;if(quoted.get(row.chat_id,row.id)||reactions.get(row.chat_id,row.id))disposableReferenced++;}
        else preserved++;
        const payload=Object.keys(decoded.message||{}).sort().join(',') || '<empty message>';
        byPayload[payload]=(byPayload[payload]||0)+1;
        const stub=decoded.messageStubType;
        if(stub!=null){withStub++;const label=String(stub);byStub[label]=(byStub[label]||0)+1;}
      } catch {decodeErrors++;byPayload['<decode failed>']=(byPayload['<decode failed>']||0)+1;}
    }
    return {total:rows.length,disposable,preserved,disposableReferenced,missingRaw,decodeErrors,withStub,referenced,withReactions,byPayload,byStub,byLength,byMonth};
  }
}
