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
            if 'cursor=' not in path:
                assert path == PREFIX + 'history/transactions?limit=50', path
                return {'items': [], 'nextPagePath': 'limit=50&cursor=tx2&time=2026-12-08T11:00:00Z'}
            assert path == PREFIX + 'history/transactions?limit=50&cursor=tx2&time=2026-12-08T11:00:00Z', path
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

    def test_refresh_preserves_unrelated_entries(self):
        s = state()
        importer = self.importer()
        draft = new_snapshot(s, '2026-12-08')
        draft['income']['Salary'] = '2000'
        draft['balances']['sipp']['amount'] = '900'
        draft['balances']['gia']['contribution'] = '12'
        importer.refresh(draft, importer.fetch(s, '2026-12-08'))
        self.assertEqual(draft['balances']['gia']['contribution'], '50.00')
        self.assertEqual(draft['balances']['sipp']['amount'], '900')
        self.assertEqual(draft['income']['Salary'], '2000')
        importer.refresh(draft, {'gia': {'error': 'Unavailable'}})
        self.assertEqual(draft['balances']['gia']['amount'], '100.50')
        self.assertIn('Refresh failed', draft['trading212']['gia']['warnings'][-1])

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
