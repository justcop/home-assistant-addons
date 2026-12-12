"""Bulk matching must fail closed, retain diagnostic reasons, and stay account-scoped."""
import time

from app.matching import candidate
from app.spotify_matching import SpotifyMatching, current_failures, report_text
from conftest import ALBUM, post


class FakeSpotify:
    connected = True
    market = 'GB'

    def __init__(self, source):
        self.source = source
        self.calls = 0

    def candidates(self, album, broad=False):
        self.calls += 1
        return [candidate(album, self.source)]

    def album(self, identifier):
        assert identifier == self.source['id']
        return self.source


def source_album(first='Opening', second='Closing'):
    return {'id': 's'*22, 'name': 'The Album', 'release_date': '2007-04-18',
            'all_tracks': [
                {'id': 'a'*22, 'name': first, 'duration_ms': 180000,
                 'artists': [{'name': 'The Artist'}], 'is_playable': True},
                {'id': 'b'*22, 'name': second, 'duration_ms': 240000,
                 'artists': [{'name': 'The Artist'}], 'is_playable': True}]}


def fake_original_releases(application, monkeypatch):
    from conftest import RELEASE
    musicbrainz=application.extensions['musicbrainz']
    release={'id': RELEASE, 'title':'The Album', 'status':'Official',
        'date':'2007-04-18', 'country':'GB', 'release-group':{'id':ALBUM},
        'media':[{'position':1,'format':'CD','track-count':2,'tracks':[
            {'position':1,'title':'Opening','length':180000,
             'recording':{'title':'Opening','id':'rec-1','length':180000}},
            {'position':2,'title':'Closing','length':240000,
             'recording':{'title':'Closing','id':'rec-2','length':240000}}]}]}
    monkeypatch.setattr(musicbrainz,'releases',lambda album_id:[release])
    monkeypatch.setattr(musicbrainz,'get',lambda entity,params=None:release)
    return release


def completed(manager, store):
    for _ in range(300):
        job = manager.status('owner', store)['job']
        if job and job['state'] != 'running':
            return job
        time.sleep(.01)
    raise AssertionError('Background Spotify matching did not finish')


def test_verified_bulk_match_saves_tracks_but_does_not_review_album(application, monkeypatch):
    store = application.extensions['store']
    store.shelf(ALBUM, True)
    matcher, spotify = SpotifyMatching(), FakeSpotify(source_album())
    fake_original_releases(application,monkeypatch)
    application.extensions['playable_releases'].spotify=spotify
    started = matcher.start('owner', store, spotify, application.extensions['playable_releases'])
    assert started['total'] == 1
    job = completed(matcher, store)
    assert job['state'] == 'complete' and job['matched'] == 1
    assert job['unmatched'] == 0
    album = store.album(ALBUM)
    assert album['spotify_album_id'] == 's'*22
    assert [t['verified'] for t in album['tracks']] == [1, 1]
    assert album['canonical_reviewed'] == 0
    assert current_failures(store) == {}
    assert matcher.ensure_started('owner', store, spotify, application.extensions['playable_releases']) is None


def test_partial_candidates_are_reported_and_never_persisted(application, monkeypatch):
    store = application.extensions['store']
    store.shelf(ALBUM, True)
    playable = application.extensions['playable_releases']
    monkeypatch.setattr(playable, 'enrich_probe', lambda album, assessment: album)
    spotify, matcher = FakeSpotify(source_album(first='Opening - Live')), SpotifyMatching()
    fake_original_releases(application,monkeypatch)
    playable.spotify=spotify
    matcher.start('owner', store, spotify, playable)
    job = completed(matcher, store)
    assert job['unmatched'] == 1 and job['matched'] == 0
    album = store.album(ALBUM)
    assert album['spotify_album_id'] is None
    assert album['tracks']==[], 'An unverified imported tracklist must not remain canonical'
    assert album['release_id'] is None
    report = report_text(store, job)
    assert 'The Artist — The Album' in report
    assert 'Opening' in report
    assert 'recording_version_mismatch' in report
    assert '1/2 verified' in report
    # Failed unchanged albums are not repeatedly auto-scanned on navigation.
    assert matcher.pending(store, spotify) == []
    assert matcher.pending(store, spotify, force=True) == [ALBUM]



