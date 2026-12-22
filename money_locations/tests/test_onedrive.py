from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from onedrive import OneDrive, GRAPH


class Documents(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.db = Path(directory.name) / 'ledger.sqlite'
        self.options = dict(onedrive_client_id='client', onedrive_payslips='Pay #1/NHS')
        self.drive = OneDrive(self.db, self.options)

    @patch('onedrive.request')
    def test_authorisation_rotation_and_disconnect(self, request):
        request.side_effect = [
            dict(user_code='shown', device_code='private', interval=0),
            dict(error='authorization_pending'),
            dict(refresh_token='secret', access_token='first', expires_in=3600),
            dict(refresh_token='replacement', access_token='second', expires_in=3600)]
        self.assertEqual(self.drive.action('start'), {'code': 'shown'})
        self.assertEqual(request.call_args.args[1]['scope'], 'https://graph.microsoft.com/Files.Read offline_access')
        with self.assertRaisesRegex(ValueError, 'Finish'):
            self.drive.action('finish')
        self.assertNotIn('secret', str(self.drive.action('finish')))
        self.assertEqual(self.drive.path.stat().st_mode & 0o777, 0o600)
        self.assertFalse(OneDrive(self.db, dict(self.options, onedrive_client_id='other')).status()['connected'])
        restarted = OneDrive(self.db, self.options)
        self.assertEqual(restarted.token(), 'second')
        self.assertEqual(OneDrive(self.db, self.options).refresh, 'replacement')
        restarted.action('disconnect')
        self.assertFalse(restarted.path.exists())
        with self.assertRaises(ValueError):
            restarted.token()

    @patch('onedrive.request')
    def test_paths_paging_and_nested_folders(self, request):
        self.drive.save(dict(refresh_token='x', access_token='y', expires_in=3600))
        item = dict(file={}, name='April.pdf', webUrl='https://onedrive.live.com/a',
                    lastModifiedDateTime='2026-04-01T00:00:00Z')
        request.side_effect = [
            {'value': [dict(folder={}, id='year'), dict(item, remoteItem={})],
             '@odata.nextLink': GRAPH + 'next'},
            {'value': [item, dict(item, webUrl='https://example.org')]},
            {'value': [dict(item, name='May.pdf', lastModifiedDateTime='2026-05-01T00:00:00Z')]}]
        files = self.drive.documents('payslips')
        self.assertEqual([f['name'] for f in files], ['May.pdf', 'April.pdf'])
        self.assertIn('/root:/Pay%20%231/NHS:/children?', request.call_args_list[0].args[0])
        self.assertIn('/items/year/children?', request.call_args.args[0])

    @patch('onedrive.request')
    def test_no_root_or_external_paging(self, request):
        for category in ('pension_invoices', '../', 'other'):
            with self.assertRaises(ValueError):
                self.drive.documents(category)
        request.assert_not_called()
        self.drive.save(dict(refresh_token='x', access_token='y', expires_in=3600))
        request.return_value = {'value': [], '@odata.nextLink': 'https://graph.microsoft.com.example.org/'}
        with self.assertRaisesRegex(ValueError, 'Unexpected'):
            self.drive.documents('payslips')
        request.assert_called_once()
