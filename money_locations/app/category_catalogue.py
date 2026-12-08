"""Read-only category catalogues; retain provider IDs, never infer labels from payments."""
import json
from urllib.request import Request, build_opener, HTTPRedirectHandler
from lifestage import LifeStageError
from consumer_categories import fetch_catalogue

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def records(payload, key):
    if isinstance(payload, dict):
        if payload.get('links', {}).get('next') or payload.get('nextPagePath'):
            raise LifeStageError('Category catalogue has unsupported pagination.')
        payload=payload.get('data',payload.get(key))
    if isinstance(payload, dict):
        if payload.get('meta') or payload.get('nextPagePath'):
            raise LifeStageError('Category catalogue has unsupported pagination.')
        payload=payload.get('result',payload.get(key))
    if not isinstance(payload,list) or len(payload)>10000:
        raise LifeStageError('Invalid category catalogue response.')
    return payload

def category_id(value):
    if type(value) not in (str,int) or not str(value).strip() or len(str(value))>200:
        raise LifeStageError('Invalid category ID.')
    return str(value)

def label(row):
    name=row.get('name') or row.get('friendlyName') or row.get('key')
    if not isinstance(name,str) or not name.strip() or len(name)>500:
        raise LifeStageError('Invalid category name.')
    return name if row.get('name') or row.get('friendlyName') else name.replace('-',' ').replace('_',' ').capitalize()

def public_reference(resource):
    # Public reference data only: no account/session information leaves LifeStage.
    if resource not in ('standard-categories','standard-category-groups'):
        raise ValueError('Unsupported reference resource.')
    url='https://api.moneyhub.co.uk/v2.0/'+resource
    with build_opener(NoRedirect()).open(Request(url,headers={'Accept':'application/json'}),timeout=8) as response:
        body=response.read(2*1024*1024+1)
        if len(body)>2*1024*1024:
            raise LifeStageError('Category catalogue is too large.')
        return json.loads(body)

def group_id(value):
    return category_id(value).removeprefix('group:').removeprefix('group-')

def normalise_groups(rows):
    groups={}
    for row in rows:
        if not isinstance(row,dict):
            raise LifeStageError('Invalid category group.')
        ident=group_id(row.get('uid',row.get('id')))
        if ident in groups:
            raise LifeStageError('Duplicate category group ID.')
        groups[ident]=label(row)
    return groups

def normalise_categories(rows, custom=False):
    categories={}
    for row in rows:
        if not isinstance(row,dict):
            raise LifeStageError('Invalid category record.')
        if row.get('deleted'):
            continue
        ident=category_id(row.get('uid',row.get('categoryId',row.get('id'))))
        if custom:
            ident=ident.removeprefix('cus:')
        group=row.get('categoryGroup',row.get('group',row.get('categoryGroupId')))
        group=group_id(group) if group is not None else ''
        item={'id':ident,'name':label(row),'group_id':group,'custom':custom}
        ids=[ident]
        if not custom:
            # A public API ID may differ from a consumer ID. Only use aliases
            # explicitly supplied by the catalogue, never inferred by name.
            for field in ('uid','legacyId','legacyCategoryId','categoryId','id'):
                if row.get(field) is not None:
                    ids.append(category_id(row[field]))
        for alias in set(ids):
            entry=dict(item,id=alias)
            if alias in categories and categories[alias]!=entry:
                raise LifeStageError('Conflicting category IDs.')
            categories[alias]=entry
    return list(categories.values())

