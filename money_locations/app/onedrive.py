"""Read-only Microsoft Graph document catalogue. No ledger or file-content access."""
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock
from time import monotonic
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener

GRAPH = 'https://graph.microsoft.com/v1.0/me/drive/'
AUTH = 'https://login.microsoftonline.com/common/oauth2/v2.0/'
CATEGORIES = {'payslips': 'Payslips', 'pension_invoices': 'Pension invoices'}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(url, form=None, token=None):
    headers = {'Authorization': 'Bearer ' + token} if token else {}
    data = urlencode(form).encode() if form else None
    try:
        with build_opener(NoRedirect).open(Request(url, data, headers), timeout=12) as response:
            return json.load(response)
    except HTTPError as exc:
        with exc:
            if form and exc.code == 400:
                return {'error': json.load(exc).get('error', 'failed')}
            if exc.code == 404:
                raise ValueError('OneDrive folder not found. Check the configured path.') from None
            if exc.code in (401, 403):
                raise ValueError('Access denied. Check Microsoft permissions and reconnect.') from None
            raise ValueError('OneDrive request failed. Try again later.') from None
    except (URLError, OSError):
        raise ValueError('Could not reach Microsoft. Try again later.') from None


def safe_link(url):
    parts = urlsplit(url)
    host = parts.hostname or ''
    return parts.scheme == 'https' and (host == 'onedrive.live.com' or host.endswith('.sharepoint.com'))


class OneDrive:
    def __init__(self, database, options):
        self.lock = Lock()
        self.path = Path(database).with_name('onedrive-session.json')
        self.client = options.get('onedrive_client_id', '').strip()
        self.folders = {key: options.get('onedrive_' + key, '').strip().strip('/')
                        for key in CATEGORIES}
        self.pending = None
        self.access = None
        self.refresh = None
        if self.client and self.path.exists():
            saved = json.loads(self.path.read_text())
            if saved['client'] == self.client:
                self.refresh = saved['refresh']

    def status(self):
        return {'configured': bool(self.client), 'connected': bool(self.refresh),
                'folders': self.folders}

    def save(self, result):
        refresh = result.get('refresh_token') or self.refresh
        if not refresh:
            raise ValueError('Offline access was not granted. Reconnect OneDrive.')
        with NamedTemporaryFile('w', dir=self.path.parent, delete=False) as f:
            json.dump({'client': self.client, 'refresh': refresh}, f)
        os.replace(f.name, self.path)
        self.refresh = refresh
        self.access = result['access_token']
        self.expires = monotonic() + int(result['expires_in']) - 60

    def action(self, name):
        with self.lock:
            if name == 'disconnect':
                self.path.unlink(missing_ok=True)
                self.pending = self.refresh = self.access = None
                return self.status()
            if not self.client:
                raise ValueError('Set the OneDrive client ID in the add-on configuration.')
            if name == 'start':
                result = request(AUTH + 'devicecode', {'client_id': self.client,
                                 'scope': 'https://graph.microsoft.com/Files.Read offline_access'})
                if 'error' in result:
                    raise ValueError('Check the Microsoft application ID and public client settings.')
                self.pending = result
                self.next_check = monotonic() + result.get('interval', 5)
                return {'code': result['user_code']}
            if name == 'finish' and self.pending:
                if monotonic() < self.next_check:
                    raise ValueError('Please wait a few seconds before checking again.')
                self.next_check = monotonic() + self.pending.get('interval', 5)
                result = request(AUTH + 'token', {'client_id': self.client,
                    'grant_type': 'urn:ietf:params:oauth:grant-type:device_code',
                    'device_code': self.pending['device_code']})
                if result.get('error') in ('authorization_pending', 'slow_down'):
                    raise ValueError('Finish signing in with Microsoft and check again.')
                self.pending = None
                if 'error' in result:
                    raise ValueError('Sign-in expired or declined. Start again.')
                self.save(result)
                return self.status()
            raise ValueError('Start a new OneDrive sign-in.')

    def token(self):
        with self.lock:
            if not self.refresh:
                raise ValueError('Connect OneDrive first.')
            if not self.access or monotonic() >= self.expires:
                result = request(AUTH + 'token', {'client_id': self.client,
                    'grant_type': 'refresh_token', 'refresh_token': self.refresh})
                if 'error' in result:
                    raise ValueError('Microsoft could not renew access. Reconnect OneDrive.')
                self.save(result)
            return self.access

    def documents(self, key):
        folder = self.folders.get(key)
        if not folder or any(p in ('', '.', '..') for p in folder.split('/')):
            raise ValueError('Set a specific OneDrive folder path in the add-on configuration.')
        pending = ['root:/' + quote(folder) + ':']
        files = []
        deadline = monotonic() + 45
        while pending:
            path = pending.pop()
            url = GRAPH + path + '/children?$select=id,name,file,folder,remoteItem,webUrl,lastModifiedDateTime'
            while url:
                if not url.startswith('https://graph.microsoft.com/'):
                    raise ValueError('Unexpected OneDrive continuation link.')
                if monotonic() > deadline or len(files) > 10000:
                    raise ValueError('Folder too large or slow to list. Try a smaller folder.')
                page = request(url, token=self.token())
                for item in page['value']:
                    if 'remoteItem' in item:
                        continue
                    if 'folder' in item:
                        pending.append('items/' + quote(item['id'], safe=''))
                    elif 'file' in item and safe_link(item.get('webUrl', '')):
                        files.append({'name': item['name'], 'url': item['webUrl'],
                                      'modified': item['lastModifiedDateTime']})
                url = page.get('@odata.nextLink')
        return sorted(files, key=lambda x: x['modified'], reverse=True)
