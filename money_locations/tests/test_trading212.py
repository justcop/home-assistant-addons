import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import unittest
from datetime import datetime, timezone
from trading212 import Client, Trading212, PREFIX, Trading212Error
from model import blank_state, new_snapshot

NOW = datetime(2026, 12, 8, 12, tzinfo=timezone.utc)


class Fixture(Client):
    def __init__(self, key, secret):
        self.key = key
        self.calls = []

    def get(self, path):
        self.calls.append(path)
        if path == PREFIX + 'account/summary':
            return {'id': self.key, 'currency': 'GBP', 'totalValue': 100.5}
        if '/history/transactions' in path:
            if 'cursor=' not in path and 'time=' in path:
                raise AssertionError('Initial cash history request must use limit only')
            return {'items': [{'dateTime': '2026-12-08T10:00:00Z', 'reference': 'd', 'currency': 'GBP', 'amount': 50, 'type': 'DEPOSIT'}], 'nextPagePath': None}
        if '/history/orders' in path:
            row = {'fill': {'id': 1, 'type': 'TRADE', 'filledAt': '2026-12-08T10:30:00Z', 'quantity': 1}, 'order': {'side': 'BUY'}}
            next_page = PREFIX + 'history/orders?cursor=2' if 'cursor=' not in path else None
            return {'items': [row], 'nextPagePath': next_page}
        if '/history/dividends' in path:
            return {'items': [], 'nextPagePath': None}
        raise AssertionError(path)


def state():
    s = blank_state()
    s['accounts'] = [{'id': 'gia', 'name': 'Trading 212 Invest', 'type': 'Stocks', 'active': True, 'wrapper': 'None'},
                     {'id': 'isa', 'name': 'Trading 212 ISA', 'type': 'Stocks', 'active': True, 'wrapper': 'ISA'},
                     {'id': 'sipp', 'name': 'Trading 212 SIPP', 'type': 'Stocks', 'active': True, 'wrapper': 'SIPP'}]
    old = new_snapshot(s, '2026-12-07')
    old['status'] = 'final'
    s['snapshots'].append(old)
    return s


class Trading212Tests(unittest.TestCase):
    def importer(self, isa='2'):
        return Trading212({'trading212_gia_key': '1', 'trading212_gia_secret': 'secret',
                           'trading212_isa_key': isa, 'trading212_isa_secret': 'secret'},
                          factory=Fixture, clock=lambda: NOW)

    def test_balances_and_deduplicated_trades(self):
        s = state()
        importer = self.importer()
        data = importer.fetch(s, '2026-12-08')
        draft = new_snapshot(s, '2026-12-08')
        importer.apply(draft, data)
        self.assertEqual(draft['balances']['gia']['amount'], '100.50')
        self.assertEqual(draft['balances']['isa']['contribution'], '50.00')
        self.assertEqual(draft['balances']['gia']['withdrawal'], '0.00')
        self.assertEqual(len(data['gia']['trades']), 1)
        self.assertFalse(draft['balances']['gia']['confirmed'])
        self.assertEqual(draft['balances']['sipp']['amount'], '')
        self.assertNotIn('secret', str(draft))

    def test_cash_history_initial_request_and_provider_cursor(self):
        c = Fixture('1', 'secret')
        calls = []
        def get(path):
            calls.append(path)
            if len(calls) == 1:
                self.assertEqual(path, PREFIX + 'history/transactions?limit=50')
                return {'items': [{'dateTime':'2026-12-08T10:00:00Z','reference':'d'}],
                        'nextPagePath': PREFIX + 'history/transactions?cursor=2&time=2026-12-08T10%3A00%3A00Z'}
            return {'items': [{'dateTime':'2026-12-01T10:00:00Z','reference':'old'}],
                    'nextPagePath': None}
        c.get = get
        rows = c.history('transactions', datetime(2026,12,7,tzinfo=timezone.utc), NOW,
                         lambda r:r['dateTime'], lambda r:r['reference'])
        self.assertEqual([r['reference'] for r in rows], ['d'])
        self.assertEqual(len(calls), 2)

    def test_cash_history_stops_at_older_page(self):
        c = Fixture('1', 'secret')
        calls = []
        def get(path):
            calls.append(path)
            if len(calls) == 1:
                return {'items':[{'dateTime':'2026-12-08T10:00:00Z','reference':'d'}],
                        'nextPagePath':PREFIX+'history/transactions?cursor=2'}
            if len(calls) == 2:
                return {'items':[{'dateTime':'2026-12-01T10:00:00Z','reference':'old'}],
                        'nextPagePath':PREFIX+'history/transactions?cursor=3'}
            raise AssertionError('Older history should not be fetched')
        c.get = get
        rows = c.history('transactions',datetime(2026,12,7,tzinfo=timezone.utc),NOW,
                         lambda r:r['dateTime'],lambda r:r['reference'])
        self.assertEqual([r['reference'] for r in rows],['d'])
        self.assertEqual(len(calls),2)

    def test_non_descending_history_is_not_truncated(self):
        c = Fixture('1','secret')
        pages = iter([
            {'items':[{'dateTime':'2026-12-01T10:00:00Z','reference':'old'},{'dateTime':'2026-12-08T10:00:00Z','reference':'d'}],'nextPagePath':PREFIX+'history/transactions?cursor=2'},
            {'items':[{'dateTime':'2026-12-02T10:00:00Z','reference':'older'}],'nextPagePath':PREFIX+'history/transactions?cursor=3'},
            {'items':[{'dateTime':'2026-12-08T11:00:00Z','reference':'d2'}],'nextPagePath':None}
        ])
        c.get=lambda path: next(pages)
        rows=c.history('transactions',datetime(2026,12,7,tzinfo=timezone.utc),NOW,
                       lambda r:r['dateTime'],lambda r:r['reference'])
        self.assertEqual([r['reference'] for r in rows],['d','d2'])

    def test_no_live_balance_for_historical_date(self):
        self.assertEqual(self.importer().fetch(state(), '2026-12-07'), {})

    def test_duplicate_keys_do_not_apply(self):
        data = self.importer('1').fetch(state(), '2026-12-08')
        self.assertIn('error', data['gia'])
        self.assertIn('error', data['isa'])

    def test_wrong_account_wrapper_is_not_selected(self):
        s = state()
        s['accounts'][0]['wrapper'] = 'SIPP'
        self.assertIn('error', self.importer().fetch(s, '2026-12-08')['gia'])

    def test_refuse_external_pagination(self):
        c = Fixture('1', 'secret')
        c.get = lambda path: {'items': [], 'nextPagePath': 'https://other.example/api/v0/equity/history/orders'}
        # Client.history itself must reject external pagination before sending.
        # The concrete Client also validates origin in get().
        with self.assertRaises(Trading212Error):
            c.history('orders', NOW, NOW, lambda x: None, lambda x: None)

if __name__ == '__main__':
    unittest.main()
