import copy
from datetime import date, timedelta
from http.cookiejar import Cookie
import json
from pathlib import Path
import sys
import tempfile
import sqlite3
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from server import Store, apply_action
from lifestage import LifeStageClient, LifeStageError, Reauthenticate, derive_intermediate_secret, NoRedirects, login_error
from moneyhub import Moneyhub, today, account_record, calendar_spending, annual_summary
from model import blank_state, problems, new_snapshot
import category_catalogue


class FakeClient:
    """Synthetic provider fixture, never calls the real service."""
    def __init__(self):
        self.connected=True
        self.owner_hash='fixture-owner'
        self.login_token=None
        self.challenge_until=0
        self.requests=[]
        self.fail_on=None
        self.custom=[{'uid':'custom-rent','name':'Rental income','categoryGroup':9}]
        self.category_fail=False
        self.accounts=[{'uid':'source-bank','accountName':'Example bank','bankName':'Fixture bank',
                        'type':'cash','currency':'GBP','currentBalance':{'amount':123.45,'date':today().isoformat()}}]
        self.txns=[{'uid':'tx-1','accountUid':'source-bank','date':today().isoformat(),
                    'amount':-12.5,'currency':'GBP','description':'Example purchase','status':'posted'}]

    def records(self,path,params=None):
        self.requests.append((path,params))
        if self.fail_on and len(self.requests)>=self.fail_on:
            raise LifeStageError('Synthetic provider unavailable.')
        return copy.deepcopy(self.accounts if path=='/apiv2/accounts' else self.txns)

    def api_call(self, method, path):
        assert (method,path)==('GET','/apiV2/customCategories')
        if self.category_fail:
            raise LifeStageError('Fixture category request failed.')
        return {'data':{'result':copy.deepcopy(self.custom)}}

    def save(self):
        pass

    def forget(self):
        self.connected=False
        self.login_token=None


class CalendarSpendingTests(unittest.TestCase):
    def report(self, rows, now=date(2027,1,10), selected=date(2026,12,1), covered=True):
        categories=[{'id':'10','name':'Groceries','group_id':'1','custom':False},
                    {'id':'28','name':'Transfers','group_id':'13','custom':False},
                    {'id':'29','name':'Paychecks','group_id':'9','custom':False},
                    {'id':'1','name':'Uncategorized','group_id':'14','custom':False}]
        custom=[{'id':'mortgage','name':'Mortgage','group_id':'13','custom':True}]
        meta={'category_catalogue':{'standard':categories,'custom':custom,'groups':{'1':'Groceries','9':'Income','13':'Transfers','14':'Other'}},
              'last_sync':now.isoformat()+'T12:00:00+00:00',
              'last_range':{'start':'2026-12-01','end':now.isoformat()} if covered else {'start':'2027-01-01','end':now.isoformat()}}
        state={'mortgage_payment_category':'mortgage'}
        records=[]
        for i,row in enumerate(rows):
            tx={'uid':str(i),'date':'2026-12-10','status':'posted','amount':'-10','currency':'GBP','category':'10','raw':{}}
            tx.update(row)
            records.append((tx,'Fixture account'))
        return calendar_spending(records,meta,state,date(2026,12,1),now,selected,2)

    def test_calendar_start_transfers_income_refunds_pending(self):
        d=self.report([
            {'date':'2026-11-30','amount':'-999'},
            {'date':'2026-12-01','amount':'-100'},
            {'date':'2026-12-31','amount':'20'},
            {'category':'28','amount':'-500'},
            {'category':'mortgage','amount':'-1200'},
            {'category':'29','amount':'3000'},
            {'status':'pending','amount':'-200'},
            {'deleted':True,'amount':'-200'},
            {'category':'1','amount':'-25'},
            {'category':'1','amount':'100'},
            {'date':'2027-01-01','amount':'-30'},
        ])
        self.assertEqual([m['month'] for m in d['months']],['2026-12','2027-01'])
        dec,jan=d['months']
        self.assertEqual(dec['total'],105)
        self.assertEqual(dec['gross'],125)
        self.assertEqual(dec['refunds'],20)
        self.assertEqual(dec['review']['Uncategorized / unresolved'],2)
        self.assertEqual(jan['total'],30)
        self.assertTrue(dec['complete'])
        self.assertFalse(jan['complete'])
        self.assertEqual(d['annualised'],1260)
        self.assertIsNone(d['averages']['3'])

    def test_recategorisation_and_later_sync_recompute(self):
        rows=[{'uid':'a','amount':'-100'}]
        self.assertEqual(self.report(rows)['months'][0]['total'],100)
        rows[0]['category']='28'
        rows.append({'uid':'b','date':'2026-12-31','amount':'-40'})
        self.assertEqual(self.report(rows)['months'][0]['total'],40)

    def test_duplicate_links_and_ambiguous_records(self):
        d=self.report([
            {'uid':'a','raw':{'duplicatesUids':['b']}},
            {'uid':'b'},
            {'uid':'c','raw':{'duplicatesUids':['unavailable']}},
            {'uid':'d','raw':{'duplicatesUids':['e']}},
            {'uid':'e','amount':'-20'},
            {'currency':'EUR'},
            {'raw':{'splits':[{'amount':5}]}},
        ])
        m=d['months'][0]
        self.assertEqual(m['total'],20)
        self.assertEqual(m['excluded']['Duplicate'],1)
        self.assertEqual(m['review']['Conflicting linked duplicates'],2)
        self.assertEqual(m['review']['Non-GBP transaction'],1)
        self.assertEqual(m['review']['Split transaction'],1)

    def test_partial_or_missing_month_does_not_become_zero_or_average(self):
        d=self.report([{}],covered=False)
        self.assertEqual(d['months'][0]['total'],10)
        self.assertFalse(d['months'][0]['range_covered'])
        self.assertIsNone(d['annualised'])
        self.assertIsNone(self.report([])['months'][0]['total'])


