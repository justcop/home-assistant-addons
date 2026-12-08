"""Provider records kept separately from the monthly snapshot ledger."""
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import json
from pathlib import Path
import sqlite3
import threading
import time
from zoneinfo import ZoneInfo

from lifestage import LifeStageClient, LifeStageError, Reauthenticate
import category_catalogue


def today():
    return datetime.now(ZoneInfo('Europe/London')).date()


def stamp():
    return datetime.now(timezone.utc).isoformat()


def init_schema(con):
    con.execute('CREATE TABLE IF NOT EXISTS mh_accounts (uid TEXT PRIMARY KEY, body TEXT NOT NULL)')
    con.execute('CREATE TABLE IF NOT EXISTS mh_transactions (uid TEXT PRIMARY KEY, account_uid TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL)')
    con.execute('CREATE INDEX IF NOT EXISTS mh_transaction_date ON mh_transactions(day)')
    con.execute('CREATE TABLE IF NOT EXISTS mh_mapping (uid TEXT PRIMARY KEY, account_id TEXT UNIQUE NOT NULL, multiplier INTEGER NOT NULL)')
    con.execute('CREATE TABLE IF NOT EXISTS mh_meta (key TEXT PRIMARY KEY, body TEXT NOT NULL)')
    migrate_legacy(con)


def migrate_legacy(con):
    """Retain 0.4.0 raw imports and their source tables during the upgrade."""
    if con.execute("SELECT 1 FROM mh_meta WHERE key='legacy_migrated'").fetchone():
        return
    tables={r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'moneyhub_accounts' not in tables:
        return
    for uid,body in con.execute('SELECT uid,body FROM moneyhub_accounts').fetchall():
        a=account_record(json.loads(body))
        con.execute('INSERT OR IGNORE INTO mh_accounts VALUES(?,?)',(a['uid'],json.dumps(a,allow_nan=False)))
    if 'moneyhub_transactions' in tables:
        for uid,body in con.execute('SELECT uid,body FROM moneyhub_transactions').fetchall():
            t=transaction_record(json.loads(body))
            con.execute('INSERT OR IGNORE INTO mh_transactions VALUES(?,?,?,?)',
                        (t['uid'],t['account_uid'],t['date'],json.dumps(t,allow_nan=False)))
    if 'moneyhub_settings' in tables:
        row=con.execute('SELECT email FROM moneyhub_settings WHERE id=1').fetchone()
        if row and row[0]:
            con.execute('INSERT OR IGNORE INTO mh_meta VALUES(?,?)',
                        ('owner_hash',json.dumps(hashlib.sha256(row[0].strip().lower().encode()).hexdigest())))
    if 'moneyhub_imports' in tables:
        row=con.execute('SELECT pulled,start_date,end_date FROM moneyhub_imports ORDER BY id DESC LIMIT 1').fetchone()
        if row:
            con.execute('INSERT OR IGNORE INTO mh_meta VALUES(?,?)',('last_sync',json.dumps(row[0])))
            con.execute('INSERT OR IGNORE INTO mh_meta VALUES(?,?)',('last_range',json.dumps({'start':row[1],'end':row[2]})))
    set_meta(con,'legacy_migrated',True)


def identifier(value):
    if not isinstance(value, str) or not value or len(value)>200:
        raise LifeStageError('LifeStage returned a record without a valid ID.')
    return value


def text_value(value, limit=10000, *, field='text'):
    if value is None:
        return ''
    if not isinstance(value, str) or len(value)>limit:
        raise LifeStageError(f'LifeStage returned an invalid {field} field ({type(value).__name__}).')
    return value


def display_value(value, limit=10000):
    """Normalize descriptive provider metadata without dropping the raw value.

    This is never used for identifiers, currency, account type, dates or amounts.
    Structured metadata is represented as JSON rather than guessed at.
    """
    if value is None:
        return ''
    if not isinstance(value, str):
        value = json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False)
    return value if len(value) <= limit else value[:limit-1] + '…'


def amount(value):
    try:
        if isinstance(value, bool):
            raise ValueError()
        d=Decimal(str(value))
        if not d.is_finite() or abs(d)>Decimal('1e15'):
            raise ValueError()
        return format(d, 'f')
    except (InvalidOperation, ValueError):
        raise LifeStageError('LifeStage returned an invalid amount.') from None


def day_value(value):
    text=text_value(value, field='date')
    try:
        return date.fromisoformat(text[:10]).isoformat()
    except ValueError:
        raise LifeStageError('LifeStage returned an invalid date.') from None


def account_record(row):
    if not isinstance(row, dict):
        raise LifeStageError('Invalid LifeStage account.')
    current=row.get('currentBalance') or {}
    if not isinstance(current, dict):
        raise LifeStageError('Invalid LifeStage balance.')
    return {'uid': identifier(row.get('uid')), 'name': display_value(row.get('accountName')),
            'bank': display_value(row.get('bankName')), 'type': text_value(row.get('type'), field='account type'),
            'currency': text_value(row.get('currency'), field='currency'), 'balance': amount(current['amount']) if current.get('amount') is not None else None,
            'balance_date': day_value(current['date']) if current.get('date') else None,
            'closed': bool(row.get('deleted') or row.get('closed') or row.get('deletedConnection')),
            'raw': row}


def is_tax_placeholder(account):
    """Exclude unnamed, balance-less tax placeholders, not genuine accounts."""
    return (account['type'] == 'tax' and not account['name'].strip()
            and not account['bank'].strip() and account['balance'] is None
            and account['balance_date'] is None)