def test_invalid_manual_track_choices_are_replaced_with_complete_edition(application, monkeypatch):
    store=application.extensions['store']
    store.shelf(ALBUM, True)
    # One manual Spotify choice in an otherwise incomplete release cannot
    # block a complete official Spotify-compatible MusicBrainz release.
    store.mapping(ALBUM,candidate(store.album(ALBUM),source_album(first='Opening - Live')),manual=True)
    before=store.album(ALBUM)
    assert before['tracks'][1]['method']=='manual'
    fake_original_releases(application,monkeypatch)
    spotify, matcher=FakeSpotify(source_album()),SpotifyMatching()
    playable=application.extensions['playable_releases']
    playable.spotify=spotify
    matcher.start('owner',store,spotify,playable)
    job=completed(matcher,store)
    assert job['matched']==1 and job['unmatched']==0
    selected=store.album(ALBUM)
    assert selected['on_shelf'] and selected['playable']
    assert selected['release_id']==before['release_id']
    assert selected['canonical_reviewed']==0
    assert [t['spotify_id'] for t in selected['tracks']]==['a'*22,'b'*22]
    assert all(t['method']=='automatic' for t in selected['tracks'])
    assert not current_failures(store)


def test_reviewed_manual_edition_without_spotify_match_is_wiped(application,monkeypatch):
    store=application.extensions['store']
    store.shelf(ALBUM,True)
    with store.connect() as db:
        db.execute('UPDATE albums SET canonical_reviewed=1 WHERE id=?',(ALBUM,))
    store.mapping(ALBUM,candidate(store.album(ALBUM),source_album(first='Opening - Live')),manual=True)
    before=store.album(ALBUM)
    assert before['canonical_reviewed'] and any(t['method']=='manual' for t in before['tracks'])
    fake_original_releases(application,monkeypatch)
    spotify=FakeSpotify(source_album(first='Opening - Live'))
    playable=application.extensions['playable_releases']
    monkeypatch.setattr(playable,'enrich_probe',lambda probe, assessment:probe)
    playable.spotify=spotify
    matcher=SpotifyMatching()
    matcher.start('owner',store,spotify,playable)
    job=completed(matcher,store)
    assert job['matched']==0 and job['unmatched']==1
    cleared=store.album(ALBUM)
    assert cleared['on_shelf']
    assert not cleared['playable'] and cleared['tracks']==[]
    assert cleared['release_id'] is None
    assert cleared['spotify_album_id'] is None
    assert cleared['canonical_reviewed']==0
    assert current_failures(store)[ALBUM]['previous_manual_selection_cleared'] is True
    assert matcher.pending(store,spotify)==[]
    assert matcher.pending(store,spotify,force=True)==[ALBUM]


def test_reviewed_canonical_edition_remains_reviewed_when_fully_matched(application,monkeypatch):
    from conftest import RELEASE
    store=application.extensions['store']
    store.shelf(ALBUM,True)
    with store.connect() as db:
        db.execute('UPDATE albums SET canonical_reviewed=1 WHERE id=?',(ALBUM,))
    store.mapping(ALBUM,candidate(store.album(ALBUM),source_album(first='Opening - Live')),manual=True)
    fake_original_releases(application,monkeypatch)
    spotify=FakeSpotify(source_album())
    playable=application.extensions['playable_releases']
    playable.spotify=spotify
    matcher=SpotifyMatching()
    matcher.start('owner',store,spotify,playable)
    job=completed(matcher,store)
    assert job['matched']==1
    reviewed=store.album(ALBUM)
    assert reviewed['on_shelf'] and reviewed['playable']
    assert reviewed['canonical_reviewed']==1
    assert reviewed['release_id']==RELEASE


