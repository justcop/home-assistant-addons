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
MAX_SCRIPTS=20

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
