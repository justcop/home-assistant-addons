"""Regression test for the verified public LifeStage category IDs."""
import sys
from pathlib import Path
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from consumer_categories import VERIFIED_ROWS, fetch_catalogue

class PublicCatalogueSmoke(unittest.TestCase):
    def test_verified_catalogue_resolves_numeric_ids(self):
        reference=[{'key':row['key'],'group':'group:'+row['categoryGroup'],'categoryId':'std:example-'+row['uid']} for row in VERIFIED_ROWS]
        data=fetch_catalogue(reference)
        self.assertEqual(len(data),64)
        by_id={row['uid']:row for row in data}
        self.assertEqual(by_id['29']['key'],'paychecks')
        self.assertEqual(by_id['116']['key'],'rental-income')
        self.assertEqual(by_id['96']['key'],'interest')
        self.assertEqual(by_id['10']['key'],'groceries')
        self.assertEqual(by_id['32']['categoryGroup'],'9')