def transaction_record(row):
    if not isinstance(row, dict):
        raise LifeStageError('Invalid LifeStage transaction.')
    return {'uid': identifier(row.get('uid')), 'account_uid': identifier(row.get('accountUid')),
            'date': day_value(row.get('date')), 'amount': amount(row.get('amount')),
            'currency': text_value(row.get('currency'), field='currency'), 'description': display_value(row.get('description')),
            'merchant': display_value(row.get('merchantName')), 'category': display_value(row.get('categoryId')),
            'status': display_value(row.get('status')), 'deleted': bool(row.get('deleted')), 'raw': row}


def export_data(con):
    return {'version': 1,
            'accounts': [json.loads(r[0])['raw'] for r in con.execute('SELECT body FROM mh_accounts ORDER BY uid')],
            'transactions': [json.loads(r[0])['raw'] for r in con.execute('SELECT body FROM mh_transactions ORDER BY day,uid')],
            'mappings': [dict(zip(('uid','account_id','multiplier'),r)) for r in con.execute('SELECT uid,account_id,multiplier FROM mh_mapping')],
            'meta': {r[0]:json.loads(r[1]) for r in con.execute("SELECT key,body FROM mh_meta WHERE key!='legacy_migrated'")}}


def validate_export(payload, state):
    if not isinstance(payload, dict) or payload.get('version') != 1:
        raise LifeStageError('Unsupported LifeStage backup format.')
    accounts=[account_record(r) for r in payload['accounts']]
    transactions=[transaction_record(r) for r in payload['transactions']]
    aids={a['uid'] for a in accounts}
    if len(aids)!=len(accounts) or len({t['uid'] for t in transactions})!=len(transactions):
        raise LifeStageError('Duplicate IDs in LifeStage backup.')
    local_ids={a['id'] for a in state['accounts']}
    seen=set()
    source_seen=set()
    for m in payload['mappings']:
        if m['uid'] not in aids or m['uid'] in source_seen or m['account_id'] not in local_ids or m['account_id'] in seen or type(m['multiplier']) is not int or m['multiplier'] not in (-1,1):
            raise LifeStageError('Invalid account mapping in LifeStage backup.')
        seen.add(m['account_id'])
        source_seen.add(m['uid'])
    if not isinstance(payload.get('meta'),dict):
        raise LifeStageError('Invalid LifeStage backup metadata.')
    meta=payload['meta']
    if meta.get('last_sync') is not None:
        try:
            datetime.fromisoformat(meta['last_sync'])
        except (TypeError,ValueError):
            raise LifeStageError('Invalid last-sync date in backup.') from None
    if meta.get('last_range') is not None:
        if not isinstance(meta['last_range'],dict):
            raise LifeStageError('Invalid sync range in backup.')
        for k in ('start','end'):
            day_value(meta['last_range'].get(k))
    if meta.get('owner_hash') is not None:
        text_value(meta['owner_hash'],200)
    if 'category_catalogue' in meta:
        category_catalogue.validate_saved(meta['category_catalogue'])
    return accounts,transactions


def restore_data(con, payload, state):
    accounts,transactions=validate_export(payload,state)
    legacy_migrated=bool(con.execute("SELECT 1 FROM mh_meta WHERE key='legacy_migrated'").fetchone())
    for table in ('mh_accounts','mh_transactions','mh_mapping','mh_meta'):
        con.execute('DELETE FROM '+table)
    insert_records(con, accounts, transactions)
    if legacy_migrated:
        set_meta(con,'legacy_migrated',True)
    for m in payload['mappings']:
        con.execute('INSERT INTO mh_mapping VALUES(?,?,?)',(m['uid'],m['account_id'],m['multiplier']))
    # No session/token/password ever belongs in an export. Background sync stays
    # off after a restore until the user explicitly enables it again.
    for k in ('owner_hash','last_sync','last_range','category_catalogue'):
        if k in payload['meta']:
            set_meta(con,k,payload['meta'][k])


def set_meta(con,key,value):
    con.execute('INSERT OR REPLACE INTO mh_meta VALUES(?,?)',(key,json.dumps(value,allow_nan=False)))


def insert_records(con,accounts,transactions):
    for a in accounts:
        con.execute('INSERT OR REPLACE INTO mh_accounts VALUES(?,?)',(a['uid'],json.dumps(a,allow_nan=False)))
    for t in transactions:
        con.execute('INSERT OR REPLACE INTO mh_transactions VALUES(?,?,?,?)',
                    (t['uid'],t['account_uid'],t['date'],json.dumps(t,allow_nan=False)))


