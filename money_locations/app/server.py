"""Dependency-free, password-protected web service with transactional local persistence."""
from copy import deepcopy
from contextlib import closing
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import csv
import hashlib
import hmac
from http.cookies import SimpleCookie
import secrets
import threading
import time
import io
import json
import mimetypes
import os
from pathlib import Path
import sqlite3
import uuid
from urllib.parse import urlsplit, parse_qs

from model import blank_state, validate_state, new_snapshot, problems, report, all_reports, money, previous_snapshot

from onedrive import OneDrive
from moneyhub import Moneyhub, init_schema, export_data, restore_data, validate_export
from cloudflare_access import CloudflareAccess, AccessDenied
from trading212 import Trading212

ROOT = Path(__file__).parent
MAX_BODY = 100 * 1024 * 1024
MAX_LOGIN_BODY = 1024


class Conflict(Exception):
    pass


class Store:
    def __init__(self, path):
        self.path = str(path)
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as con, con:
            con.execute('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, body TEXT NOT NULL)')
            con.execute('CREATE TABLE IF NOT EXISTS backups (id INTEGER PRIMARY KEY, created TEXT, reason TEXT, revision INTEGER, body TEXT)')
            con.execute('INSERT OR IGNORE INTO state VALUES (1, 0, ?)', (json.dumps(blank_state()),))
            init_schema(con)

    def connect(self):
        return sqlite3.connect(self.path, timeout=30)

    def read(self):
        with closing(self.connect()) as con, con:
            revision, body = con.execute('SELECT revision, body FROM state WHERE id=1').fetchone()
        return revision, json.loads(body)

    def has_provider_data(self):
        with closing(self.connect()) as con:
            return bool(con.execute('SELECT 1 FROM mh_accounts UNION ALL SELECT 1 FROM mh_transactions LIMIT 1').fetchone())

    def export(self):
        with closing(self.connect()) as con:
            con.execute('BEGIN')
            state=json.loads(con.execute('SELECT body FROM state WHERE id=1').fetchone()[0])
            provider=export_data(con)
            if provider['accounts'] or provider['transactions'] or provider['mappings'] or provider['meta']:
                state['moneyhub']=provider
            return state

    def mutate(self, revision, reason, change):
        with closing(self.connect()) as con, con:
            con.execute('BEGIN IMMEDIATE')
            current, body = con.execute('SELECT revision, body FROM state WHERE id=1').fetchone()
            if revision != current:
                raise Conflict('This record changed in another tab. Reload before saving; your unsaved form is still visible.')
            state = json.loads(body)
            output = change(state)
            validate_state(state)
            provider=state.pop('moneyhub',None)
            if provider is not None:
                validate_export(provider,state)
                backup_body=json.loads(body)
                backup_body['moneyhub']=export_data(con)
                body=json.dumps(backup_body,allow_nan=False)
                restore_data(con,provider,state)
            # Legacy snapshot-only imports preserve source records but remove
            # mappings whose local accounts no longer exist.
            ids={a['id'] for a in state['accounts']}
            for (uid,aid) in con.execute('SELECT uid,account_id FROM mh_mapping').fetchall():
                if aid not in ids:
                    con.execute('DELETE FROM mh_mapping WHERE uid=?',(uid,))
            con.execute('INSERT INTO backups(created,reason,revision,body) VALUES(?,?,?,?)',
                        (datetime.now(timezone.utc).isoformat(), reason, current, body))
            # Keep substantial checkpoints independently of frequent draft saves.
            for clause, limit in [("reason = 'draft'", 10), ("reason != 'draft'", 40)]:
                con.execute(f'DELETE FROM backups WHERE {clause} AND id NOT IN (SELECT id FROM backups WHERE {clause} ORDER BY id DESC LIMIT ?)', (limit,))
            con.execute('UPDATE state SET revision=?,body=? WHERE id=1', (current+1, json.dumps(state,allow_nan=False)))
        return current+1, output

    def backups(self):
        with closing(self.connect()) as con, con:
            return [dict(zip(('id','created','reason','revision'), r)) for r in con.execute('SELECT id,created,reason,revision FROM backups ORDER BY id DESC')]

    def backup(self, backup_id):
        with closing(self.connect()) as con, con:
            row = con.execute('SELECT body FROM backups WHERE id=?', (backup_id,)).fetchone()
        if not row:
            raise ValueError('Backup not found.')
        return json.loads(row[0])


