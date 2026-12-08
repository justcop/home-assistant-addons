"""Temporary live smoke test for the public category catalogue only."""
import sys
from pathlib import Path
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from consumer_categories import public_asset, Scripts, literal_rows
from category_catalogue import public_reference, records
import re

class PublicCatalogueSmoke(unittest.TestCase):
    def test_public_catalogue(self):
        try:
            rows=records(public_reference('standard-categories'),'categories')
            print('PUBLIC REFERENCE:',len(rows),'fields:',sorted(set().union(*(r.keys() for r in rows))),flush=True)
            print('PUBLIC PAYCHECK CATEGORY:',[r for r in rows if 'paycheck' in str(r.get('key','')).lower()],flush=True)
            page=public_asset('/')
            parser=Scripts()
            parser.feed(page)
            print('PUBLIC HTML:',len(page),'scripts:',parser.paths,flush=True)
            for path in parser.paths[:12]:
                try:
                    asset=public_asset(path)
                    print('PUBLIC SCRIPT:',path,'length:',len(asset),'literal rows:',len(list(literal_rows(asset))),'category exports:',asset.count('transactionCategories'),flush=True)
                    if 'transactionCategories' in asset:
                        print('CATEGORY EXPORT CONTEXT:',[asset[max(0,m.start()-80):m.start()+80] for m in list(re.finditer('transactionCategories',asset))[:6]],flush=True)
                    print('PUBLIC CHUNK REFERENCES:',list(dict.fromkeys(re.findall(r'[A-Za-z0-9_.-]{8,100}\\.js',asset)))[:20],flush=True)
                except Exception as exc:
                    print('PUBLIC SCRIPT FAILED:',path,type(exc).__name__,str(exc)[:150],flush=True)
        except Exception as exc:
            print('PUBLIC CATALOGUE FAILED:',type(exc).__name__,str(exc)[:150],flush=True)