def test_reviewed_replacement_edition_requires_new_confirmation(application,monkeypatch):
    from conftest import RELEASE
    store=application.extensions['store']
    store.shelf(ALBUM,True)
    with store.connect() as db:
        db.execute('UPDATE albums SET canonical_reviewed=1 WHERE id=?',(ALBUM,))
    store.mapping(ALBUM,candidate(store.album(ALBUM),source_album(first='Opening - Live')),manual=True)
    mb=application.extensions['musicbrainz']
    alternative='77777777-7777-4777-8777-777777777777'
    base=fake_original_releases(application,monkeypatch)
    new={**base,'id':alternative,'date':'2007-04-19'}
    old={**base,'media':[dict(base['media'][0],
        **{'track-count':3,'tracks':base['media'][0]['tracks']+[
            {'position':3,'title':'Unreleased Demo','length':180000,
             'recording':{'title':'Unreleased Demo','id':'rec-3'}}]})]}
    monkeypatch.setattr(mb,'releases',lambda album_id:[old,new])
    monkeypatch.setattr(mb,'get',lambda entity,params=None:
                        old if entity=='release/'+old['id'] else new)
    spotify=FakeSpotify(source_album())
    playable=application.extensions['playable_releases']
    playable.spotify=spotify
    matcher=SpotifyMatching()
    matcher.start('owner',store,spotify,playable)
    job=completed(matcher,store)
    assert job['matched']==1
    selected=store.album(ALBUM)
    assert selected['playable'] and selected['on_shelf']
    assert selected['release_id']==alternative
    assert selected['canonical_reviewed']==0


def test_removed_or_fixed_album_drops_from_failure_report(application, monkeypatch):
    store = application.extensions['store']
    store.shelf(ALBUM, True)
    matcher, spotify = SpotifyMatching(), FakeSpotify(source_album(first='Opening - Live'))
    fake_original_releases(application,monkeypatch)
    application.extensions['playable_releases'].spotify=spotify
    monkeypatch.setattr(application.extensions['playable_releases'], 'enrich_probe', lambda a, c: a)
    matcher.start('owner', store, spotify, application.extensions['playable_releases'])
    completed(matcher, store)
    assert len(current_failures(store)) == 1
    store.shelf(ALBUM, False)
    assert current_failures(store) == {}
    assert 'No unresolved albums recorded.' in report_text(store, matcher.status('owner', store)['job'])


def test_bulk_routes_restrict_access_and_expose_copyable_report(application, client):
    assert client.get('/api/spotify/matching').status_code == 200
    result = client.get('/api/spotify/matching/report')
    assert result.status_code == 200
    assert 'text' in result.json
    assert post(client, '/api/spotify/matching', {}).status_code == 409