def apply_action(state, action, data):
    if action == 'new':
        s = new_snapshot(state, data['date'])
        if any(v['date']==s['date'] for v in state['snapshots']):
            raise ValueError('A snapshot already exists on this date. Open it in History.')
        state['snapshots'].append(s)
        return s['id']
    if action == 'snapshot':
        s = deepcopy(data['snapshot'])
        prior = next((v for v in state['snapshots'] if v['id']==s['id']), None)
        if not prior:
            raise ValueError('Snapshot not found.')
        if (prior.get('trading212') or prior.get('lifestage_income') or prior.get('lifestage_mortgage')) and s['date'] != prior['date']:
            raise ValueError('Discard and recreate an imported snapshot to change its date.')
        # Preserve the account checklist captured when this snapshot was created.
        s['required_accounts'] = prior['required_accounts']
        if prior['status']=='final' and s['status']!='final':
            raise ValueError('Use Reopen as draft so later periods are reopened safely as well.')
        if prior['status']=='final' and s['date']!=prior['date']:
            raise ValueError('Reopen this snapshot before changing its date.')
        if any(v['id']!=s['id'] and v['date']==s['date'] for v in state['snapshots']):
            raise ValueError('A snapshot already exists on this date.')
        if s['status']=='final' and prior['status']!='final':
            baseline = previous_snapshot(state, s)
            earlier_drafts = [v for v in state['snapshots']
                              if v['id']!=s['id'] and v['status']=='draft' and v['date']<s['date']
                              and (not baseline or v['date']>baseline['date'])]
            if earlier_drafts:
                raise ValueError('An earlier draft snapshot exists in this period. Finalise or discard it first.')
            later = [v for v in state['snapshots'] if v['id']!=s['id'] and v['status']=='final' and v['date']>s['date']]
            if later:
                raise ValueError('A later final snapshot exists. Reopen that snapshot first so affected periods can be reviewed.')
        state['snapshots'] = [s if v['id']==s['id'] else v for v in state['snapshots']]
        validate_state(state)
        if s['status']=='final':
            issues = problems(state,s)
            if issues:
                raise ValueError(' '.join(issues))
        return s['id']
    if action == 'reopen_snapshot':
        target = next((v for v in state['snapshots'] if v['id']==data['id']), None)
        if not target or target['status']!='final':
            raise ValueError('Only final snapshots can be reopened.')
        affected = [v for v in state['snapshots'] if v['status']=='final' and v['date']>=target['date']]
        for snapshot in affected:
            snapshot['status'] = 'draft'
        return len(affected)
    if action == 'delete_draft':
        s = next((v for v in state['snapshots'] if v['id']==data['id']), None)
        if not s or s['status']!='draft':
            raise ValueError('Only drafts can be deleted.')
        state['snapshots'].remove(s)
    elif action == 'account':
        a = deepcopy(data['account'])
        existing = next((v for v in state['accounts'] if v['id']==a.get('id')), None)
        if existing:
            used = any(a['id'] in s['balances'] for s in state['snapshots'])
            if used and any(a.get(k)!=existing.get(k) for k in ('type','wrapper','access')):
                raise ValueError('Classification is locked once an account has history. Create a new account for a different classification.')
            existing.update(a)
        else:
            a['id'] = uuid.uuid4().hex
            state['accounts'].append(a)
        return a['id']
    elif action == 'valuation':
        if data.get('value') in (None, ''):
            raise ValueError('Enter a home valuation.')
        v = {'date':data['date'], 'value':str(money(data['value'])), 'notes':data.get('notes','')}
        state['valuations'] = [x for x in state['valuations'] if x['date']!=v['date']] + [v]
    elif action == 'income_source':
        name = str(data['name']).strip()
        if not name or len(name)>100:
            raise ValueError('Enter a source name up to 100 characters.')
        if name not in state['income_sources']:
            state['income_sources'].append(name)
    elif action == 'income_category_rules':
        state['income_category_rules'] = deepcopy(data['rules'])
        if 'mortgage_payment_category' in data:
            state['mortgage_payment_category'] = data['mortgage_payment_category']
    elif action == 'remove_income_source':
        name = str(data['name']).strip()
        if name not in state['income_sources']:
            raise ValueError('Income source not found.')
        state['income_sources'].remove(name)
        state.get('income_category_rules', {}).pop(name, None)
        # Retain recorded history, but remove empty placeholders from old drafts.
        for snapshot in state['snapshots']:
            value = snapshot.get('income', {}).get(name)
            if value in (None, '') or (snapshot['status'] == 'draft' and money(value) == 0):
                snapshot.get('income', {}).pop(name, None)
    elif action == 'import':
        imported = data['state']
        validate_state(imported)
        if state['snapshots'] and data.get('confirm') != 'RESTORE':
            raise ValueError('Type RESTORE to replace current data. A backup is retained.')
        state.clear()
        state.update(imported)
    else:
        raise ValueError('Unknown action.')


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def log_message(self, *_):
        pass  # Do not log financial payloads or identifying paths.

    def ingress(self):
        # The standalone server never treats proxy headers as ingress proof.
        return not self.server.local and not self.server.direct and self.client_address[0] == '172.30.32.2'

    def cloudflare_mode(self):
        return self.server.direct and not self.server.local and self.server.access.enabled

    def authenticated(self):
        # Home Assistant already authenticated the trusted ingress connection.
        if self.ingress() or (self.server.local and not self.server.password_hash):
            return True
        if self.cloudflare_mode():
            try:
                self.server.access.verify(self.headers.get('Cf-Access-Jwt-Assertion'))
                return True
            except AccessDenied:
                return False
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get('Cookie', ''))
            token = cookie['money_session'].value
        except (KeyError, ValueError):
            return False
        with self.server.auth_lock:
            expiry = self.server.sessions.get(token, 0)
            return expiry > time.time()

    def session_cookie(self, token, age):
        # Only the actual ingress proxy may supply the cookie path.
        path = self.headers.get('X-Ingress-Path', '/') if self.client_address[0] == '172.30.32.2' else '/'
        if not path.startswith('/') or any(c in path for c in ';\r\n'):
            path = '/'
        path = path.rstrip('/') + '/'
        return f'money_session={token}; Path={path}; HttpOnly; SameSite=Strict; Max-Age={age}'

    def allowed(self):
        expected = '127.0.0.1' if self.server.local else '172.30.32.2'
        return self.server.direct or self.client_address[0] == expected

    def reply(self, status, payload, content_type='application/json', attachment=None, cookie=None):
        if content_type=='application/json':
            payload = json.dumps(payload, allow_nan=False).encode()
        elif isinstance(payload,str):
            payload = payload.encode()
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(payload)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','same-origin')
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'")
        if cookie:
            self.send_header('Set-Cookie', cookie)
        if attachment:
            self.send_header('Content-Disposition', 'attachment; filename="'+attachment+'"')
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/health':
            self.reply(200, {'status':'ok'})
            return
        if not self.allowed():
            self.reply(403, {'error':'Access through Home Assistant is required.'})
            return
        # Verify signed identity even for HTML, JS and the status endpoint.
        # Password sessions and forged identity headers cannot bypass Access.
        if self.cloudflare_mode() and not self.authenticated():
            message = 'Sign in through Cloudflare with Google to open Money Locations.'
            if path.startswith('/api/'):
                self.reply(401, {'error': message})
            else:
                self.reply(401, message, 'text/plain; charset=utf-8')
            return
        try:
            if path == '/api/auth/status':
                provider = 'ingress' if self.ingress() else 'cloudflare' if self.cloudflare_mode() else 'password'
                self.reply(200, {'authenticated': self.authenticated(),
                                 'configured': bool(self.server.password_hash) or self.server.local or self.server.access.enabled or self.ingress(),
                                 'provider': provider})
                return
            if path in ('/','/index.html','/app.js','/style.css','/icon.png','/moneyhub.js','/documents.js'):
                name='index.html' if path=='/' else path[1:]
                self.reply(200,(ROOT/'static'/name).read_bytes(), mimetypes.guess_type(name)[0] or 'text/plain')
                return
            if path.startswith('/api/') and not self.authenticated():
                self.reply(401, {'error': 'Please log in to access your financial data.'})
                return
            if path == '/api/documents/status':
                self.reply(200, self.server.drive.status())
                return
            if path=='/api/moneyhub/status':
                self.reply(200,self.server.moneyhub.status())
                return
            if path=='/api/moneyhub/accounts':
                self.reply(200,self.server.moneyhub.accounts())
                return
            if path=='/api/moneyhub/categories':
                self.reply(200,self.server.moneyhub.categories())
                return
            if path=='/api/annual':
                _,state=self.server.store.read()
                self.reply(200,self.server.moneyhub.annual_overview(state))
                return
            if path=='/api/moneyhub/spending':
                query=parse_qs(urlsplit(self.path).query)
                self.reply(200,self.server.moneyhub.spending(query.get('month',[None])[0]))
                return
            if path=='/api/moneyhub/transactions':
                query=parse_qs(urlsplit(self.path).query)
                self.reply(200,self.server.moneyhub.transactions(query.get('q',[''])[0],query.get('account',[''])[0],query.get('offset',[0])[0]))
                return
            if path=='/api/backups':
                self.reply(200,self.server.store.backups())
                return
            if path=='/api/backup':
                bid=int(parse_qs(urlsplit(self.path).query)['id'][0])
                self.reply(200,self.server.store.backup(bid),attachment='money-locations-backup.json')
                return
            if path not in ('/api/state','/api/export','/api/csv'):
                self.reply(404,{'error':'Not found.'})
                return
            revision,state = self.server.store.read()
            if path=='/api/state':
                self.reply(200, {'revision':revision,'state':state,'reports':all_reports(state),'has_imported_data':self.server.store.has_provider_data()})
            elif path=='/api/export':
                self.reply(200,self.server.store.export(),attachment='money-locations.json')
            else:
                output=io.StringIO()
                writer=csv.writer(output)
                writer.writerow(['Date','Status','Account','Type','Wrapper','Balance','Contribution','Withdrawal','Relief or bonus','Interest','Capital adjustment'])
                accounts={a['id']:a for a in state['accounts']}
                def safe(v):
                    return "'"+v if isinstance(v,str) and v.startswith(('=','+','-','@','\t','\r')) else v
                for s in sorted(state['snapshots'],key=lambda s:s['date']):
                    for aid,b in s['balances'].items():
                        a=accounts[aid]
                        text_fields=[safe(v) for v in (s['date'],s['status'],a['name'],a['type'],a.get('wrapper','None'))]
                        values=[float(money(b[f])) if b.get(f) not in (None,'') else '' for f in ('amount','contribution','withdrawal','relief','interest','capital')]
                        writer.writerow(text_fields+values)
                self.reply(200,output.getvalue(),'text/csv; charset=utf-8',attachment='money-locations-balances.csv')
        except (ValueError, KeyError, TypeError):
            self.reply(400,{'error':'Invalid request.'})

    def do_POST(self):
        if not self.allowed() or self.headers.get('X-Money-Request')!='1':
            self.reply(403,{'error':'Access through the app is required.'})
            return
        try:
            path=urlsplit(self.path).path
            is_login = path == '/api/auth/login'
            if self.cloudflare_mode() and not self.authenticated():
                self.reply(401, {'error': 'Sign in through Cloudflare with Google to open Money Locations.'})
                return
            if not is_login and not self.authenticated():
                self.reply(401, {'error': 'Please log in to access your financial data.'})
                return
            size=int(self.headers.get('Content-Length','0'))
            limit = 8192 if path.startswith(('/api/moneyhub/', '/api/documents/')) else MAX_LOGIN_BODY if is_login else MAX_BODY
            if not 0<size<=limit:
                raise ValueError('Login request is too large.' if is_login else 'Upload must be between 1 byte and 100 MB.')
            data=json.loads(self.rfile.read(size),parse_constant=lambda _: (_ for _ in ()).throw(ValueError('Invalid number.')))
            if path.startswith('/api/documents/'):
                operation = path.removeprefix('/api/documents/')
                drive = self.server.drive
                result = drive.documents(data.get('category')) if operation == 'list' else drive.action(operation)
                self.reply(200, result)
                return
            if is_login:
                if self.cloudflare_mode() or self.ingress():
                    self.reply(403, {'error': 'Sign-in is managed by Cloudflare or Home Assistant.'})
                    return
                if not self.server.password_hash:
                    self.reply(403, {'error': 'Set web_password in the add-on configuration, then restart.'})
                    return
                key = self.client_address[0]
                now = time.time()
                with self.server.auth_lock:
                    count, until = self.server.failures.get(key, (0, 0))
                if until > now:
                    self.reply(429, {'error': 'Too many login attempts. Try again in one minute.'})
                    return
                supplied = str(data.get('password', ''))
                digest = hashlib.pbkdf2_hmac('sha256', supplied.encode(), self.server.salt, 200000)
                ok = hmac.compare_digest(digest, self.server.password_hash)
                token = None
                with self.server.auth_lock:
                    if not ok:
                        count = count + 1 if until > now - 60 else 1
                        self.server.failures[key] = (count, now + 60 if count >= 5 else now)
                    else:
                        self.server.failures.pop(key, None)
                        self.server.sessions = {k: v for k, v in self.server.sessions.items() if v > now}
                        token = secrets.token_urlsafe(32)
                        self.server.sessions[token] = now + 12 * 3600
                if not ok:
                    self.reply(401, {'error': 'Incorrect password.'})
                    return
                self.reply(200, {'ok': True}, cookie=self.session_cookie(token, 12 * 3600))
                return
            if path == '/api/auth/logout':
                if self.cloudflare_mode():
                    self.reply(403, {'error': 'Sign out through Cloudflare Access instead.'})
                    return
                if self.ingress():
                    self.reply(200, {'ok': True})
                    return
                cookie = SimpleCookie(self.headers.get('Cookie', ''))
                with self.server.auth_lock:
                    if 'money_session' in cookie:
                        self.server.sessions.pop(cookie['money_session'].value, None)
                self.reply(200, {'ok': True}, cookie=self.session_cookie('', 0))
                return
            if path.startswith('/api/moneyhub/'):
                hub=self.server.moneyhub
                operation=path.rsplit('/',1)[-1]
                if operation=='login':
                    result=hub.authenticate(data)
                elif operation=='verify':
                    result=hub.authenticate(data,verify=True)
                elif operation=='disconnect':
                    hub.disconnect(); result={'ok':True}
                elif operation=='sync':
                    result=hub.start_sync(data.get('start'),data.get('end'))
                elif operation=='settings':
                    hub.settings(data.get('background')); result={'ok':True}
                elif operation=='map':
                    hub.map_account(data.get('uid'),data.get('account_id'),data.get('multiplier',1)); result={'ok':True}
                elif operation=='draft':
                    from moneyhub import today
                    current, source_state = self.server.store.read()
                    if current != data['revision']:
                        raise Conflict('Reload before starting a snapshot.')
                    results = self.server.trading212.fetch(source_state, today().isoformat())
                    def imported_draft(state):
                        sid = hub.fill_draft(state)
                        snapshot = next(s for s in state['snapshots'] if s['id'] == sid)
                        hub.prefill_income(state, snapshot)
                        hub.prefill_mortgage_interest(state, snapshot)
                        self.server.trading212.apply(snapshot, results)
                        return sid
                    revision,result_id=self.server.store.mutate(data['revision'],'moneyhub_draft',imported_draft)
                    result={'revision':revision,'result':result_id}
                else:
                    self.reply(404,{'error':'Not found.'});return
                self.reply(200,result)
                return
            if path=='/api/preview':
                _,state=self.server.store.read()
                s=data['snapshot']
                state['snapshots']=[v for v in state['snapshots'] if v['id']!=s['id']]+[s]
                validate_state(state)
                self.reply(200,report(state,s))
                return
            if path!='/api/action':
                self.reply(404,{'error':'Not found.'})
                return
            action=data['action']
            reason='draft' if action=='snapshot' and data['snapshot']['status']=='draft' else action
            if action=='import':
                if data.get('state',{}).get('moneyhub') is not None and self.server.store.has_provider_data() and data.get('confirm')!='RESTORE':
                    raise ValueError('Type RESTORE to replace existing LifeStage records. A recovery copy is retained.')
                if not self.server.moneyhub.lock.acquire(blocking=False):
                    raise Conflict('Wait for the current LifeStage operation before restoring data.')
                try:
                    revision,result=self.server.store.mutate(data['revision'],reason,lambda s:apply_action(s,action,data))
                finally:
                    self.server.moneyhub.lock.release()
            elif action == 'new':
                current, source_state = self.server.store.read()
                if current != data['revision']:
                    raise Conflict('Reload before starting a snapshot.')
                if any(s['date'] == data['date'] for s in source_state['snapshots']):
                    raise ValueError('A snapshot already exists on this date. Open it in History.')
                results = self.server.trading212.fetch(source_state, data['date'])
                def imported_new(state):
                    sid = apply_action(state, action, data)
                    snapshot = next(s for s in state['snapshots'] if s['id'] == sid)
                    self.server.moneyhub.prefill_balances(snapshot)
                    self.server.moneyhub.prefill_income(state, snapshot)
                    self.server.moneyhub.prefill_mortgage_interest(state, snapshot)
                    self.server.trading212.apply(snapshot, results)
                    return sid
                revision,result=self.server.store.mutate(data['revision'],reason,imported_new)
            else:
                revision,result=self.server.store.mutate(data['revision'],reason,lambda s:apply_action(s,action,data))
            self.reply(200,{'revision':revision,'result':result})
        except Conflict as exc:
            self.reply(409,{'error':str(exc)})
        except (ValueError,KeyError,TypeError,AttributeError) as exc:
            self.reply(400,{'error':str(exc) if isinstance(exc,ValueError) else 'Invalid data format.'})
        except Exception:
            self.reply(500,{'error':'The operation could not be saved. Your previous data is unchanged.'})


