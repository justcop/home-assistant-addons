"""Read public LifeStage static category definitions without executing JavaScript.

The consumer UI uses numeric uid/key/categoryGroup records embedded in its
public assets, unlike the enterprise UUID catalogue. No session is used.
"""
from html.parser import HTMLParser
import json
import re
import time
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
from lifestage import LifeStageError

ORIGIN='https://wpsa-app.com'
MAX_ASSET=24*1024*1024
MAX_TOTAL=64*1024*1024
MAX_SCRIPTS=120

# Verified against public LifeStage asset 1673b1619991db690d87.js and
# the official Moneyhub standard-categories reference on 2026-12-08.
# Only IDs, keys and groups are retained; current labels come from the reference.
VERIFIED_ROWS=[
  {
    "uid": "1",
    "key": "uncategorized",
    "categoryGroup": "10"
  },
  {
    "uid": "2",
    "key": "automotive",
    "categoryGroup": "14"
  },
  {
    "uid": "3",
    "key": "charitable",
    "categoryGroup": "5"
  },
  {
    "uid": "4",
    "key": "child",
    "categoryGroup": "8"
  },
  {
    "uid": "5",
    "key": "clothing",
    "categoryGroup": "8"
  },
  {
    "uid": "6",
    "key": "education",
    "categoryGroup": "8"
  },
  {
    "uid": "7",
    "key": "entertainment",
    "categoryGroup": "4"
  },
  {
    "uid": "8",
    "key": "gasoline",
    "categoryGroup": "14"
  },
  {
    "uid": "9",
    "key": "gifts",
    "categoryGroup": "5"
  },
  {
    "uid": "10",
    "key": "groceries",
    "categoryGroup": "6"
  },
  {
    "uid": "11",
    "key": "healthcare",
    "categoryGroup": "7"
  },
  {
    "uid": "12",
    "key": "homeMaintenance",
    "categoryGroup": "8"
  },
  {
    "uid": "13",
    "key": "homeImprovement",
    "categoryGroup": "8"
  },
  {
    "uid": "14",
    "key": "insurance",
    "categoryGroup": "1"
  },
  {
    "uid": "15",
    "key": "cable",
    "categoryGroup": "1"
  },
  {
    "uid": "16",
    "key": "online",
    "categoryGroup": "1"
  },
  {
    "uid": "17",
    "key": "loans",
    "categoryGroup": "15"
  },
  {
    "uid": "18",
    "key": "mortgages",
    "categoryGroup": "15"
  },
  {
    "uid": "19",
    "key": "other",
    "categoryGroup": "10"
  },
  {
    "uid": "20",
    "key": "personal",
    "categoryGroup": "7"
  },
  {
    "uid": "21",
    "key": "rent",
    "categoryGroup": "11"
  },
  {
    "uid": "22",
    "key": "restaurants",
    "categoryGroup": "4"
  },
  {
    "uid": "23",
    "key": "travel",
    "categoryGroup": "14"
  },
  {
    "uid": "24",
    "key": "service",
    "categoryGroup": "1"
  },
  {
    "uid": "25",
    "key": "ATM",
    "categoryGroup": "3"
  },
  {
    "uid": "26",
    "key": "credit",
    "categoryGroup": "13"
  },
  {
    "uid": "27",
    "key": "deposits",
    "categoryGroup": "9"
  },
  {
    "uid": "28",
    "key": "transfers",
    "categoryGroup": "13"
  },
  {
    "uid": "29",
    "key": "paychecks",
    "categoryGroup": "9"
  },
  {
    "uid": "30",
    "key": "investment",
    "categoryGroup": "9"
  },
  {
    "uid": "31",
    "key": "retirement",
    "categoryGroup": "9"
  },
  {
    "uid": "32",
    "key": "other-income",
    "categoryGroup": "9"
  },
  {
    "uid": "33",
    "key": "cheques",
    "categoryGroup": "10"
  },
  {
    "uid": "34",
    "key": "hobbies",
    "categoryGroup": "4"
  },
  {
    "uid": "35",
    "key": "other-bills",
    "categoryGroup": "1"
  },
  {
    "uid": "36",
    "key": "securities",
    "categoryGroup": "13"
  },
  {
    "uid": "37",
    "key": "taxes",
    "categoryGroup": "12"
  },
  {
    "uid": "38",
    "key": "telephone",
    "categoryGroup": "1"
  },
  {
    "uid": "39",
    "key": "utilities",
    "categoryGroup": "1"
  },
  {
    "uid": "40",
    "key": "savings",
    "categoryGroup": "13"
  },
  {
    "uid": "41",
    "key": "pension-contributions",
    "categoryGroup": "13"
  },
  {
    "uid": "42",
    "key": "pets",
    "categoryGroup": "8"
  },
  {
    "uid": "43",
    "key": "electronics",
    "categoryGroup": "8"
  },
  {
    "uid": "44",
    "key": "general",
    "categoryGroup": "6"
  },
  {
    "uid": "45",
    "key": "office-supplies",
    "categoryGroup": "2"
  },
  {
    "uid": "92",
    "key": "consulting",
    "categoryGroup": "9"
  },
  {
    "uid": "94",
    "key": "sales",
    "categoryGroup": "9"
  },
  {
    "uid": "96",
    "key": "interest",
    "categoryGroup": "9"
  },
  {
    "uid": "98",
    "key": "services",
    "categoryGroup": "9"
  },
  {
    "uid": "100",
    "key": "advertising",
    "categoryGroup": "2"
  },
  {
    "uid": "102",
    "key": "business",
    "categoryGroup": "2"
  },
  {
    "uid": "104",
    "key": "postage",
    "categoryGroup": "2"
  },
  {
    "uid": "106",
    "key": "printing",
    "categoryGroup": "2"
  },
  {
    "uid": "108",
    "key": "dues",
    "categoryGroup": "4"
  },
  {
    "uid": "110",
    "key": "office-maintenance",
    "categoryGroup": "2"
  },
  {
    "uid": "112",
    "key": "wages",
    "categoryGroup": "2"
  },
  {
    "uid": "114",
    "key": "expense",
    "categoryGroup": "9"
  },
  {
    "uid": "115",
    "key": "benefits",
    "categoryGroup": "9"
  },
  {
    "uid": "116",
    "key": "rental-income",
    "categoryGroup": "9"
  },
  {
    "uid": "117",
    "key": "pension-withdrawals",
    "categoryGroup": "13"
  },
  {
    "uid": "118",
    "key": "investments",
    "categoryGroup": "13"
  },
  {
    "uid": "119",
    "key": "gambling",
    "categoryGroup": "4"
  },
  {
    "uid": "120",
    "key": "dividends",
    "categoryGroup": "9"
  },
  {
    "uid": "255",
    "key": "rewards",
    "categoryGroup": "9"
  }
]

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None