class Moneyhub:
    def __init__(self, path, client=None, saved_email="", saved_password="", catalogue_refresh=category_catalogue.refresh):
        self.path=str(path)
        self.catalogue_refresh=catalogue_refresh
        Path(path).parent.mkdir(parents=True,exist_ok=True)
        self.saved_email=saved_email
        self.saved_password=saved_password
        self.client=client or LifeStageClient(Path(path).parent/'lifestage-session.json')
        self.lock=threading.Lock()
        self.state_lock=threading.Lock()
        self.job={'running':False, 'message':'', 'error':None}
        self.stop=threading.Event()
        self.next_background=time.time()+60
        self.worker=None
        self.last_login=0
        self.auth_feedback=None
        with closing(self.connect()) as con, con:
            init_schema(con)

    def connect(self):
        return sqlite3.connect(self.path,timeout=30)

    def meta(self):
        with closing(self.connect()) as con:
            return {r[0]:json.loads(r[1]) for r in con.execute('SELECT key,body FROM mh_meta')}

    def status(self):
        meta=self.meta()
        with closing(self.connect()) as con:
            count=con.execute('SELECT count(*) FROM mh_transactions WHERE json_extract(body,\'$.deleted\')=0').fetchone()[0]
            account_count=con.execute('SELECT count(*) FROM mh_accounts').fetchone()[0]
        with self.state_lock:
            job=dict(self.job)
        return {'saved_login':bool(self.saved_email and self.saved_password), 'connected':self.client.connected, 'needs_code':bool(self.client.login_token and self.client.challenge_until>time.time()),
                'last_sync':meta.get('last_sync'), 'last_range':meta.get('last_range'),
                'background':meta.get('background',False), 'transaction_count':count,
                'account_count':account_count, 'job':job, 'auth_feedback':self.auth_feedback,
                'challenge_expires_at':self.client.challenge_until if self.client.login_token else None}

    def clear_auth_job(self):
        with self.state_lock:
            if not self.job['running'] and self.job.get('message')=='Reconnect to continue syncing.':
                self.job={'running':False,'message':'','error':None}

    def authenticate(self, data, verify=False):
        if not self.lock.acquire(blocking=False):
            raise LifeStageError('A LifeStage operation is already running.')
        try:
            if time.time()-self.last_login<2:
                raise LifeStageError('Please wait a moment before trying again.')
            self.last_login=time.time()
            if verify:
                result=self.client.verify(data.get('code',''))
                self.clear_auth_job()
                self.auth_feedback={'state':'connected','message':'LifeStage verification succeeded.'}
                return result
            if (self.saved_email and self.saved_password) or data.get('use_saved') is True:
                if not self.saved_email or not self.saved_password:
                    raise LifeStageError('Add lifestage_email and lifestage_password in the add-on configuration, then restart.')
                data={'email':self.saved_email,'password':self.saved_password}
            email=data.get('email','')
            if not isinstance(email,str):
                raise LifeStageError('Enter your LifeStage email.')
            owner=hashlib.sha256(email.strip().lower().encode()).hexdigest()
            existing=self.meta().get('owner_hash')
            if existing and existing!=owner:
                raise LifeStageError('This dataset is linked to another LifeStage login. Use the original login to avoid mixing households.')
            self.client.owner_hash=owner
            result=self.client.login(email,data.get('password',''))
            self.clear_auth_job()
            if result.get('needs_code'):
                self.auth_feedback={'state':'challenge','message':'LifeStage requested verification. The provider has not confirmed delivery of a code.'}
            else:
                self.auth_feedback={'state':'connected','message':'LifeStage sign-in succeeded.'}
            return result
        except LifeStageError as exc:
            self.auth_feedback={'state':'error','message':str(exc)}
            raise
        finally:
            self.lock.release()

    def disconnect(self):
        if not self.lock.acquire(blocking=False):
            raise LifeStageError('Wait for the current sync before disconnecting.')
        try:
            self.client.forget()
            self.auth_feedback=None
            self.settings(False)
        finally:
            self.lock.release()

    def settings(self, enabled):
        if not isinstance(enabled,bool):
            raise LifeStageError('Invalid background sync setting.')
        with closing(self.connect()) as con, con:
            set_meta(con,'background',enabled)
        self.next_background=time.time()+86400

    def accounts(self):
        with closing(self.connect()) as con:
            mapping={r[0]:{'account_id':r[1],'multiplier':r[2]} for r in con.execute('SELECT uid,account_id,multiplier FROM mh_mapping')}
            result=[]
            for row in con.execute('SELECT body FROM mh_accounts'):
                a=json.loads(row[0]);a.pop('raw',None)
                a['mapping']=mapping.get(a['uid'])
                result.append(a)
            return sorted(result,key=lambda a:(a['closed'],a['name'].lower()))

    def map_account(self, uid, account_id, multiplier):
        if type(multiplier) is not int or multiplier not in (1,-1):
            raise LifeStageError('Select a valid balance sign.')
        with closing(self.connect()) as con, con:
            con.execute('BEGIN IMMEDIATE')
            local=json.loads(con.execute('SELECT body FROM state WHERE id=1').fetchone()[0])
            if not con.execute('SELECT 1 FROM mh_accounts WHERE uid=?',(uid,)).fetchone():
                raise LifeStageError('Source account not found.')
            if not account_id:
                con.execute('DELETE FROM mh_mapping WHERE uid=?',(uid,));return
            if account_id not in {a['id'] for a in local['accounts']}:
                raise LifeStageError('Money Locations account not found.')
            if con.execute('SELECT 1 FROM mh_mapping WHERE account_id=? AND uid!=?',(account_id,uid)).fetchone():
                raise LifeStageError('That account is already mapped. Unmap it first to avoid counting it twice.')
            con.execute('INSERT OR REPLACE INTO mh_mapping VALUES(?,?,?)',(uid,account_id,multiplier))

    def categories(self):
        with closing(self.connect()) as con:
            con.execute('BEGIN')
            metadata={r[0]:json.loads(r[1]) for r in con.execute("SELECT key,body FROM mh_meta WHERE key='category_catalogue'")}
            catalogue=metadata.get('category_catalogue',{})
            stats={}
            for (body,) in con.execute("SELECT body FROM mh_transactions WHERE json_extract(body,'$.deleted')=0 ORDER BY day DESC,uid"):
                tx=json.loads(body)
                ident=tx.get('category')
                if not ident:
                    continue
                item=stats.setdefault(ident,{'transaction_count':0,'receipt_count':0,'receipt_examples':[]})
                item['transaction_count']+=1
                if tx.get('currency')=='GBP' and tx.get('status','').lower()=='posted' and Decimal(tx['amount'])>0:
                    item['receipt_count']+=1
                    raw=tx.get('raw',{})
                    example=display_value(raw.get('cleanDescription') or tx.get('description') or tx.get('merchant'),120)
                    if example and example not in item['receipt_examples'] and len(item['receipt_examples'])<2:
                        item['receipt_examples'].append(example)
            observed=set(stats)
            state=json.loads(con.execute('SELECT body FROM state WHERE id=1').fetchone()[0])
            for rule in state.get('income_category_rules',{}).values():
                observed.update(rule['category_ids'])
        items=category_catalogue.entries(catalogue,observed)
        for item in items:
            counts=stats.get(item['id'],{})
            item['transaction_count']=counts.get('transaction_count',0)
            item['receipt_count']=counts.get('receipt_count',0)
            # Public enterprise standard UUIDs are not necessarily the IDs
            # used by the consumer app. Only offer a mapping when an ID is
            # observed, custom, or a verified numeric standard category.
            item['mappable']=bool(item['custom'] or item['id'].isdigit() or item['id'] in observed)
            if item.get('unresolved'):
                item['receipt_examples']=counts.get('receipt_examples',[])
        return {'items':items,'errors':catalogue.get('errors',{}),
                'last_sync':catalogue.get('last_sync'),
                'unresolved_count':sum(bool(c.get('unresolved')) for c in items)}

    def spending(self, month=None):
        """Live calendar-month expenditure, beginning December 2026; no ledger mutations."""
        first=date(2026,12,1)
        now=today()
        current=now.replace(day=1)
        selected=date.fromisoformat((month or current.isoformat()[:7])+'-01')
        if selected<first or selected>current:
            raise ValueError('Choose a month from December 2026 onwards.')
        with closing(self.connect()) as con:
            con.execute('BEGIN')
            meta={r[0]:json.loads(r[1]) for r in con.execute('SELECT key,body FROM mh_meta')}
            state=json.loads(con.execute('SELECT body FROM state WHERE id=1').fetchone()[0])
            source_count=con.execute('SELECT count(*) FROM mh_accounts').fetchone()[0]
            records=[(json.loads(t),json.loads(a)['name'] if a else 'Unknown account',json.loads(a).get('type') if a else None)
                     for t,a in con.execute('SELECT t.body,a.body FROM mh_transactions t LEFT JOIN mh_accounts a ON a.uid=t.account_uid ORDER BY t.day,t.uid')]
        return calendar_spending(records,meta,state,first,now,selected,source_count)

    def annual_overview(self, state):
        from model import all_reports
        return annual_summary(all_reports(state), self.spending(), today())

    def transactions(self, search='', account='', offset=0):
        offset=max(0,int(offset))
        clauses=["json_extract(t.body,'$.deleted')=0"]
        args=[]
        if account:
            clauses.append('t.account_uid=?');args.append(account)
        if search:
            clauses.append("(instr(lower(json_extract(t.body,'$.description')),lower(?))>0 OR instr(lower(json_extract(t.body,'$.merchant')),lower(?))>0)")
            args += [search[:200],search[:200]]
        where=' AND '.join(clauses)
        with closing(self.connect()) as con:
            total=con.execute('SELECT count(*) FROM mh_transactions t WHERE '+where,args).fetchone()[0]
            rows=con.execute('SELECT t.body,a.body FROM mh_transactions t LEFT JOIN mh_accounts a ON t.account_uid=a.uid WHERE '+where+' ORDER BY t.day DESC,t.uid LIMIT 100 OFFSET ?',args+[offset]).fetchall()
        labels={c['id']:c for c in self.categories()['items']}
        result=[]
        for raw,account_body in rows:
            t=json.loads(raw);provider=t.pop('raw',{})
            t['category_confirmed']=provider.get('categoryIdConfirmed') is True
            category=labels.get(t['category'],{})
            t['category_name']=category.get('name','')
            t['category_group']=category.get('group','')
            t['account_name']=json.loads(account_body)['name'] if account_body else 'Unknown account'
            result.append(t)
        return {'items':result,'total':total,'offset':offset}

    def start_sync(self, start, end):
        try:
            first,last=date.fromisoformat(start),date.fromisoformat(end)
        except (ValueError,TypeError):
            raise LifeStageError('Choose valid start and end dates.') from None
        if first>last or last>today() or (last-first).days>3660:
            raise LifeStageError('Choose a range of up to ten years ending today or earlier.')
        if not self.client.connected:
            raise LifeStageError('Connect to LifeStage before syncing.')
        if not self.lock.acquire(blocking=False):
            raise LifeStageError('A LifeStage operation is already running.')
        with self.state_lock:
            self.job={'running':True,'message':'Fetching accounts…','error':None}
        self.worker=threading.Thread(target=self._sync,args=(first,last),daemon=True)
        self.worker.start()
        return {'started':True}

    def _sync(self, first, last):
        try:
            owner=self.meta().get('owner_hash')
            if owner and owner!=self.client.owner_hash:
                self.client.forget()
                raise Reauthenticate('The saved session belongs to a different dataset. Reconnect to LifeStage.')
            accounts=[account_record(r) for r in self.client.records('/apiv2/accounts')]
            if len({a['uid'] for a in accounts})!=len(accounts):
                raise LifeStageError('LifeStage returned duplicate account IDs.')
            # The validated accounts endpoint is a full inventory, unlike the
            # date-limited transactions endpoint. Deleted tombstones are not
            # live accounts; closed accounts still returned by LifeStage are.
            accounts=[a for a in accounts if not a['raw'].get('deleted') and not is_tax_placeholder(a)]
            live_ids={a['uid'] for a in accounts}
            # Refresh previously imported history as well as the requested
            # window, so old transactions recategorised at source are updated.
            with closing(self.connect()) as con:
                earliest,latest=con.execute('SELECT min(day),max(day) FROM mh_transactions').fetchone()
            previous=self.meta().get('last_range') or {}
            if earliest:
                first=min(first,date.fromisoformat(earliest))
            if latest:
                last=max(last,min(today(),date.fromisoformat(latest)))
            if previous.get('start'):
                first=min(first,date.fromisoformat(previous['start']))
            if previous.get('end'):
                last=max(last,min(today(),date.fromisoformat(previous['end'])))
            transactions={}
            cursor=first
            while cursor<=last:
                until=min(last,cursor+timedelta(days=30))
                with self.state_lock:
                    self.job['message']=f'Fetching transactions: {cursor} to {until}…'
                rows=self.client.records('/apiV2/transactions',{'startDate':cursor.isoformat(),'endDate':until.isoformat()})
                for row in rows:
                    t=transaction_record(row)
                    # Never discard a provider row because its effective date
                    # differs from the statement date used by the endpoint.
                    transactions[t['uid']]=t
                if until==last:
                    break
                cursor=until  # overlap boundaries, then deduplicate by provider ID
            with self.state_lock:
                self.job['message']='Refreshing category catalogue…'
            catalogue=self.catalogue_refresh(self.client,self.meta().get('category_catalogue',{}))
            catalogue['last_sync']=stamp()
            self.client.save()
            with closing(self.connect()) as con, con:
                con.execute('BEGIN IMMEDIATE')
                old={r[0] for r in con.execute('SELECT uid FROM mh_transactions')}
                stale_ids={r[0] for r in con.execute('SELECT uid FROM mh_accounts')}-live_ids
                # Prune the source inventory and release its mappings in the
                # same transaction as the validated pull. Never delete ledger
                # accounts, snapshots or historical transactions.
                con.executemany('DELETE FROM mh_mapping WHERE uid=?', ((uid,) for uid in stale_ids))
                con.executemany('DELETE FROM mh_accounts WHERE uid=?', ((uid,) for uid in stale_ids))
                insert_records(con,accounts,transactions.values())
                set_meta(con,'category_catalogue',catalogue)
                set_meta(con,'last_sync',stamp())
                set_meta(con,'last_range',{'start':first.isoformat(),'end':last.isoformat()})
                set_meta(con,'owner_hash',self.client.owner_hash)
            added=len(set(transactions)-old)
            removed=f' {len(stale_ids)} removed source accounts purged.' if stale_ids else ''
            category_warning=' Some category reference data could not be refreshed; see category mappings.' if catalogue.get('errors') else ''
            with self.state_lock:
                self.job={'running':False,'message':f'Sync complete. {added} new transactions, {len(transactions)-added} refreshed.{removed}{category_warning}','error':None}
        except Reauthenticate as exc:
            self.client.forget()
            self.auth_feedback={'state':'error','message':'LifeStage session expired. Reconnect to continue syncing.'}
            with self.state_lock:
                self.job={'running':False,'message':'Reconnect to continue syncing.','error':str(exc)}
        except Exception as exc:
            # Provider bodies and credentials never enter logs or status messages.
            message=str(exc) if isinstance(exc,LifeStageError) else 'Sync failed. Check storage and connectivity, then try again.'
            with self.state_lock:
                self.job={'running':False,'message':'Sync did not complete.','error':message}
        finally:
            self.next_background=time.time()+86400
            self.lock.release()

    def background_loop(self):
        while not self.stop.wait(30):
            if time.time()<self.next_background:
                continue
            self.next_background=time.time()+86400
            meta=self.meta()
            if not meta.get('background') or not self.client.connected:
                continue
            try:
                end=today()
                start=date.fromisoformat(meta['last_sync'][:10])-timedelta(days=7) if meta.get('last_sync') else end-timedelta(days=90)
                self.start_sync(min(start,end).isoformat(),end.isoformat())
            except (LifeStageError,ValueError):
                pass

    def prefill_income(self, state, snapshot):
        """Suggest net income from explicitly mapped, posted GBP credits only."""
        from model import previous_snapshot
        previous=previous_snapshot(state,snapshot)
        rules=state.get('income_category_rules',{})
        if not previous or not rules:
            return
        first=(date.fromisoformat(previous['date'])+timedelta(days=1)).isoformat()
        last=snapshot['date']
        with closing(self.connect()) as con:
            con.execute('BEGIN')
            meta={r[0]:json.loads(r[1]) for r in con.execute('SELECT key,body FROM mh_meta')}
            coverage=meta.get('last_range') or {}
            details={'period_start':first,'period_end':last,'last_sync':meta.get('last_sync'),
                     'counts':{},'warnings':[]}
            snapshot['lifestage_income']=details
            if (not coverage.get('start') or not coverage.get('end')
                    or coverage['start']>first or coverage['end']<last
                    or not meta.get('last_sync') or meta['last_sync'][:10]<last):
                details['warnings'].append('Sync LifeStage through the snapshot date before relying on income figures. No income was prefilled.')
                return
            rows=con.execute('SELECT t.body,a.body FROM mh_transactions t JOIN mh_accounts a ON t.account_uid=a.uid WHERE t.day BETWEEN ? AND ?', (first,last)).fetchall()
        totals={name:Decimal(0) for name in rules}
        counts={name:0 for name in rules}
        skipped=0
        for tx_body,account_body in rows:
            tx=json.loads(tx_body)
            account=json.loads(account_body)
            raw=tx.get('raw',{})
            if (account.get('type')!='cash' or tx.get('deleted') or tx.get('currency')!='GBP'
                    or tx.get('status','').lower()!='posted' or Decimal(tx['amount'])<=0):
                continue
            category=str(raw.get('categoryId',''))
            description=' '.join(str(raw.get(k) or '') for k in ('description','cleanDescription','merchantName')).casefold()
            matches=[name for name,rule in rules.items()
                     if category in rule['category_ids'] and rule.get('description','').casefold() in description]
            if not matches:
                continue
            if len(matches)!=1 or raw.get('splits') or raw.get('duplicatesUids'):
                skipped+=1
                continue
            name=matches[0]
            totals[name]+=Decimal(tx['amount'])
            counts[name]+=1
        for name,count in counts.items():
            if count and snapshot['income'].get(name) in (None,''):
                snapshot['income'][name]=format(totals[name],'.2f')
                details['counts'][name]=count
        if skipped:
            details['warnings'].append(f'{skipped} ambiguous, duplicate-linked or split credit(s) require manual review.')
        details['warnings'].append('Review suggested income and add any missing receipts. An unmatched source remains blank, not zero.')

    def prefill_mortgage_interest(self, state, snapshot):
        """Total explicitly mapped outgoing payments, not transfers into the mortgage."""
        from model import previous_snapshot, mortgage_interest_from_payments
        category=state.get('mortgage_payment_category')
        previous=previous_snapshot(state,snapshot)
        if not category or not previous:
            return
        first=(date.fromisoformat(previous['date'])+timedelta(days=1)).isoformat()
        last=snapshot['date']
        details={'category_id':category,'period_start':first,'period_end':last,
                 'count':0,'warnings':[],'auto':True}
        snapshot['lifestage_mortgage']=details
        with closing(self.connect()) as con:
            con.execute('BEGIN')
            meta={r[0]:json.loads(r[1]) for r in con.execute('SELECT key,body FROM mh_meta')}
            coverage=meta.get('last_range') or {}
            if (not coverage.get('start') or not coverage.get('end')
                    or coverage['start']>first or coverage['end']<last
                    or not meta.get('last_sync') or meta['last_sync'][:10]<last):
                details['warnings'].append('Sync LifeStage through the snapshot date before calculating mortgage interest.')
                return
            rows=con.execute('SELECT t.body,a.body FROM mh_transactions t JOIN mh_accounts a ON t.account_uid=a.uid WHERE t.day BETWEEN ? AND ?', (first,last)).fetchall()
        payments=Decimal(0)
        ambiguous=0
        for tx_body,account_body in rows:
            tx=json.loads(tx_body)
            account=json.loads(account_body)
            raw=tx.get('raw',{})
            if str(raw.get('categoryId',''))!=category or tx.get('deleted'):
                continue
            if account.get('type')!='cash' or Decimal(tx['amount'])>=0:
                continue
            if (tx.get('currency')!='GBP' or tx.get('status','').lower()!='posted'
                    or raw.get('splits') or raw.get('duplicatesUids')):
                ambiguous+=1
                continue
            payments-=Decimal(tx['amount'])
            details['count']+=1
        if ambiguous:
            details['warnings'].append('Some mortgage payments are pending, split, duplicated or non-GBP. Review manually.')
            return
        if not details['count']:
            details['warnings'].append('No matching posted mortgage payments found. Check the category or enter payments manually.')
            return
        details['payments']=format(payments,'.2f')
        result=mortgage_interest_from_payments(state,snapshot,payments)
        if result is not None and snapshot.get('mortgage_interest') in (None,''):
            snapshot['mortgage_interest']=format(result,'.2f')

    def prefill_balances(self, snapshot):
        """Use cached current-day mapped balances, never future data for past dates."""
        if snapshot['date'] != today().isoformat():
            return 0
        applied=0
        fetched=str(self.meta().get('last_sync') or 'unknown')[:10]
        for source in self.accounts():
            mapping=source['mapping']
            if not mapping or source['closed'] or source['currency']!='GBP' or source['balance'] is None or source['type']=='properties':
                continue
            aid=mapping['account_id']
            if aid not in snapshot['balances']:
                continue
            balance=snapshot['balances'][aid]
            if balance.get('amount') not in (None,'') or balance.get('confirmed'):
                continue
            balance['amount']=format(Decimal(source['balance'])*mapping['multiplier'],'f')
            balance['confirmed']=False
            balance['source_note']='LifeStage balance dated '+(source['balance_date'] or 'unknown')+'; fetched '+fetched
            applied+=1
        return applied

    def fill_draft(self, state):
        from model import new_snapshot
        day=today().isoformat()
        if any(s['date']==day for s in state['snapshots']):
            raise LifeStageError('A snapshot already exists for today. Open it in History rather than creating a duplicate.')
        snapshot=new_snapshot(state,day)
        if not self.prefill_balances(snapshot):
            raise LifeStageError('Map at least one open GBP account with a balance to an active Money Locations account first.')
        snapshot['notes']='Balances imported from LifeStage. Review source dates and confirm each balance. Income and flows still need completing.'
        state['snapshots'].append(snapshot)
        return snapshot['id']