def test_report_distinguishes_out_of_order_track_from_arbitrary_fallback():
    from app.spotify_matching import failure
    from conftest import spotify_track
    titles=['Out of the Blue', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth']
    canonical=[{'position':i,'title':title,'duration_ms':180000}
               for i,title in enumerate(titles,1)]
    tracks=[spotify_track(title,str(i)*22,180000) for i,title in enumerate(titles,1)]
    source={'id':'x'*22,'name':'The Album','release_date':'1970',
            'all_tracks':tracks[1:]+tracks[:1]}
    album={'id':ALBUM,'title':'The Album','release_date':'1970',
           'artists':[{'name':'The Artist'}], 'tracks':canonical, 'on_shelf':True}
    best=candidate(album,source)
    assert best['verified']==5
    issue=failure(album,'Incomplete ordered album',best)
    assert issue['tracks'][0]['title']=='Out of the Blue'
    assert issue['tracks'][0]['reason']=='matching_track_out_of_order'
    assert issue['tracks'][0]['spotify_title']=='Out of the Blue'
    assert issue['tracks'][0]['spotify_position']==6
    unrelated=[spotify_track('Time to Relax','t'*22)]
    source['all_tracks']=unrelated
    issue=failure(album,'Incomplete ordered album',candidate(album,source))
    assert issue['tracks'][0]['reason']=='no_compatible_track_in_this_spotify_edition'
    assert not issue['tracks'][0]['spotify_title']


def test_spotify_album_title_only_search_recovers_split_artist_credits(application,monkeypatch):
    from conftest import spotify_track
    spotify=application.extensions['spotify']
    tracks=[{'position':i,'title':t,'duration_ms':180000} for i,t in
            enumerate(['These Days','The Crossing'],1)]
    album={'id':ALBUM,'title':'Heat, Dust & Dreams','release_date':'1993',
           'artists':[{'name':'Johnny Clegg and Savuka'}], 'tracks':tracks}
    joint=[spotify_track(t,str(i)*22) for i,t in enumerate(['These Days','The Crossing'],1)]
    for track in joint:
        track['artists']=[{'name':'Johnny Clegg'},{'name':'Savuka'}]
    source={'id':'h'*22,'name':'Heat Dust & Dreams',
            'release_date':'1993','all_tracks':joint}
    wrong={'id':'z'*22,'name':'Shadow Man'}
    calls=[]
    def api(method,path,params=None,body=None):
        assert path=='search'
        calls.append(params['q'])
        items=[{'id':'h'*22,'name':'Heat Dust & Dreams'}] if params['q'].startswith('album:"Heat, Dust & Dreams"') and 'artist:' not in params['q'] else [wrong]
        return {'albums':{'items':items,'next':None}}
    monkeypatch.setattr(spotify,'api',api)
    monkeypatch.setattr(spotify,'album',lambda identifier: source if identifier=='h'*22
                        else {'id':'z'*22,'name':'Shadow Man','release_date':'1993',
                              'all_tracks':[spotify_track('Unrelated','u'*22)]})
    choices=spotify.candidates(album,broad=True)
    assert choices[0]['id']=='h'*22
    assert choices[0]['verified']==2
    assert any(q.startswith('album:"Heat, Dust & Dreams"') and 'artist:' not in q for q in calls)



def test_background_verifies_alternate_release_after_unplayable_first_release(application, monkeypatch):
    from conftest import RELEASE
    store=application.extensions['store']
    store.shelf(ALBUM,True)
    assert store.clear_unverified_edition(ALBUM)
    spotify=FakeSpotify(source_album())
    playable=application.extensions['playable_releases']
    playable.spotify=spotify
    mb=application.extensions['musicbrainz']
    bonus='11111111-1111-4111-8111-111111111111'
    def release(identifier,bonus_track=False):
        tracks=[{'position':1,'title':'Opening','length':180000,
                 'recording':{'title':'Opening','id':'rec-1'}},
                {'position':2,'title':'Closing','length':240000,
                 'recording':{'title':'Closing','id':'rec-2'}}]
        if bonus_track:
            tracks.append({'position':3,'title':'Unreleased Demo','length':240000,
                           'recording':{'title':'Unreleased Demo','id':'rec-3'}})
        return {'id':identifier, 'title':'The Album','status':'Official',
                'date':'2007-04-18' if bonus_track else '2007-04-19',
                'country':'GB','release-group':{'id':ALBUM},
                'media':[{'position':1,'format':'CD','track-count':len(tracks),'tracks':tracks}]}
    variants=[release(bonus,True),release(RELEASE)]
    monkeypatch.setattr(mb,'releases',lambda album_id:variants)
    monkeypatch.setattr(mb,'get',lambda entity,params=None:
                        next(release for release in variants if entity=='release/'+release['id']))
    matcher=SpotifyMatching()
    matcher.start('owner',store,spotify,playable)
    job=completed(matcher,store)
    assert job['matched']==1
    saved=store.album(ALBUM)
    assert saved['release_id']==RELEASE
    assert len(saved['tracks'])==2
    assert saved['playable'] and not saved['canonical_reviewed']


def test_unresolved_album_stays_on_shelf_without_repopulating_unverified_tracks(application,client,monkeypatch):
    store=application.extensions['store']
    store.shelf(ALBUM,True)
    assert store.clear_unverified_edition(ALBUM)
    mb=application.extensions['musicbrainz']
    monkeypatch.setattr(mb,'ensure_tracks',lambda _id: (_ for _ in ()).throw(
        AssertionError('Must not repopulate unresolved shelf editions')))
    saved=client.get('/api/albums/'+ALBUM)
    assert saved.status_code==200
    assert saved.json['on_shelf'] is True
    assert saved.json['tracks']==[]
    assert saved.json['release_id'] is None


def test_unresolved_report_shows_spotify_album_and_musicbrainz_version_evidence(application):
    from app.spotify_matching import failure, FAILURES
    store=application.extensions['store']
    store.shelf(ALBUM,True)
    album=store.album(ALBUM)
    album['tracks'][0]['recording_title']='Opening (live)'
    choice=candidate(album,source_album())
    assert choice['verified']==1
    issue=failure(album,'No fully verified edition.',choice)
    store.set_setting(FAILURES,{ALBUM:issue})
    report=report_text(store,{'market':'GB','state':'complete'})
    assert 'Spotify candidate URL: https://open.spotify.com/album/' + 's'*22 in report
    assert 'MusicBrainz recording: Opening (live)' in report
    assert 'version labels: MusicBrainz=live, Spotify=unspecified' in report
    assert 'duration difference: 0 ms' in report


def test_background_import_prefers_original_tracklist_even_with_spotify_deluxe_bonus_tracks(
        application,monkeypatch):
    from conftest import spotify_track
    from app.matching import candidate
    from conftest import RELEASE
    store=application.extensions['store']
    store.shelf(ALBUM,True)
    assert store.clear_unverified_edition(ALBUM)
    musicbrainz=application.extensions['musicbrainz']
    playable=application.extensions['playable_releases']
    bonus_id='11111111-1111-4111-8111-111111111111'
    standard_names=[f'Song {i}' for i in range(1,11)]
    def make_release(identifier,deluxe=False):
        titles=standard_names+([f'Bonus {i}' for i in range(1,12)] if deluxe else [])
        return {'id':identifier,'title':'The Album'+(' (Deluxe Edition)' if deluxe else ''),
                'status':'Official','date':'2007-04-18','country':'GB',
                'release-group':{'id':ALBUM},
                'media':[{'position':1,'format':'CD','track-count':10,
                          'tracks':[{'position':i,'title':name,'length':180000,
                                     'recording':{'id':f'recording-{i}', 'title':name}}
                                    for i,name in enumerate(standard_names,1)]}]
                + ([{'position':2,'format':'CD','track-count':11,'tracks':[
                    {'position':i,'title':f'Bonus {i}','length':260000,
                     'recording':{'id':f'bonus-{i}','title':f'Bonus {i}'}}
                    for i in range(1,12)]}] if deluxe else [])}
    releases=[make_release(RELEASE),make_release(bonus_id,True)]
    monkeypatch.setattr(musicbrainz,'releases',lambda album_id:releases)
    monkeypatch.setattr(musicbrainz,'get',lambda entity,params=None:
                        next(r for r in releases if entity=='release/'+r['id']))
    all_spotify=[spotify_track(name,f'{i:02d}'*11,180000)
                 for i,name in enumerate(standard_names,1)]
    all_spotify += [spotify_track(f'Bonus {i}',f'{i+10:02d}'*11,260000)
                    for i in range(1,12)]
    spotify_source={'id':'s'*22,'name':'The Album (Deluxe Edition)',
                    'release_date':'2007','all_tracks':all_spotify}
    class SpotifyFixture:
        connected=True
        market='GB'
        def candidates(self,album,broad=False):
            return [candidate(album,spotify_source)]
        def album(self,identifier):
            return spotify_source
    spotify=SpotifyFixture()
    playable.spotify=spotify
    matcher=SpotifyMatching()
    matcher.start('owner',store,spotify,playable)
    job=completed(matcher,store)
    assert job['matched']==1 and job['unmatched']==0
    saved=store.album(ALBUM)
    assert saved['release_id']==RELEASE
    assert saved['spotify_album_id']==spotify_source['id']
    assert len(saved['tracks'])==10
    assert [t['title'] for t in saved['tracks']]==standard_names
    assert [t['spotify_id'] for t in saved['tracks']]==[
        t['id'] for t in all_spotify[:10]]
    assert all(t['verified'] for t in saved['tracks'])
    assert not saved['canonical_reviewed']


def test_bulk_import_rejects_fully_playable_deluxe_if_two_originals_disagree(
        application, monkeypatch):
    from conftest import spotify_track
    store=application.extensions['store']
    store.shelf(ALBUM,True)
    assert store.clear_unverified_edition(ALBUM)
    musicbrainz=application.extensions['musicbrainz']
    playable=application.extensions['playable_releases']
    from conftest import RELEASE
    ids=[RELEASE,'11111111-1111-4111-8111-111111111111',
         '22222222-2222-4222-8222-222222222222']
    def release(identifier,titles,deluxe=False):
        return {'id':identifier,'title':'The Album (Deluxe Edition)' if deluxe else 'The Album',
                'status':'Official','date':'2007-04-18','country':'GB',
                'release-group':{'id':ALBUM},
                'media':[{'position':1,'format':'CD','track-count':len(titles),
                          'tracks':[{'position':i,'title':name,'length':180000,
                                     'recording':{'title':name,'id':f'rec-{i}'}}
                                    for i,name in enumerate(titles,1)]}]}
    sources=[release(ids[0],['Opening','Original Closer']),
             release(ids[1],['Opening','Original Closer']),
             release(ids[2],['Opening','Bonus Remix','Closing'],True)]
    monkeypatch.setattr(musicbrainz,'releases',lambda identifier:sources)
    monkeypatch.setattr(musicbrainz,'get',lambda entity,params=None:
                        next(r for r in sources if entity=='release/'+r['id']))
    from app.matching import candidate
    spotify_album={'id':'z'*22,'name':'The Album (Deluxe Edition)',
                   'release_date':'2007',
                   'all_tracks':[spotify_track(name,f'{i:02d}'*11,180000)
                                 for i,name in enumerate(['Opening','Bonus Remix','Closing'],1)]}
    class SpotifyFixture:
        connected=True
        market='GB'
        def candidates(self,album,broad=False):
            return [candidate(album,spotify_album)]
        def album(self,identifier):
            return spotify_album
    spotify=SpotifyFixture()
    playable.spotify=spotify
    monkeypatch.setattr(playable,'enrich_probe',lambda a,b:a)
    assert candidate({'title':'The Album','release_date':'2007',
                      'artists':[{'name':'The Artist'}],
                      'tracks':[{'position':i,'title':name,'duration_ms':180000}
                                for i,name in enumerate(['Opening','Bonus Remix','Closing'],1)]},
                     spotify_album)['verified']==3
    manager=SpotifyMatching()
    manager.start('owner',store,spotify,playable)
    job=completed(manager,store)
    assert job['unmatched']==1
    still=store.album(ALBUM)
    assert still['on_shelf'] and still['tracks']==[]
    assert still['spotify_album_id'] is None


def test_background_picks_stable_winner_for_equally_ranked_distinct_recordings(application, monkeypatch):
    from conftest import spotify_track
    store = application.extensions['store']
    album = store.album(ALBUM)
    musicbrainz = application.extensions['musicbrainz']
    fake_original_releases(application, monkeypatch)
    first = source_album()
    second = {'id': 't'*22, 'name': 'The Album', 'release_date': first['release_date'],
              'all_tracks': [spotify_track('Opening', 'c'*22),
                             spotify_track('Closing', 'd'*22, 240000)]}

    class Alternatives:
        connected = True
        market = 'GB'

        def candidates(self, probe, broad=False):
            return [candidate(probe, first), candidate(probe, second)]

        def album(self, identifier):
            return {first['id']: first, second['id']: second}[identifier]

        def distinct_candidates(self, choices):
            return choices

    playable = application.extensions['playable_releases']
    playable.spotify = Alternatives()
    result, issue = SpotifyMatching._find_verified_edition(album, playable)
    from conftest import RELEASE
    assert result == (RELEASE, min(first['id'], second['id']))
    assert issue is None


def test_verified_automatic_expansion_is_rechecked_but_manual_choices_are_not():
    from app.spotify_matching import repair_candidate
    base={'on_shelf':True,'spotify_album_id':'a'*22,
          'spotify_album_name':'The Album (10th Anniversary Deluxe Edition)',
          'tracks':[{'spotify_id':'b'*22,'verified':True,'method':'automatic'}],
          'canonical_reviewed':False}
    assert repair_candidate(base)
    assert not repair_candidate({**base,'canonical_reviewed':True})
    assert not repair_candidate({**base,'playback_sides':[1,2]})
    assert not repair_candidate({**base,'tracks':[{**base['tracks'][0],'method':'manual'}]})
    assert not repair_candidate({**base,'spotify_album_name':'The Album (2009 Remaster)'})


def test_existing_expanded_album_repairs_to_original_with_hidden_track(application, monkeypatch):
    from conftest import RELEASE, spotify_track
    from app.musicbrainz import release_tracks
    store = application.extensions['store']
    mb = application.extensions['musicbrainz']
    playable = application.extensions['playable_releases']
    expanded_id = '11111111-1111-4111-8111-111111111111'
    other_id = '22222222-2222-4222-8222-222222222222'
    original_names = [f'Song {n}' for n in range(1,14)] + ['Blood (Hidden Track)']
    bonus_names = [f'Bonus {n}' for n in range(1,12)]
    def release(identifier, date, title, discs, country='GB'):
        return {'id':identifier,'title':title,'status':'Official','date':date,
                'country':country,'release-group':{'id':ALBUM},
                'media':[{'position':disc,'format':'CD','track-count':len(titles),
                          'tracks':[{'position':i,'title':name,'length':180000,
                                     'recording':{'id':name,'title':name}}
                                    for i,name in enumerate(titles,1)]}
                         for disc,titles in enumerate(discs,1)]}
    original = release(RELEASE,'2007-04-18','The Album',[original_names],'US')
    second = release(other_id,'2007-04-19','The Album',[original_names],'GB')
    expanded = release(expanded_id,'2017-04-18','The Album (Anniversary Edition)',
                       [original_names[:-1],bonus_names])
    releases = [expanded, original, second]
    monkeypatch.setattr(mb,'releases',lambda album_id:releases)
    monkeypatch.setattr(mb,'get',lambda entity,params=None:
                        next(r for r in releases if entity=='release/'+r['id']))
    def source(identifier, name, date, titles):
        return {'id':identifier*22,'name':name,'release_date':date,
                'all_tracks':[spotify_track(title,f'{i:02d}'*10+identifier*2,180000)
                              for i,title in enumerate(titles,1)]}
    expanded_spotify = source('e',expanded['title'],'2017-04-18',original_names+bonus_names)
    clean_spotify = source('c','The Album','2007-04-18',original_names)
    class SpotifyFixture:
        connected=True
        market='GB'
        def candidates(self,album,broad=False):
            return [candidate(album,s) for s in (expanded_spotify,clean_spotify)]
        def album(self,identifier):
            return next(s for s in (expanded_spotify,clean_spotify) if s['id']==identifier)
    spotify=SpotifyFixture()
    playable.spotify=spotify
    store.set_tracks(ALBUM,expanded,release_tracks(expanded))
    store.mapping(ALBUM,candidate(store.album(ALBUM),expanded_spotify))
    store.shelf(ALBUM,True)
    assert store.album(ALBUM)['playable']
    assert len(store.album(ALBUM)['tracks']) == 24
    matcher=SpotifyMatching()
    matcher.start('owner',store,spotify,playable)
    assert completed(matcher,store)['matched']==1
    saved=store.album(ALBUM)
    assert saved['release_id'] in (RELEASE,other_id)
    assert saved['spotify_album_id']==clean_spotify['id']
    assert [t['title'] for t in saved['tracks']]==original_names
    assert saved['playable'] and not saved['canonical_reviewed']


def test_existing_expanded_album_is_retained_if_original_reference_is_ambiguous(application, monkeypatch):
    store=application.extensions['store']
    playable=application.extensions['playable_releases']
    spotify=FakeSpotify({**source_album(),'name':'The Album (Anniversary Edition)'})
    playable.spotify=spotify
    store.shelf(ALBUM,True)
    store.mapping(ALBUM,candidate(store.album(ALBUM),spotify.source))
    before=store.album(ALBUM)
    fake_original_releases(application,monkeypatch)
    matcher=SpotifyMatching()
    matcher.start('owner',store,spotify,playable)
    assert completed(matcher,store)['skipped']==1
    assert store.album(ALBUM)==before