class AnnualOverviewTests(unittest.TestCase):
    def test_boundary_allocation_partial_history_and_live_months(self):
        reports=[
            {'date':'2024-12-29','previous_date':None,'savings':None,'net_return':None},
            {'date':'2025-01-02','previous_date':'2024-12-29','savings':400,'net_return':-80,'legacy':True},
            {'date':'2025-12-30','previous_date':'2025-01-02','savings':1000,'net_return':100},
            {'date':'2026-01-03','previous_date':'2025-12-30','savings':400,'net_return':80},
            {'date':'2026-11-27','previous_date':'2026-01-03','savings':2000,'net_return':300},
        ]
        spending={'months':[{'month':'2026-12','start':'2026-12-01','end':'2026-12-31','current':True,'range_covered':True,'complete':False,'review':{},'income':1000,'total':200}],
                  'coverage':{'end':'2026-12-08'}}
        result=annual_summary(reports,spending,date(2026,12,8))
        y26,y25,y24=result['years']
        self.assertEqual((y24['savings'],y24['net_return']),(200,-40))
        self.assertEqual((y25['savings'],y25['net_return']),(1300,80))
        self.assertTrue(y25['snapshot_full_year'])
        self.assertTrue(y25['estimated_boundary'])
        self.assertIsNone(y25['income'])
        self.assertIsNone(y25['spending'])
        self.assertEqual((y26['savings'],y26['net_return']),(2300,360))
        self.assertEqual((y26['income'],y26['spending']),(1000,200))
        self.assertEqual(y26['snapshot_end'],'2026-11-27')
        self.assertEqual(y26['transaction_start'],'2026-12-01')
        self.assertEqual(y26['transaction_end'],'2026-12-08')

    def test_calendar_income_uses_mapped_posted_receipts_only(self):
        meta={'category_catalogue':{'standard':[{'id':'29','name':'Paychecks','group_id':'9','custom':False},{'id':'32','name':'Other income','group_id':'9','custom':False}], 'groups':{'9':'Income'}},
              'last_range':{'start':'2026-12-01','end':'2026-12-08'},'last_sync':'2026-12-08T12:00:00+00:00'}
        state={'income_category_rules':{'Salary':{'category_ids':['29'],'description':'nhs'}}}
        rows=[]
        for uid,category,amount,status,desc,kind in [
            ('a','29','1000','posted','NHS payroll','cash'),
            ('b','29','200','pending','NHS payroll','cash'),
            ('c','29','50','posted','Other payer','cash'),
            ('d','32','300','posted','Other income','cash'),
            ('e','29','-30','posted','NHS payroll','cash'),
            ('f','29','40','posted','NHS payroll','card')]:
            rows.append(({'uid':uid,'date':'2026-12-08','status':status,'amount':amount,'currency':'GBP','category':category,'raw':{'description':desc}},'Fixture',kind))
        m=calendar_spending(rows,meta,state,date(2026,12,1),date(2026,12,8),date(2026,12,1),2)['months'][0]
        self.assertEqual(m['income'],1000)
        self.assertEqual(m['income_count'],1)
        self.assertEqual(m['income_review'],1)


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.path=Path(self.temp.name)/'money.sqlite'
        self.store=Store(self.path)
        self.client=FakeClient()
        self.hub=Moneyhub(self.path,self.client,catalogue_refresh=lambda client,old: category_catalogue.refresh(client,old,self.reference))
        self.seed=blank_state()
        self.seed['accounts']=[{'id':'bank','name':'Local bank','type':'Cash','wrapper':'None','active':True}]
        self.store.mutate(0,'import',lambda s:apply_action(s,'import',{'state':self.seed}))

    @staticmethod
    def reference(resource):
        if resource=='standard-category-groups':
            return {'data':[{'id':'group:9','key':'income'}]}
        return {'data':[{'categoryId':'std:salary-fixture','legacyId':29,
                        'key':'salary','group':'group:9'}]}

    def tearDown(self):
        if self.hub.worker:
            self.hub.worker.join(5)
        self.temp.cleanup()

    def sync(self,days=0):
        self.hub.start_sync((today()-timedelta(days=days)).isoformat(),today().isoformat())
        self.hub.worker.join(5)
        self.assertFalse(self.hub.worker.is_alive())

    def test_reauthentication_clears_expired_job_feedback(self):
        self.hub.saved_email='example@example.test'
        self.hub.saved_password='fixture-password'
        self.hub.job={'running':False,'message':'Reconnect to continue syncing.','error':'Session expired.'}
        self.client.login=lambda email,password: {'needs_code':False}
        self.hub.authenticate({'use_saved':True})
        self.assertIsNone(self.hub.status()['job']['error'])
        self.assertEqual(self.hub.status()['auth_feedback']['state'],'connected')

    def test_repeat_pull_updates_ids_without_touching_snapshots(self):
        original=self.store.read()
        self.sync(65)
        self.assertFalse(self.hub.status()['job']['error'])
        self.assertEqual(self.hub.transactions()['total'],1)
        self.client.txns[0]['amount']=-20.25
        self.sync()
        self.assertEqual(self.hub.transactions()['items'][0]['amount'],'-20.25')
        self.assertEqual(self.hub.transactions()['total'],1)
        self.assertEqual(self.store.read(),original)
        ranges=[p for path,p in self.client.requests if p]
        self.assertEqual(ranges[0]['endDate'],ranges[1]['startDate'])

    def test_sync_prunes_missing_and_deleted_accounts_but_keeps_history(self):
        self.client.accounts.extend([
            dict(self.client.accounts[0],uid='deleted-bank'),
            dict(self.client.accounts[0],uid='closed-bank',closed=True),
        ])
        self.sync()
        self.hub.map_account('source-bank','bank',1)
        original=self.store.read()
        self.client.accounts=[
            dict(self.client.accounts[1],deleted=True),
            self.client.accounts[2],
            dict(self.client.accounts[0],uid='new-bank'),
        ]
        self.sync()
        self.assertIsNone(self.hub.status()['job']['error'])
        self.assertEqual({a['uid'] for a in self.hub.accounts()},{'closed-bank','new-bank'})
        self.assertEqual(self.store.export()['moneyhub']['mappings'],[])
        self.assertEqual(self.hub.transactions()['total'],1)
        self.assertEqual(self.store.read(),original)
        self.assertIn('2 removed source accounts purged',self.hub.status()['job']['message'])
        self.hub.map_account('new-bank','bank',1)
        self.sync()
        self.assertEqual(self.store.export()['moneyhub']['mappings'][0]['uid'],'new-bank')

    def test_tax_placeholders_pruned_but_real_zero_balance_accounts_retained(self):
        shell={'uid':'tax-shell','type':'tax','currency':'GBP'}
        closed_shell=dict(shell,uid='closed-shell',closed=True)
        real_tax=dict(shell,uid='real-tax',accountName='Tax account')
        zero_tax=dict(shell,uid='zero-tax',currentBalance={'amount':0})
        self.client.accounts.extend([shell,closed_shell,real_tax,zero_tax])
        self.client.accounts[0]['currentBalance']['amount']=0
        # Simulate placeholders left in storage by an earlier app version.
        with sqlite3.connect(self.path) as con:
            con.execute('INSERT INTO mh_accounts VALUES(?,?)',
                        (shell['uid'],json.dumps(account_record(shell))))
        self.sync()
        self.assertIsNone(self.hub.status()['job']['error'])
        self.assertEqual({a['uid'] for a in self.hub.accounts()},
                         {'source-bank','real-tax','zero-tax'})
        self.assertEqual(self.hub.transactions()['total'],1)
        self.assertIn('1 removed source accounts purged',self.hub.status()['job']['message'])

    def test_empty_complete_account_inventory_purges_sources_only(self):
        self.sync()
        self.hub.map_account('source-bank','bank',1)
        self.client.accounts=[]
        self.sync()
        self.assertEqual(self.hub.accounts(),[])
        self.assertEqual(self.store.export()['moneyhub']['mappings'],[])
        self.assertEqual(self.hub.transactions()['total'],1)

    def test_sync_refreshes_older_categorisations_without_duplicate_transactions(self):
        earlier=(today()-timedelta(days=120)).isoformat()
        self.client.txns[0].update(date=earlier,categoryId=22,categoryIdConfirmed=False)
        self.sync(120)
        self.client.requests=[]
        self.client.txns[0].update(categoryId='custom-category',categoryIdConfirmed=True)
        self.sync(7)
        self.assertIsNone(self.hub.status()['job']['error'])
        ranges=[p for path,p in self.client.requests if p]
        self.assertEqual(ranges[0]['startDate'],earlier)
        self.assertEqual(self.hub.transactions()['total'],1)
        item=self.hub.transactions()['items'][0]
        self.assertEqual(item['category'],'custom-category')
        self.assertTrue(item['category_confirmed'])

    def test_prefill_income_uses_mapped_posted_credits_in_covered_period(self):
        first=(today()-timedelta(days=30)).isoformat()
        state=copy.deepcopy(self.seed)
        state['income_sources']=['Salary','Rent','Locum']
        state['income_category_rules']={
            'Salary':{'category_ids':['29'],'description':'employer'},
            'Rent':{'category_ids':['116'],'description':''},
            'Locum':{'category_ids':['29'],'description':'clinic'},
        }
        previous=new_snapshot(state,first)
        previous['status']='final'
        state['snapshots'].append(previous)
        base=self.client.txns[0]
        self.client.txns=[
            dict(base,uid='salary',categoryId=29,amount=1000,description='Employer payroll'),
            dict(base,uid='rent',categoryId=116,amount=400),
            dict(base,uid='locum',categoryId=29,amount=250,description='Clinic payment'),
            dict(base,uid='unmatched',categoryId=29,amount=999,description='Other credit'),
            dict(base,uid='pending',categoryId=116,amount=500,status='pending'),
            dict(base,uid='split',categoryId=116,amount=100,splits=[{'amount':100}]),
            dict(base,uid='old',categoryId=116,amount=999,date=first),
        ]
        self.sync(30)
        draft=new_snapshot(state,today().isoformat())
        self.hub.prefill_income(state,draft)
        self.assertEqual(draft['income'],{'Salary':'1000.00','Rent':'400.00','Locum':'250.00'})
        self.assertEqual(draft['lifestage_income']['counts'],{'Salary':1,'Rent':1,'Locum':1})
        self.assertFalse(draft['activity_complete'])

    def test_income_not_prefilled_without_coverage(self):
        state=copy.deepcopy(self.seed)
        state['income_sources']=['Salary']
        state['income_category_rules']={'Salary':{'category_ids':['29']}}
        previous=new_snapshot(state,(today()-timedelta(days=30)).isoformat())
        previous['status']='final'
        state['snapshots'].append(previous)
        self.sync(1)
        draft=new_snapshot(state,today().isoformat())
        self.hub.prefill_income(state,draft)
        self.assertEqual(draft['income']['Salary'],'')
        self.assertIn('No income was prefilled',draft['lifestage_income']['warnings'][0])

    def test_category_catalogue_refresh_and_income_mapping(self):
        self.client.txns[0].update(categoryId=29,amount=1200)
        self.client.txns.append(dict(self.client.txns[0],uid='rent',categoryId='custom-rent',amount=450))
        self.sync(30)
        catalogue=self.hub.categories()
        self.assertFalse(catalogue['errors'])
        by_id={c['id']:c for c in catalogue['items']}
        self.assertEqual(by_id['29']['name'],'Salary')
        self.assertTrue(by_id['29']['mappable'])
        self.assertEqual(by_id['29']['receipt_count'],1)
        self.assertFalse(by_id['std:salary-fixture']['mappable'])
        self.assertEqual(by_id['custom-rent']['group'],'Income')
        self.assertEqual(self.hub.transactions()['items'][1]['category_name'],'Salary')
        state=copy.deepcopy(self.seed)
        state['income_sources']=['Salary','Rent']
        state['income_category_rules']={'Salary':{'category_ids':['29']},'Rent':{'category_ids':['custom-rent']}}
        previous=new_snapshot(state,(today()-timedelta(days=30)).isoformat())
        previous['status']='final'
        state['snapshots'].append(previous)
        draft=new_snapshot(state,today().isoformat())
        self.hub.prefill_income(state,draft)
        self.assertEqual(draft['income'],{'Salary':'1200.00','Rent':'450.00'})
        self.client.custom[0]['name']='Lodger income'
        self.sync()
        self.assertEqual({c['id']:c for c in self.hub.categories()['items']}['custom-rent']['name'],'Lodger income')
        self.client.category_fail=True
        self.client.txns[0]['amount']=1250
        self.sync()
        self.assertIsNone(self.hub.status()['job']['error'])
        self.assertIn('custom',self.hub.categories()['errors'])
        self.assertEqual({c['id']:c for c in self.hub.categories()['items']}['custom-rent']['name'],'Lodger income')

    def test_category_catalogue_unknown_ids_are_not_guessed(self):
        self.client.txns[0]['categoryId']=999
        self.sync()
        entry=next(c for c in self.hub.categories()['items'] if c['id']=='999')
        self.assertTrue(entry['unresolved'])
        self.assertIn('999',entry['name'])
        self.assertTrue(entry['mappable'])
        self.assertEqual(entry['transaction_count'],1)
        self.assertEqual(entry['receipt_count'],0)

    def test_observed_numeric_credit_is_selectable_with_receipt_example(self):
        self.client.txns[0].update(categoryId=987,amount=50,description='Fixture payroll')
        self.sync()
        entry=next(c for c in self.hub.categories()['items'] if c['id']=='987')
        self.assertTrue(entry['mappable'])
        self.assertEqual(entry['receipt_count'],1)
        self.assertEqual(entry['receipt_examples'],['Fixture payroll'])
        self.assertTrue(entry['unresolved'])

    def test_partial_provider_failure_keeps_previous_data(self):
        self.sync()
        before=self.store.export()
        self.client.requests=[]
        self.client.fail_on=3
        self.client.accounts=[]
        self.client.txns.append(dict(self.client.txns[0],uid='new-tx'))
        self.sync(65)
        self.assertTrue(self.hub.status()['job']['error'])
        self.assertEqual(self.store.export(),before)

    def test_structured_descriptive_fields_sync_and_preserve_raw(self):
        self.client.accounts[0]['bankName']={'name':'Fixture bank'}
        self.client.txns[0].update(categoryId=42, merchantName={'name':'Merchant'},
                                    description='x'*10001, status=['posted'])
        self.sync()
        self.assertIsNone(self.hub.status()['job']['error'])
        stored=self.hub.transactions()['items'][0]
        self.assertEqual(stored['category'],'42')
        self.assertEqual(len(stored['description']),10000)
        self.assertEqual(self.store.export()['moneyhub']['transactions'][0],self.client.txns[0])
        self.assertEqual(self.store.export()['moneyhub']['accounts'][0],self.client.accounts[0])

    def test_invalid_currency_still_rejected(self):
        row=dict(self.client.accounts[0],currency={'code':'GBP'})
        with self.assertRaisesRegex(LifeStageError,'currency field'):
            account_record(row)

    def test_malformed_transaction_is_atomic(self):
        self.sync()
        before=self.store.export()
        self.client.txns[0]['amount']='NaN'
        self.sync()
        self.assertEqual(self.store.export(),before)
        self.assertTrue(self.hub.status()['job']['error'])

    def test_deletions_pending_and_currencies_retained(self):
        self.sync()
        self.client.txns[0]['deleted']=True
        self.client.txns.append(dict(self.client.txns[0],uid='pending',deleted=False,status='pending',currency='EUR'))
        self.sync()
        self.assertEqual(self.hub.transactions()['total'],1)
        self.assertEqual(self.hub.transactions()['items'][0]['currency'],'EUR')
        self.assertEqual(len(self.store.export()['moneyhub']['transactions']),2)

    def test_mortgage_payment_import_and_interest(self):
        state=copy.deepcopy(self.seed)
        state['accounts'].append({'id':'mortgage','name':'Mortgage','type':'Mortgage','wrapper':'None','active':True})
        state['mortgage_payment_category']='18'
        old=new_snapshot(state,(today()-timedelta(days=30)).isoformat())
        old['status']='final'
        old['balances']['mortgage']['amount']='-267000'
        state['snapshots'].append(old)
        self.client.txns=[
            dict(self.client.txns[0],uid='payment',categoryId=18,amount=-1500),
            dict(self.client.txns[0],uid='credit',categoryId=18,amount=1500),
            dict(self.client.txns[0],uid='other',categoryId=19,amount=-700),
        ]
        self.sync(30)
        draft=new_snapshot(state,today().isoformat())
        draft['balances']['mortgage']['amount']='-266400'
        self.hub.prefill_mortgage_interest(state,draft)
        self.assertEqual(draft['mortgage_interest'],'900.00')
        self.assertEqual(draft['lifestage_mortgage']['payments'],'1500.00')
        self.assertEqual(draft['lifestage_mortgage']['count'],1)
        draft=new_snapshot(state,today().isoformat())
        self.hub.prefill_mortgage_interest(state,draft)
        self.assertEqual(draft['mortgage_interest'],'')
        self.assertEqual(draft['lifestage_mortgage']['payments'],'1500.00')
        self.client.txns[0]['splits']=[{'amount':1500}]
        self.sync(30)
        draft['balances']['mortgage']['amount']='-266400'
        self.hub.prefill_mortgage_interest(state,draft)
        self.assertNotIn('payments',draft['lifestage_mortgage'])
        self.assertEqual(draft['mortgage_interest'],'')
    
    def test_normal_draft_prefills_cached_mapped_balances(self):
        self.sync()
        self.hub.map_account('source-bank','bank',-1)
        state=copy.deepcopy(self.seed)
        draft=new_snapshot(state,today().isoformat())
        self.assertEqual(self.hub.prefill_balances(draft),1)
        self.assertEqual(draft['balances']['bank']['amount'],'-123.45')
        self.assertFalse(draft['balances']['bank']['confirmed'])
        self.assertIn('LifeStage balance dated',draft['balances']['bank']['source_note'])
        self.assertEqual(self.hub.prefill_balances(draft),0)
        historical=new_snapshot(state,(today()-timedelta(days=1)).isoformat())
        self.assertEqual(self.hub.prefill_balances(historical),0)
        self.assertEqual(historical['balances']['bank']['amount'],'')

    def test_mapping_draft_is_unconfirmed_and_legacy_import_preserves_records(self):
        self.sync()
        self.hub.map_account('source-bank','bank',-1)
        revision,sid=self.store.mutate(1,'moneyhub_draft',self.hub.fill_draft)
        state=self.store.read()[1]
        self.assertEqual(state['snapshots'][0]['balances']['bank']['amount'],'-123.45')
        self.assertFalse(state['snapshots'][0]['balances']['bank']['confirmed'])
        self.assertTrue(any('confirm this balance' in p for p in problems(state,state['snapshots'][0])))
        with self.assertRaises(LifeStageError):
            self.store.mutate(revision,'moneyhub_draft',self.hub.fill_draft)
        self.store.mutate(revision,'import',lambda s:apply_action(s,'import',{'state':self.seed,'confirm':'RESTORE'}))
        self.assertEqual(self.hub.transactions()['total'],1)

    def test_full_export_restore_preserves_data_and_checkpoint(self):
        self.sync()
        self.hub.map_account('source-bank','bank',1)
        export=self.store.export()
        other=Store(Path(self.temp.name)/'other.sqlite')
        other.mutate(0,'import',lambda s:apply_action(s,'import',{'state':export}))
        self.assertEqual(other.export(),export)
        changed=copy.deepcopy(export)
        changed['moneyhub']['transactions'][0]['amount']=4
        self.store.mutate(1,'import',lambda s:apply_action(s,'import',{'state':changed}))
        backup=self.store.backup(self.store.backups()[0]['id'])
        self.assertEqual(backup,export)
        self.assertNotIn('moneyhub',self.store.read()[1])
        self.assertNotIn('csrf_token',json.dumps(export))

    def test_invalid_restore_rolls_back_snapshot_and_provider_tables(self):
        self.sync()
        export=self.store.export()
        broken=copy.deepcopy(export)
        broken['moneyhub']['mappings']=[{'uid':'source-bank','account_id':'nonexistent','multiplier':1}]
        with self.assertRaises(LifeStageError):
            self.store.mutate(1,'import',lambda s:apply_action(s,'import',{'state':broken}))
        self.assertEqual(self.store.export(),export)

    def test_concurrent_sync_rejected_and_owner_isolated(self):
        self.hub.lock.acquire()
        try:
            with self.assertRaises(LifeStageError):
                self.hub.start_sync(today().isoformat(),today().isoformat())
        finally:
            self.hub.lock.release()
        self.sync()
        self.client.owner_hash='another-person'
        self.sync()
        self.assertFalse(self.client.connected)
        self.assertEqual(self.hub.transactions()['total'],1)

    def test_saved_login_not_returned_or_exported(self):
        self.hub.saved_email='example@example.test'
        self.hub.saved_password='saved-fixture-password'
        received=[]
        self.client.login=lambda email,password:received.append((email,password)) or {'needs_code':True}
        self.hub.authenticate({'email':'ignored@example.test','password':'ignored'})
        self.assertEqual(received,[('example@example.test','saved-fixture-password')])
        self.assertTrue(self.hub.status()['saved_login'])
        self.assertNotIn('saved-fixture-password',json.dumps(self.hub.status()))
        self.assertNotIn('saved-fixture-password',json.dumps(self.store.export()))

    def test_expired_session_keeps_imports_and_requests_reauthentication(self):
        self.sync()
        def expired(*args,**kwargs):
            raise Reauthenticate('Session expired.')
        self.client.records=expired
        self.sync()
        self.assertFalse(self.hub.status()['connected'])
        self.assertIn('expired',self.hub.status()['job']['error'])
        self.assertEqual(self.hub.transactions()['total'],1)

    def test_search_treats_sql_as_text(self):
        self.sync()
        self.assertEqual(self.hub.transactions("' OR 1=1 --")['total'],0)
        self.assertEqual(self.hub.transactions('EXAMPLE')['total'],1)