def calendar_spending(records, meta, state, first, now, selected, source_count):
    from calendar import monthrange
    catalogue=meta.get('category_catalogue',{})
    labels={c['id']:c for c in category_catalogue.entries(catalogue)}
    excluded_ids={state.get('mortgage_payment_category')} | {
        ident for rule in state.get('income_category_rules',{}).values() for ident in rule['category_ids']}
    coverage=meta.get('last_range') or {}
    last_sync=meta.get('last_sync')
    sync_day=None
    if last_sync:
        sync_day=datetime.fromisoformat(last_sync).astimezone(ZoneInfo('Europe/London')).date()
    months={}
    cursor=first
    while cursor<=now:
        end=cursor.replace(day=monthrange(cursor.year,cursor.month)[1])
        key=cursor.isoformat()[:7]
        through=min(now,end)
        covered=bool(coverage.get('start') and coverage.get('end') and sync_day
                     and coverage['start']<=cursor.isoformat() and coverage['end']>=through.isoformat()
                     and sync_day>=through)
        months[key]={'month':key,'start':cursor.isoformat(),'end':end.isoformat(),
                     'current':end>=now,'range_covered':covered,'complete':covered and end<now and sync_day>end,
                     'gross':Decimal(0),'refunds':Decimal(0),'count':0,'seen':0,
                     'excluded':{},'review':{},'groups':{},'income':Decimal(0),'income_count':0,'income_review':0}
        cursor=end+timedelta(days=1)
    # Provider IDs are unique in storage. Only collapse additional explicit
    # duplicate links when the posted records agree; never guess from merchants.
    by_uid={row[0]['uid']:row for row in records if not row[0].get('deleted')}
    links={}
    for uid,row in by_uid.items():
        tx=row[0]
        raw_links=tx.get('raw',{}).get('duplicatesUids') or []
        if isinstance(raw_links,list):
            for other in raw_links:
                other=str(other)
                if other in by_uid and other!=uid:
                    links.setdefault(uid,set()).add(other)
                    links.setdefault(other,set()).add(uid)
    duplicate_skip=set()
    duplicate_review=set()
    visited=set()
    for uid in links:
        if uid in visited:
            continue
        stack=[uid]
        component=set()
        while stack:
            x=stack.pop()
            if x in component:
                continue
            component.add(x)
            stack.extend(links.get(x,()))
        visited.update(component)
        posted=sorted(x for x in component if by_uid[x][0].get('status','').lower()=='posted')
        if len(posted)>1:
            signatures={(by_uid[x][0]['date'],Decimal(by_uid[x][0]['amount']),by_uid[x][0]['currency'],by_uid[x][0].get('category')) for x in posted}
            if len(signatures)==1 and not any(by_uid[x][0].get('raw',{}).get('splits') for x in posted):
                duplicate_skip.update(posted[1:])
            else:
                duplicate_review.update(posted)
    chosen=selected.isoformat()[:7]
    details=[]
    for row in records:
        tx,account=row[:2]
        account_type=row[2] if len(row)>2 else None
        key=tx['date'][:7]
        if key not in months or tx['date']>now.isoformat() or tx.get('deleted'):
            continue
        m=months[key]
        m['seen']+=1
        ident=tx.get('category') or ''
        category=labels.get(ident,{})
        group=category.get('group') or 'Uncategorized / unresolved'
        name=category.get('name') or ('Unresolved category '+ident if ident else 'Uncategorized')
        group_id=category.get('group_id')
        value=Decimal(tx['amount'])
        raw=tx.get('raw',{})
        description=' '.join(str(raw.get(k) or '') for k in ('description','cleanDescription','merchantName')).casefold()
        income_matches=[name for name,rule in state.get('income_category_rules',{}).items()
                        if ident in rule['category_ids'] and rule.get('description','').casefold() in description]
        if value>0 and income_matches and tx.get('status','').lower()=='posted' and tx['uid'] not in duplicate_skip:
            if (len(income_matches)==1 and account_type=='cash' and tx.get('currency')=='GBP'
                    and tx['uid'] not in duplicate_review and not raw.get('splits')):
                m['income']+=value
                m['income_count']+=1
            else:
                m['income_review']+=1
        reason=None
        review=None
        include=False
        if tx.get('status','').lower()!='posted':
            reason='Not posted'
        elif tx['uid'] in duplicate_skip:
            reason='Duplicate'
        elif ident in excluded_ids or group_id in ('9','13') or group.casefold() in ('income','transfers') or (group_id=='15' and name.casefold()=='mortgages'):
            reason='Income or transfer'
        elif tx['uid'] in duplicate_review:
            review='Conflicting linked duplicates'
        elif tx.get('currency')!='GBP':
            review='Non-GBP transaction'
        elif tx.get('raw',{}).get('splits'):
            review='Split transaction'
        elif value==0:
            reason='Zero amount'
        else:
            unknown=not category or ident=='1' or not group_id
            if unknown:
                review='Uncategorized / unresolved'
            include=value<0 or (value>0 and not unknown)
        if reason:
            m['excluded'][reason]=m['excluded'].get(reason,0)+1
        if review:
            m['review'][review]=m['review'].get(review,0)+1
        if include:
            m['count']+=1
            if value<0:
                m['gross']-=value
            else:
                m['refunds']+=value
            g=m['groups'].setdefault(group,{'net':Decimal(0),'count':0,'categories':{}})
            g['net']-=value
            g['count']+=1
            c=g['categories'].setdefault(ident,{'id':ident,'name':name,'net':Decimal(0),'count':0})
            c['net']-=value
            c['count']+=1
        if key==chosen and (include or review):
            details.append({'date':tx['date'],'description':tx.get('description'),'account':account,
                            'category_id':ident,'category':name,'group':group,'amount':float(value),
                            'currency':tx['currency'],'included':include,'review':review})
    def figure(m):
        return float(m['gross']-m['refunds']) if m['count'] or (m['range_covered'] and m['seen']) else None
    summaries=[]
    for m in months.values():
        summaries.append({k:v for k,v in m.items() if k not in ('groups','gross','refunds','income')} |
                         {'total':figure(m),'gross':float(m['gross']),'refunds':float(m['refunds']),
                          'income':float(m['income']) if m['income_count'] or (state.get('income_category_rules') and m['range_covered'] and m['seen'] and not m['income_review']) else None})
    picked=months[chosen]
    groups=[{'name':name,'net':float(g['net']),'count':g['count'],
             'categories':sorted([{**c,'net':float(c['net'])} for c in g['categories'].values()],key=lambda c:-c['net'])}
            for name,g in picked['groups'].items()]
    groups.sort(key=lambda g:-g['net'])
    finished=[m for m in summaries if not m['current']]
    def average(n):
        rows=finished[-n:]
        if len(rows)!=n or any(not m['complete'] or m['total'] is None for m in rows):
            return None
        return round(sum(m['total'] for m in rows)/n,2)
    annualised=average(12)
    if annualised is None:
        valid=[]
        for m in reversed(finished):
            if not m['complete'] or m['total'] is None:
                break
            valid.append(m['total'])
            if len(valid)==12:
                break
        annualised=round(sum(valid)/len(valid)*12,2) if valid else None
        annual_months=len(valid)
    else:
        annualised=round(annualised*12,2)
        annual_months=12
    return {'start':first.isoformat(),'selected':chosen,'months':summaries,
            'groups':groups,'transactions':details,'last_sync':last_sync,'coverage':coverage,
            'source_count':source_count,'category_errors':catalogue.get('errors',{}),
            'income_sources':list(state.get('income_category_rules',{})),
            'averages':{str(n):average(n) for n in (3,6,12)},
            'annualised':annualised,'annual_months':annual_months}


