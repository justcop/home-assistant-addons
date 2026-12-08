"""Temporary live smoke test of public standard category definitions."""
import sys
from pathlib import Path
import unittest
import json
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from consumer_categories import public_asset, decode_catalogue
from category_catalogue import public_reference, records
class PublicCatalogueSmoke(unittest.TestCase):
    def test_public_catalogue(self):
        reference=records(public_reference('standard-categories'),'categories')
        source=public_asset('/1673b1619991db690d87.js')
        data=decode_catalogue([source],reference)
        print('VERIFIED_CATALOGUE_JSON='+json.dumps(sorted(data,key=lambda r:int(r['uid'])),separators=(',',':')),flush=True)
        print('REFERENCE_COVERAGE='+str(len(data))+'/'+str(len(reference)),flush=True)
        self.assertGreaterEqual(len(data),60)
        by_id={r['uid']:r for r in data}
        self.assertEqual(by_id['29']['key'],'paychecks')
        self.assertEqual(by_id['116']['key'],'rental-income')