def create_server(path, host='0.0.0.0', port=8099, local=False, password='', direct=False, moneyhub=None, access=None, trading212=None, drive=None):
    server=ThreadingHTTPServer((host,port),Handler)
    server.access=access if access is not None else CloudflareAccess({})
    server.store=Store(path)
    server.drive=drive or OneDrive(path, {})
    server.moneyhub=moneyhub or Moneyhub(path)
    server.trading212=trading212 or Trading212()
    server.local=local
    server.direct=direct
    server.salt=secrets.token_bytes(32)
    server.password_hash=hashlib.pbkdf2_hmac('sha256', password.encode(), server.salt, 200000) if password else None
    server.sessions={}
    server.failures={}
    server.auth_lock=threading.Lock()
    return server


def persistent_path(data_dir, shared_dir=None):
    """Keep the authoritative ledger inside Supervisor's backed-up app /data.

    Migrate the old /share database using SQLite's online backup API, preserving
    its WAL state. Never replace an existing private database or remove the
    legacy copy. Any invalid legacy data stops startup without creating an
    empty, apparently successful replacement.
    """
    data_dir = Path(data_dir)
    if shared_dir is None:  # Local test/development mode retains its original path.
        return data_dir / 'money.sqlite'
    folder = data_dir / 'money-locations'
    target = folder / 'money.sqlite'
    if target.exists():
        return target
    shared = Path(shared_dir)
    legacy = shared / 'money.sqlite'
    if not legacy.exists():
        legacy = data_dir / 'money.sqlite'  # Very early app installations.
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not legacy.exists():
        return target  # Genuine new installation.

    temp = folder / '.migration-money.sqlite'
    if temp.exists():
        raise RuntimeError('Unfinished Money Locations migration needs inspection.')
    try:
        with closing(sqlite3.connect(f'file:{legacy}?mode=ro', uri=True)) as source, closing(sqlite3.connect(temp)) as dest:
            source.backup(dest)
            dest.commit()
            if dest.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                raise RuntimeError('Existing Money Locations database failed integrity check.')
            row = dest.execute('SELECT body FROM state WHERE id=1').fetchone()
            if row is None:
                raise RuntimeError('Existing Money Locations database has no saved state.')
            validate_state(json.loads(row[0]))
        os.chmod(temp, 0o600)
        session_source = legacy.parent / 'lifestage-session.json'
        session_dest = folder / 'lifestage-session.json'
        if session_source.is_file() and not session_dest.exists():
            session_temp = folder / '.migration-lifestage-session.json'
            if session_temp.exists():
                raise RuntimeError('Unfinished LifeStage session migration needs inspection.')
            try:
                session_temp.write_bytes(session_source.read_bytes())
                os.chmod(session_temp, 0o600)
                session_temp.replace(session_dest)
            finally:
                session_temp.unlink(missing_ok=True)
        temp.replace(target)
    finally:
        temp.unlink(missing_ok=True)
    return target