def annual_summary(reports, spending, now):
    """Aggregate finalised snapshot flows by overlapping calendar days.
    Only boundary-crossing intervals are estimated; no extrapolation beyond snapshots.
    """
    first=min([now.year]+[int(r['date'][:4]) for r in reports]+[int(m['month'][:4]) for m in spending['months']])
    years={}
    for year in range(first,now.year+1):
        years[year]={'year':year,'current':year==now.year,'savings':Decimal(0),
                     'net_return':Decimal(0),'snapshot_days':0,'snapshot_start':None,'snapshot_end':None,
                     'estimated_boundary':False,'legacy':False,'income':None,'spending':None,
                     'transaction_start':None,'transaction_end':None,'months_count':0,'transaction_covered':False,
                     'transaction_review':0,'income_review':0}
    for r in reports:
        if not r.get('previous_date') or r.get('savings') is None or r.get('net_return') is None:
            continue
        start=date.fromisoformat(r['previous_date'])+timedelta(days=1)
        end=date.fromisoformat(r['date'])
        days=(end-start).days+1
        if days<=0:
            continue
        for year in range(start.year,min(end.year,now.year)+1):
            if year not in years:
                continue
            lo=max(start,date(year,1,1))
            hi=min(end,date(year,12,31),now)
            if hi<lo:
                continue
            n=(hi-lo).days+1
            row=years[year]
            row['snapshot_days']+=n
            row['snapshot_start']=min(row['snapshot_start'] or lo.isoformat(),lo.isoformat())
            row['snapshot_end']=max(row['snapshot_end'] or hi.isoformat(),hi.isoformat())
            row['estimated_boundary']|=n!=days
            row['legacy']|=bool(r.get('legacy'))
            for key in ('savings','net_return'):
                row[key]+=Decimal(str(r[key]))*Decimal(n)/Decimal(days)
    for year,row in years.items():
        ms=[m for m in spending['months'] if int(m['month'][:4])==year]
        if ms:
            row['transaction_start']=ms[0]['start']
            row['transaction_end']=min(ms[-1]['end'],now.isoformat(),spending.get('coverage',{}).get('end') or now.isoformat())
            row['months_count']=len(ms)
            row['transaction_covered']=all(m['range_covered'] and (m['current'] or m['complete']) for m in ms)
            row['transaction_review']=sum(sum(m['review'].values()) for m in ms)
            row['income_review']=sum(m.get('income_review',0) for m in ms)
            for key,source in (('income','income'),('spending','total')):
                vals=[m[source] for m in ms if m.get(source) is not None]
                if vals:
                    row[key]=round(sum(vals),2)
                row[key+'_months']=len(vals)
        for key in ('savings','net_return'):
            row[key]=float(row[key].quantize(Decimal('.01'))) if row['snapshot_days'] else None
        row['snapshot_full_year']=row['snapshot_start']==f'{year}-01-01' and row['snapshot_end']==f'{year}-12-31' and not row['current']
        row['transaction_full_year']=bool(ms and not row['current'] and row['transaction_covered'] and row['transaction_start']==f'{year}-01-01' and len(ms)==12)
    return {'years':list(reversed(list(years.values()))),'last_sync':spending.get('last_sync'),
            'income_sources':spending.get('income_sources',[]),'category_errors':spending.get('category_errors',{}),
            'source_count':spending.get('source_count',0)}