def refresh(client, previous, reference=public_reference, consumer=None):
    result=dict(previous)
    errors={}
    if consumer is None and reference is public_reference:
        consumer=fetch_catalogue
    try:
        raw=records(reference('standard-categories'),'categories')
        standard=normalise_categories(raw)
        if not standard:
            raise LifeStageError('Empty standard catalogue.')
        if consumer is not None:
            try:
                numeric=normalise_categories(consumer(raw))
                if not numeric or any(not c['id'].isdigit() for c in numeric):
                    raise LifeStageError('Invalid numeric standard category catalogue.')
                # Retain enterprise references for old imports, but map using
                # actual consumer IDs. The consumer definitions take precedence.
                merged={c['id']:c for c in standard}
                merged.update({c['id']:c for c in numeric})
                standard=list(merged.values())
            except (LifeStageError,OSError,ValueError,TypeError,KeyError,AttributeError) as exc:
                # Keep verified numeric definitions from a prior successful
                # consumer catalogue; never replace them with UUID guesses.
                merged={c['id']:c for c in standard}
                merged.update({c['id']:c for c in previous.get('standard',[]) if c['id'].isdigit()})
                standard=list(merged.values())
                errors['standard']='Could not retrieve numeric standard categories from LifeStage public assets. Last verified IDs retained.'
        result['standard']=standard
    except (LifeStageError,OSError,ValueError,TypeError,KeyError,AttributeError):
        errors['standard']='Could not refresh standard category data.'
    for name, fetch in (
        ('groups',lambda:normalise_groups(records(reference('standard-category-groups'),'categoryGroups'))),
        ('custom',lambda:normalise_categories(records(client.api_call('GET','/apiV2/customCategories'),'customCategories'),True)),
    ):
        try:
            value=fetch()
            if name!='custom' and not value:
                raise LifeStageError('Empty standard catalogue.')
            result[name]=value
        except (LifeStageError, OSError, ValueError, TypeError, KeyError, AttributeError):
            errors[name]='Could not refresh '+name+' category data.'
    result['errors']=errors
    return result

def entries(catalogue, observed=()):
    groups=catalogue.get('groups',{})
    by_id={c['id']:dict(c,group=groups.get(c['group_id'],'Group '+c['group_id'] if c['group_id'] else '')) 
           for c in catalogue.get('standard',[])+catalogue.get('custom',[])}
    for ident in observed:
        if ident and ident not in by_id:
            by_id[ident]={'id':ident,'name':'Unresolved category '+ident,'group':'Unresolved','custom':False,'unresolved':True}
    return sorted(by_id.values(),key=lambda c:(c['group'].casefold(),c['name'].casefold(),c['id']))

def validate_saved(catalogue):
    if not isinstance(catalogue,dict):
        raise LifeStageError('Invalid saved category catalogue.')
    groups=catalogue.get('groups',{})
    if not isinstance(groups,dict) or len(groups)>10000:
        raise LifeStageError('Invalid saved category groups.')
    for ident,name in groups.items():
        category_id(ident)
        if not isinstance(name,str) or not name or len(name)>500:
            raise LifeStageError('Invalid saved category group name.')
    for kind in ('standard','custom'):
        rows=catalogue.get(kind,[])
        if not isinstance(rows,list) or len(rows)>20000:
            raise LifeStageError('Invalid saved categories.')
        seen=set()
        for row in rows:
            if not isinstance(row,dict) or not isinstance(row.get('id'),str) or not isinstance(row.get('group_id'),str):
                raise LifeStageError('Invalid saved category.')
            ident=category_id(row['id'])
            if ident in seen or type(row.get('custom')) is not bool or row['custom']!=(kind=='custom'):
                raise LifeStageError('Invalid saved category ID or type.')
            seen.add(ident)
            if not isinstance(row.get('name'),str) or not row['name'] or len(row['name'])>500:
                raise LifeStageError('Invalid saved category name.')
            if row['group_id']:
                group_id(row['group_id'])
    errors=catalogue.get('errors',{})
    if not isinstance(errors,dict) or any(k not in ('standard','custom','groups') or not isinstance(v,str) or len(v)>500 for k,v in errors.items()):
        raise LifeStageError('Invalid saved category errors.')
    if catalogue.get('last_sync') is not None:
        from datetime import datetime
        try:
            datetime.fromisoformat(catalogue['last_sync'])
        except (ValueError,TypeError):
            raise LifeStageError('Invalid saved category sync date.') from None
