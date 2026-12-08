import sys
from pathlib import Path
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from consumer_categories import decode_catalogue, fetch_catalogue, literal_rows, public_asset
from category_catalogue import refresh, entries
from lifestage import LifeStageError

def reference_rows():
    return [{'categoryId':'std:fixture-'+str(i),'key':'category-'+str(i),'group':'group:9','name':'Category '+str(i)} for i in range(1,41)]

def bundle():
    return 'var a=['+','.join('{uid:%d,key:"category-%d",categoryGroup:9,type:"income"}'%(i,i) for i in range(1,41))+'];'

class ConsumerCatalogueTests(unittest.TestCase):
    def test_public_literals_and_names(self):
        rows=decode_catalogue([bundle()],reference_rows())
        self.assertEqual(len(rows),40)
        self.assertEqual(rows[28],{'uid':'29','key':'category-29','categoryGroup':'9','name':'Category 29'})
        self.assertEqual(len(list(literal_rows('var x='+bundle().replace('"','\\\"')))),40)

    def test_discovery_from_public_html(self):
        calls=[]
        def fetch(path):
            calls.append(path)
            return '<script src="/main.js"></script>' if path=='/' else bundle()
        self.assertEqual(len(fetch_catalogue(reference_rows(),fetch)),40)
        self.assertEqual(calls,['/','/main.js'])

    def test_incomplete_and_conflicting_catalogue_rejected(self):
        with self.assertRaises(LifeStageError):
            decode_catalogue(['{uid:29,key:"category-29",categoryGroup:9}'],reference_rows())
        with self.assertRaises(LifeStageError):
            decode_catalogue([bundle()+'{uid:29,key:"category-30",categoryGroup:9}'],reference_rows())

    def test_external_asset_rejected_before_request(self):
        with self.assertRaises(LifeStageError):
            public_asset('https://example.com/main.js')

    def test_refresh_preserves_verified_ids_when_asset_unavailable(self):
        class Client:
            def api_call(self,*args):
                return []
        def reference(resource):
            return {'data':reference_rows() if resource=='standard-categories' else [{'id':'group:9','name':'Income'}]}
        first=refresh(Client(),{},reference,lambda raw:decode_catalogue([bundle()],raw))
        self.assertFalse(first['errors'])
        self.assertEqual(next(c for c in entries(first) if c['id']=='29')['name'],'Category 29')
        def fail(raw):
            raise LifeStageError('Asset changed')
        second=refresh(Client(),first,reference,fail)
        self.assertIn('standard',second['errors'])
        self.assertEqual(next(c for c in entries(second) if c['id']=='29')['name'],'Category 29')

if __name__=='__main__':
    unittest.main()