class LegacyUpgradeTests(unittest.TestCase):
    def test_upgrade_retains_old_data_once_and_restore_does_not_resurrect_it(self):
        with tempfile.TemporaryDirectory() as root:
            path=Path(root)/'money.sqlite'
            source=FakeClient()
            with sqlite3.connect(path) as con:
                con.execute('CREATE TABLE moneyhub_accounts(uid TEXT PRIMARY KEY, active INTEGER, pulled TEXT, body TEXT)')
                con.execute('CREATE TABLE moneyhub_transactions(uid TEXT PRIMARY KEY, account_uid TEXT, txn_date TEXT, modified TEXT, deleted INTEGER, pulled TEXT, body TEXT)')
                con.execute('CREATE TABLE moneyhub_settings(id INTEGER PRIMARY KEY, email TEXT, tenant_id TEXT, device_id TEXT)')
                con.execute('CREATE TABLE moneyhub_imports(id INTEGER PRIMARY KEY, pulled TEXT, start_date TEXT, end_date TEXT, account_count INTEGER, transaction_count INTEGER)')
                con.execute('INSERT INTO moneyhub_accounts VALUES(?,?,?,?)',('source-bank',1,'2026-10-08',json.dumps(source.accounts[0])))
                con.execute('INSERT INTO moneyhub_transactions VALUES(?,?,?,?,?,?,?)',('tx-1','source-bank','2026-10-08','',0,'2026-10-08',json.dumps(source.txns[0])))
                con.execute('INSERT INTO moneyhub_settings VALUES(1,?,?,?)',('example@example.test','public-tenant','device'))
                con.execute('INSERT INTO moneyhub_imports VALUES(1,?,?,?,?,?)',('2026-10-08T12:00:00+00:00','2026-07-01','2026-10-08',1,1))
            store=Store(path)
            first=store.export()
            self.assertEqual(len(first['moneyhub']['transactions']),1)
            self.assertEqual(len(first['moneyhub']['accounts']),1)
            self.assertEqual(first['moneyhub']['meta']['last_range']['start'],'2026-07-01')
            self.assertEqual(Store(path).export(),first)
            first['moneyhub']['transactions']=[]
            store.mutate(0,'import',lambda s:apply_action(s,'import',{'state':first}))
            self.assertEqual(Store(path).export()['moneyhub']['transactions'],[])
            with sqlite3.connect(path) as con:
                self.assertEqual(con.execute('SELECT count(*) FROM moneyhub_transactions').fetchone()[0],1)