if __name__=='__main__':
    os.umask(0o077)
    local=os.environ.get('MONEY_LOCAL')=='1'
    data_dir=Path(os.environ.get('MONEY_DATA','/data'))
    options_path=data_dir/'options.json'
    options=json.loads(options_path.read_text()) if options_path.exists() else {}
    password=options.get('web_password', '')
    shared=None if local else os.environ.get('MONEY_SHARED','/share/money_locations')
    path=persistent_path(data_dir, shared)
    hub=Moneyhub(path,saved_email=options.get('lifestage_email',''),saved_password=options.get('lifestage_password',''))
    access=CloudflareAccess(options)
    t212=Trading212(options)
    server=create_server(path,drive=OneDrive(path, options),moneyhub=hub,host='127.0.0.1' if local else '0.0.0.0',port=int(os.environ.get('PORT','8099')),local=local,password=password,access=access,trading212=t212)
    if not local and (password or access.enabled):
        direct=create_server(path,drive=server.drive,port=8100,password=password,direct=True,moneyhub=server.moneyhub,access=access,trading212=t212)
        threading.Thread(target=direct.serve_forever, daemon=True).start()
    threading.Thread(target=server.moneyhub.background_loop,daemon=True).start()
    print('Money Locations ready; database: '+str(path), flush=True)
    server.serve_forever()
