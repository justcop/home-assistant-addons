"""Read-only Trading 212 imports for current-date snapshot drafts."""
import base64
from datetime import datetime, time as day_time, timedelta, timezone
from decimal import Decimal
import json
import re
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit, parse_qs
from urllib.request import Request, build_opener, HTTPRedirectHandler
from zoneinfo import ZoneInfo

from model import money, previous_snapshot

LONDON = ZoneInfo('Europe/London')
BASE = 'https://live.trading212.com'
PREFIX = '/api/v0/equity/'
KINDS = {'gia': 'None', 'isa': 'ISA'}


class Trading212Error(ValueError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def timestamp(value):
    dt = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if dt.tzinfo is None:
        raise ValueError('Missing timestamp timezone')
    return dt


def amount(value):
    if value is None or value == '':
        raise ValueError('Missing monetary amount')
    return money(value)


class Client:
    def __init__(self, key, secret):
        self.auth = 'Basic ' + base64.b64encode((key + ':' + secret).encode()).decode()
        self.opener = build_opener(NoRedirect())
        self.deadline = time.monotonic() + 25

    def get(self, path):
        parsed = urlsplit(path)
        if parsed.scheme or parsed.netloc or parsed.fragment or not parsed.path.startswith(PREFIX):
            raise Trading212Error('Unexpected API path.')
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise Trading212Error('Import time limit reached.')
        req = Request(BASE + path, headers={'Authorization': self.auth, 'Accept': 'application/json'}, method='GET')
        try:
            with self.opener.open(req, timeout=min(6, remaining)) as response:
                body = response.read(4 * 1024 * 1024 + 1)
                if len(body) > 4 * 1024 * 1024:
                    raise Trading212Error('Response too large.')
                return json.loads(body, parse_constant=lambda _: (_ for _ in ()).throw(ValueError('Invalid number')))
        except HTTPError as exc:
            if exc.code in (401, 403):
                raise Trading212Error('Check API credentials and read permissions.') from None
            if exc.code == 429:
                raise Trading212Error('Trading 212 rate limit reached; retry later.') from None
            raise Trading212Error('Trading 212 request failed (HTTP %s).' % exc.code) from None
        except (URLError, OSError, ValueError) as exc:
            if isinstance(exc, Trading212Error):
                raise
            raise Trading212Error('Trading 212 connection or response failed.') from None

    def history(self, endpoint, start, end, date_of, identity):
        expected = PREFIX + 'history/' + endpoint
        # A time parameter on the initial transactions request returns HTTP 400.
        path = expected + '?' + urlencode({'limit': 50})
        seen, rows = set(), {}
        for _ in range(20):
            if path in seen or urlsplit(path).path != expected:
                raise Trading212Error('Invalid history pagination.')
            seen.add(path)
            page = self.get(path)
            if not isinstance(page, dict) or not isinstance(page.get('items'), list) or 'nextPagePath' not in page:
                raise Trading212Error('Invalid history response.')
            for row in page['items']:
                when = date_of(row)
                if when is not None and start < timestamp(when) <= end:
                    ident = identity(row)
                    if ident is None or ident == '':
                        raise Trading212Error('Missing history ID.')
                    rows[str(ident)] = row
            path = page['nextPagePath']
            if not path:
                return list(rows.values())
            if not isinstance(path, str):
                raise Trading212Error('Invalid history pagination.')
            # Transactions can return a bare query string rather than a path.
            if endpoint == 'transactions' and not path.startswith('/'):
                query = path.removeprefix('?')
                parsed = urlsplit(path)
                if parsed.scheme or parsed.netloc or parsed.fragment or not re.fullmatch(r'[A-Za-z0-9%._~+&=:\-?]+', path):
                    raise Trading212Error('Invalid transaction pagination.')
                if not parse_qs(query).get('cursor') or not parse_qs(query).get('time'):
                    raise Trading212Error('Missing transaction pagination cursor or time.')
                path = expected + '?' + query
        raise Trading212Error('History page limit reached.')


def fill_date(row):
    fill = row.get('fill')
    return fill.get('filledAt') if fill and fill.get('type') == 'TRADE' else None


def collect(client, start, end):
    summary = client.get(PREFIX + 'account/summary')
    if summary.get('currency') != 'GBP' or summary.get('id') is None:
        raise Trading212Error('Only GBP account summaries with an account ID are supported.')
    result = {'fetched_at': end.isoformat(), 'period_start': start.isoformat(),
              'provider_id': str(summary['id']), 'balance': format(amount(summary['totalValue']), 'f'),
              'summary': summary, 'warnings': []}
    endpoints = (
        ('transactions', 'transactions', lambda r: r['dateTime'], lambda r: r['reference']),
        ('trades', 'orders', fill_date, lambda r: r['fill']['id']),
        ('dividends', 'dividends', lambda r: r['paidOn'], lambda r: r['reference']),
    )
    for key, endpoint, date_of, identity in endpoints:
        try:
            result[key] = client.history(endpoint, start, end, date_of, identity)
        except (ValueError, TypeError, KeyError, AttributeError) as exc:
            detail = str(exc) if isinstance(exc, Trading212Error) else 'Invalid history response.'
            result['warnings'].append(key.capitalize() + ': ' + detail + ' Review manually.')
    # A trade is not a contribution or withdrawal. Transfers require review
    # because the API does not identify their counterparty.
    if 'transactions' in result:
        try:
            deposits, withdrawals = Decimal(0), Decimal(0)
            for row in result['transactions']:
                if row['currency'] != 'GBP' or row['type'] not in (
                    'DEPOSIT', 'WITHDRAW', 'FEE', 'INTEREST_ON_FREE_CASH', 'LENDING_INTEREST'
                ):
                    raise ValueError('Ambiguous flow')
                cash = amount(row['amount'])
                if row['type'] == 'DEPOSIT':
                    if cash < 0:
                        raise ValueError('Unexpected deposit sign')
                    deposits += cash
                elif row['type'] == 'WITHDRAW':
                    withdrawals += abs(cash)
            result['flows'] = {'contribution': format(deposits, '.2f'), 'withdrawal': format(withdrawals, '.2f')}
        except (ValueError, TypeError, KeyError):
            result['warnings'].append('Transfers, currencies or transaction types need manual flow classification.')
    return result


class Trading212:
    def __init__(self, options=None, factory=Client, clock=None):
        self.options = options or {}
        self.factory = factory
        self.clock = clock or (lambda: datetime.now(timezone.utc))

    def target(self, state, kind):
        configured = self.options.get('trading212_' + kind + '_account', '').strip()
        eligible = [a for a in state['accounts'] if a['active'] and a['type'] == 'Stocks' and a.get('wrapper', 'None') == KINDS[kind]]
        if configured:
            matches = [a for a in eligible if configured in (a['id'], a['name'])]
        else:
            matches = [a for a in eligible if 'trading212' in re.sub(r'[^a-z0-9]', '', a['name'].lower())]
        if len(matches) != 1:
            raise Trading212Error('Set the corresponding account name or ID in add-on configuration.')
        return matches[0]['id']

    def fetch(self, state, day):
        now = self.clock()
        if day != now.astimezone(LONDON).date().isoformat():
            return {}
        previous = previous_snapshot(state, {'date': day})
        results = {}
        for kind in KINDS:
            prefix = 'trading212_' + kind
            key, secret = self.options.get(prefix + '_key', ''), self.options.get(prefix + '_secret', '')
            if not key and not secret:
                continue
            try:
                aid = self.target(state, kind)
                if not key or not secret:
                    raise Trading212Error('Both API key and secret are required.')
                old = previous.get('trading212', {}).get(kind, {}) if previous else {}
                start = datetime.combine(
                    (datetime.fromisoformat(previous['date']).date() + timedelta(days=1)) if previous else now.astimezone(LONDON).date(),
                    day_time.min, LONDON
                ) - timedelta(microseconds=1)
                if old.get('fetched_at') and old.get('account_id') == aid:
                    start = timestamp(old['fetched_at'])
                result = collect(self.factory(key, secret), start, now)
                if old.get('provider_id') and old['provider_id'] != result['provider_id']:
                    raise Trading212Error('API account changed since previous snapshot; check mapping.')
                result['account_id'] = aid
                if not previous:
                    result.pop('flows', None)
                results[kind] = result
            except (ValueError, TypeError, KeyError, AttributeError) as exc:
                results[kind] = {'error': str(exc) if isinstance(exc, Trading212Error) else 'Invalid Trading 212 account response.'}
        if len(results) == 2 and results['gia'].get('provider_id') is not None and results['gia'].get('provider_id') == results['isa'].get('provider_id'):
            return {kind: {'error': 'GIA and ISA keys refer to the same account; check credentials.'} for kind in KINDS}
        return results

    @staticmethod
    def apply(snapshot, results):
        if not results:
            return
        snapshot['trading212'] = results
        for result in results.values():
            if 'error' in result or result.get('account_id') not in snapshot['balances']:
                continue
            balance = snapshot['balances'][result['account_id']]
            balance['amount'] = result['balance']
            balance['confirmed'] = False
            balance['source_note'] = 'Trading 212 account total, including cash; fetched ' + result['fetched_at']
            if 'flows' in result:
                balance.update(result['flows'])
        snapshot['activity_complete'] = False

    @staticmethod
    def refresh(snapshot, results):
        if not results:
            raise Trading212Error('No Trading 212 credentials configured for this snapshot.')
        # Preserve unrelated accounts and manual inputs. A failed refresh must
        # not erase a previously imported account or successful history.
        old = snapshot.get('trading212', {})
        updated = dict(old)
        for kind, result in results.items():
            prior = old.get(kind, {})
            if 'error' in result and prior.get('balance') is not None:
                updated[kind] = dict(prior, warnings=prior.get('warnings', []) + ['Refresh failed: ' + result['error'] + ' Previous data retained; review manually.'])
                continue
            if 'error' in result:
                updated[kind] = result
                continue
            if prior.get('account_id') and prior['account_id'] != result['account_id']:
                updated[kind] = dict(prior, warnings=prior.get('warnings', []) + ['Refresh mapping changed; previous data retained.'])
                continue
            if prior.get('provider_id') and prior['provider_id'] != result['provider_id']:
                updated[kind] = dict(prior, warnings=prior.get('warnings', []) + ['Refresh provider account changed; previous data retained.'])
                continue
            if result['account_id'] not in snapshot['balances']:
                updated[kind] = {'error': 'Account is not part of this draft.'}
                continue
            b = snapshot['balances'][result['account_id']]
            b['amount'] = result['balance']
            b['confirmed'] = False
            b['source_note'] = 'Trading 212 account total, including cash; fetched ' + result['fetched_at']
            if 'flows' in result:
                b.update(result['flows'])
            elif any(b.get(f) not in (None, '') for f in ('contribution', 'withdrawal')):
                result['warnings'].append('Existing contribution and withdrawal entries retained; verify them manually.')
            updated[kind] = result
        snapshot['trading212'] = updated
        snapshot['activity_complete'] = False