class ClientTests(unittest.TestCase):
    def test_auth_error_feedback_is_redacted(self):
        self.assertIn('locked',login_error({'message':'Account is locked','email':'private@example.test'}))
        self.assertIn('limiting',login_error({'code':'TooManyRequestsError'}))
        self.assertIn('expired',login_error({'data':{'code':'token_expired'}}))
        self.assertIn('rejected',login_error({'error':{'code':'invalid_request'}}))
        self.assertIsNone(login_error({'loginToken':'private-fixture-token'}))
        self.assertNotIn('private@example.test',login_error({'message':'Account locked: private@example.test'}))


    def test_session_roundtrip_excludes_password_and_challenge(self):
        with tempfile.TemporaryDirectory() as root:
            path=Path(root)/'session.json'
            client=LifeStageClient(path)
            client.owner_hash='fixture-owner'
            client.csrf_token='fixture-csrf'
            client.login_token='must-not-persist'
            client.cookies.set_cookie(Cookie(0,'session','fixture-cookie',None,False,'asm.wpsa-app.com',True,False,'/',True,True,None,True,None,None,{}))
            client.save()
            saved=path.read_text()
            self.assertNotIn('must-not-persist',saved)
            restored=LifeStageClient(path)
            self.assertTrue(restored.connected)
            self.assertEqual(restored.device_id,client.device_id)
            self.assertEqual(next(iter(restored.cookies)).value,'fixture-cookie')
            self.assertEqual(path.stat().st_mode & 0o777,0o600)
            restored.forget()
            self.assertFalse(path.exists())

    def test_two_factor_gate_requires_authenticated_probe(self):
        with tempfile.TemporaryDirectory() as root:
            client=LifeStageClient(Path(root)/'session.json')
            calls=[]
            def transport(method,path,data=None,params=None):
                calls.append((method,path,data))
                client.csrf_token='fixture-csrf'
                if len(calls)==1:return {'data':{'loginToken':'fixture-challenge'}}
                if path=='/apiv2/accounts':return {'data':{'result':[],'meta':{}}}
                return {'email':'example@example.test'}
            client.api_call=transport
            self.assertTrue(client.login('example@example.test','fixture-password')['needs_code'])
            self.assertFalse(client.session_path.exists())
            self.assertNotIn('password',calls[0][2])
            self.assertFalse(client.verify('123456')['needs_code'])
            self.assertEqual(calls[1][2]['loginToken'],'fixture-challenge')
            self.assertEqual(calls[-1][1],'/apiv2/accounts')
            self.assertTrue(client.session_path.exists())

    def test_unknown_pagination_cannot_silently_truncate(self):
        with tempfile.TemporaryDirectory() as root:
            client=LifeStageClient(Path(root)/'session.json')
            client.api_call=lambda *a,**kw:{'data':{'result':[],'meta':{'next':'page-2'}}}
            with self.assertRaises(LifeStageError):client.records('/apiv2/accounts')

    def test_no_redirect_or_arbitrary_endpoint(self):
        with tempfile.TemporaryDirectory() as root:
            client=LifeStageClient(Path(root)/'session.json')
            with self.assertRaises(LifeStageError):client.api_call('GET','https://untrusted.test')
            with self.assertRaises(Reauthenticate):NoRedirects().redirect_request(None,None,302,'',{},'https://untrusted.test')


if __name__=='__main__':
    unittest.main()