class Scripts(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths=[]
    def handle_starttag(self,tag,attrs):
        attrs=dict(attrs)
        if tag=='script' and attrs.get('src'):
            self.paths.append(attrs['src'])
        if tag=='link' and attrs.get('rel') in ('preload','modulepreload') and (attrs.get('as')=='script' or attrs.get('rel')=='modulepreload') and attrs.get('href'):
            self.paths.append(attrs['href'])

def public_asset(path):
    url=urljoin(ORIGIN+'/',path)
    parsed=urlsplit(url)
    if parsed.scheme!='https' or parsed.netloc!='wpsa-app.com' or parsed.username or parsed.password or parsed.fragment:
        raise LifeStageError('Unexpected public category asset URL.')
    if parsed.path!='/' and not parsed.path.endswith('.js'):
        raise LifeStageError('Unexpected public category asset type.')
    with build_opener(NoRedirect()).open(Request(url,headers={'Accept':'text/html,application/javascript,*/*'}),timeout=8) as response:
        body=response.read(MAX_ASSET+1)
        if len(body)>MAX_ASSET:
            raise LifeStageError('Public category asset is too large.')
        return body.decode('utf-8')

# Only literal scalar fields are extracted, never JS expressions or executed.
OBJECT=re.compile(r'\{[^{}]{0,900}\}')
def scalar(obj,name):
    match=re.search(r'(?:^|[,\{])\s*["\']?'+re.escape(name)+r'["\']?\s*:\s*(?:"([^"]*)"|\'([^\']*)\'|(\d+))\s*(?=[,}])',obj)
    return next((v for v in match.groups() if v is not None),None) if match else None

def key_normalised(key):
    return re.sub(r'[^a-z0-9]','',str(key).lower())

def literal_rows(source):
    # Some webpack data modules use JSON.parse with escaped quotation marks.
    # Inspect the plain form and the unescaped quotation form as data only.
    for version in (source,source.replace('\\\"','"').replace("\\'","'")):
        for obj in OBJECT.finditer(version):
            raw=obj.group(0)
            if 'categoryGroup' not in raw or 'uid' not in raw or 'key' not in raw:
                continue
            uid=scalar(raw,'uid')
            group=scalar(raw,'categoryGroup')
            key=scalar(raw,'key')
            if uid and uid.isdigit() and group and group.isdigit() and key and re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,80}',key):
                yield {'uid':uid,'key':key,'categoryGroup':group}

def decode_catalogue(sources, reference):
    # Cross-check literal consumer keys and groups with the official public
    # reference. Never associate a numeric ID with a label by payment text.
    names={}
    for row in reference:
        key=row.get('key')
        group=row.get('categoryGroup',row.get('group',row.get('categoryGroupId')))
        if key is None or group is None:
            continue
        group=str(group).removeprefix('group:').removeprefix('group-')
        name=row.get('name') or row.get('friendlyName') or str(key).replace('-',' ').replace('_',' ').capitalize()
        names[(key_normalised(key),group)]=name
    found={}
    matched=set()
    for source in sources:
        for row in literal_rows(source):
            ident=row['uid']
            pair=(key_normalised(row['key']),row['categoryGroup'])
            if pair not in names:
                continue
            entry={'uid':ident,'key':row['key'],'categoryGroup':row['categoryGroup'],'name':names[pair]}
            if ident in found and found[ident]!=entry:
                raise LifeStageError('Conflicting numeric category definitions.')
            found[ident]=entry
            matched.add(pair)
    # A few incidental matches are insufficient evidence of a catalogue.
    # Require most standard categories from the public reference.
    if len(matched)<max(20,int(len(names)*0.75)):
        raise LifeStageError('Could not locate complete numeric LifeStage category definitions.')
    return list(found.values())

def fetch_catalogue(reference, fetch=public_asset):
    if fetch is public_asset:
        try:
            return decode_catalogue([json.dumps(VERIFIED_ROWS)],reference)
        except LifeStageError:
            pass
    page=fetch('/')
    parser=Scripts()
    parser.feed(page)
    paths=list(dict.fromkeys(parser.paths))
    sources=[]
    total=0
    started=time.monotonic()
    for path in paths[:MAX_SCRIPTS]:
        if time.monotonic()-started>35:
            break
        try:
            data=fetch(path)
        except (OSError,ValueError,LifeStageError):
            continue
        total+=len(data.encode('utf-8'))
        if total>MAX_TOTAL:
            break
        sources.append(data)
        try:
            return decode_catalogue(sources,reference)
        except LifeStageError:
            pass
    return decode_catalogue(sources,reference)
