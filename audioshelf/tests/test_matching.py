import pytest

from app.matching import align,candidate,normalize,track_score
from conftest import ALBUM,spotify_track


def test_deluxe_bonus_tracks_are_never_mapped(application):
    album=application.extensions['store'].album(ALBUM)
    tracks=[spotify_track('Opening','a'*22),spotify_track('Bonus demo','b'*22),
        spotify_track('Closing - Remastered 2017','c'*22,240000),spotify_track('Closing - Live','d'*22,240000)]
    result=align(album['tracks'],tracks,['The Artist'])
    assert [t['spotify_id'] for t in result]==['a'*22,'c'*22]
    assert all(t['verified'] for t in result)


@pytest.mark.parametrize('variant',['Opening - Live','Opening (Demo)','Opening - Acoustic',
                                  'Opening - Radio Edit','Opening - Remix','Opening - Instrumental'])
def test_alternative_recordings_not_silently_accepted(application,variant):
    track=application.extensions['store'].album(ALBUM)['tracks'][0]
    assert track_score(track,spotify_track(variant,'a'*22),['The Artist']) == (0,False)


def test_wrong_artist_and_unavailable_tracks_are_rejected(application):
    track=application.extensions['store'].album(ALBUM)['tracks'][0]
    source=spotify_track('Opening','a'*22)
    source['artists']=[{'name':'Tribute Band'}]
    assert track_score(track,source,['The Artist'])==(0,False)
    source['artists']=[{'name':'The Artist'}];source['is_playable']=False
    assert track_score(track,source,['The Artist'])==(0,False)


def test_same_title_with_different_duration_needs_review(application):
    track=application.extensions['store'].album(ALBUM)['tracks'][0]
    score,verified=track_score(track,spotify_track('Opening','a'*22,195000),['The Artist'])
    assert score>0 and not verified


def test_duplicate_titles_use_distinct_ordered_recordings():
    canonical=[{'position':1,'title':'Theme','duration_ms':60000}, {'position':2,'title':'Theme','duration_ms':120000}]
    sources=[spotify_track('Theme','a'*22,60000),spotify_track('Theme','b'*22,120000)]
    assert [t['spotify_id'] for t in align(canonical,sources,['The Artist'])]==['a'*22,'b'*22]


def test_missing_track_is_not_replaced_by_a_bonus_track(application):
    album=application.extensions['store'].album(ALBUM)
    result=align(album['tracks'],[spotify_track('Opening','a'*22),spotify_track('Extra','b'*22)],['The Artist'])
    assert result[0]['verified'] and result[1]['spotify_id'] is None


def test_clean_standard_edition_wins_equal_matching(application):
    album=application.extensions['store'].album(ALBUM)
    common={'id':'a'*22,'name':'The Album','release_date':'2007','all_tracks':[
        spotify_track('Opening','b'*22),spotify_track('Closing','c'*22,240000)]}
    deluxe={**common,'id':'d'*22,'name':'The Album (Deluxe Edition)','all_tracks':common['all_tracks']+[spotify_track('Bonus','e'*22)]}
    assert candidate(album,common)['score']>candidate(album,deluxe)['score']


def test_normalization_keeps_meaningful_version_labels():
    assert normalize('Closing (2017 Remastered)',True)=='closing'
    assert normalize('Closing - 2017 Remaster',True)=='closing'
    assert normalize('Closing - Live',True)=='closing live'


def test_standard_remaster_beats_expanded_but_latest_clean_remaster_wins(application):
    album=application.extensions['store'].album(ALBUM)
    def edition(year,identifier,bonus=False):
        tracks=[spotify_track(f'Opening - Remastered {year}','a'*22),spotify_track(f'Closing - Remastered {year}','b'*22,240000)]
        if bonus:tracks.append(spotify_track('Bonus demo','c'*22))
        return {'id':identifier*22,'name':f'The Album (Remastered {year})','release_date':str(year),'all_tracks':tracks}
    old=edition(2009,'o');new=edition(2022,'n',True)
    clean_new=edition(2022,'c')
    assert candidate(album,clean_new)['score']>candidate(album,old)['score']
    assert candidate(album,old)['score']>candidate(album,new)['score']
    assert candidate(album,new)['verified']==2
    assert [t['spotify_id'] for t in candidate(album,new)['mappings']]==['a'*22,'b'*22]


def test_recent_reissue_date_does_not_prove_new_remaster(application):
    album=application.extensions['store'].album(ALBUM)
    tracks=[spotify_track('Opening','a'*22),spotify_track('Closing','b'*22,240000)]
    source={'id':'s'*22,'name':'The Album','release_date':'2025','all_tracks':tracks}
    assert candidate(album,source)['edition_year']==0


def test_dated_studio_mix_matches_but_dance_remix_still_rejected(application):
    track=application.extensions['store'].album(ALBUM)['tracks'][0]
    assert track_score(track,spotify_track('Opening - 2022 Mix','a'*22),['The Artist'])[1]
    assert track_score(track,spotify_track('Opening (2022 Stereo Mix)','a'*22),['The Artist'])[1]
    assert track_score(track,spotify_track('Opening - Club Remix','a'*22),['The Artist'])==(0,False)
    assert track_score(track,spotify_track('Opening - Live - 2022 Mix','a'*22),['The Artist'])==(0,False)


def test_incomplete_recent_remaster_does_not_beat_complete_older_edition(application):
    album=application.extensions['store'].album(ALBUM)
    old={'id':'o'*22,'name':'The Album','release_date':'2007','all_tracks':[spotify_track('Opening','a'*22),spotify_track('Closing','b'*22,240000)]}
    new={'id':'n'*22,'name':'The Album (2025 Remaster)','release_date':'2025','all_tracks':[spotify_track('Opening - 2025 Remaster','c'*22)]}
    assert candidate(album,old)['score']>candidate(album,new)['score']



def test_bonus_track_remaster_year_does_not_change_album_preference(application):
    album=application.extensions['store'].album(ALBUM)
    source={'id':'s'*22,'name':'The Album','release_date':'2007','all_tracks':[
        spotify_track('Opening','a'*22),spotify_track('Closing','b'*22,240000),spotify_track('Bonus - 2025 Remaster','c'*22)]}
    assert candidate(album,source)['edition_year']==0


def test_extended_combined_track_title_requires_duration_artist_and_version_agreement():
    from app.matching import track_assessment
    original={'title':'Speak to Me / Breathe','duration_ms':235000}
    extended=spotify_track('Speak to Me / Breathe in the Air','a'*22,235500)
    assert track_assessment(original,extended,['The Artist'])['verified']
    assert track_assessment(original,extended,['The Artist'])['reason']=='extended_title'
    assert not track_assessment(original,spotify_track('Speak to Me / Breathe in the Air','a'*22,270000),['The Artist'])['verified']
    assert not track_assessment(original,spotify_track('Speak to Me / Breathe - Live','a'*22,235000),['The Artist'])['verified']
    wrong_artist=spotify_track('Speak to Me / Breathe in the Air','a'*22,235000)
    wrong_artist['artists']=[{'name':'Another Artist'}]
    assert not track_assessment(original,wrong_artist,['The Artist'])['verified']
    assert track_score({'title':'The Song','duration_ms':235000},
                       spotify_track('The Song - Alternate','a'*22,235000),
                       ['The Artist'])[1] is False


def test_single_duration_discrepancy_can_be_corroborated_by_entire_album():
    canonical=[{'title':f'Song {i}','position':i,'duration_ms':180000} for i in range(1,11)]
    originals=[spotify_track(f'Song {i}',str(i)*22,196000 if i==4 else 180000)
               for i in range(1,11)]
    source={'id':'s'*22,'name':'Album','release_date':'2026','all_tracks':originals}
    album={'title':'Album','release_date':'2026','artists':[{'name':'The Artist'}],'tracks':canonical}
    assert not track_score(canonical[3],originals[3],['The Artist'])[1]
    result=candidate(album,source)
    assert result['verified']==10
    assert result['mappings'][3]['assessment']['reason']=='album_context_duration'
    originals[6]['duration_ms']=196000
    assert candidate(album,source)['verified']==8, 'Two borderline recordings must still be rejected'
    originals[6]['duration_ms']=180000
    originals[3]['duration_ms']=210000
    assert candidate(album,source)['verified']==9, 'Large timing differences cannot be excused'


def test_edition_labels_and_part_abbreviations_are_same_recording():
    examples=[
        ('Another Brick in the Wall, Part 1', 'Another Brick in the Wall, Pt. 1'),
        ('Another Brick in the Wall, Part 2', 'Another Brick in the Wall, Pt. 2'),
        ('You Still Believe In Me', 'You Still Believe In Me - Mono / Remastered 2012'),
        ('Pet Sounds', 'Pet Sounds - Stereo'),
    ]
    for canonical, spotify_name in examples:
        source=spotify_track(spotify_name,'s'*22,180000)
        assert track_score({'title':canonical,'duration_ms':180000},source,['The Artist'])[1]


def test_two_spotify_performers_satisfy_a_joint_musicbrainz_artist_but_not_solo():
    track={'title':'The Crossing','duration_ms':180000}
    source=spotify_track('The Crossing','s'*22,180000)
    source['artists']=[{'name':'Johnny Clegg'},{'name':'Savuka'}]
    assert track_score(track,source,['Johnny Clegg and Savuka'])[1]
    source['artists']=[{'name':'Johnny Clegg'}]
    assert not track_score(track,source,['Johnny Clegg and Savuka'])[1]
    source['artists']=[{'name':'Savuka Tribute'},{'name':'Johnny Clegg'}]
    assert not track_score(track,source,['Johnny Clegg and Savuka'])[1]


def test_shortened_album_medley_requires_matching_artist_duration_and_position():
    names=['No Reply','Im A Loser','Babys In Black','Rock And Roll Music',
           'Ill Follow The Sun','Mr Moonlight','Kansas City',
           'Eight Days A Week','Words Of Love','Honey Dont']
    canonical=[{'position':i,'title':title,'duration_ms':158000 if i==7 else 180000}
               for i,title in enumerate(names,1)]
    source_tracks=[spotify_track(title,str(i)*22,158000 if i==7 else 180000)
                   for i,title in enumerate(names,1)]
    source_tracks[6]['name']='Kansas City / Hey-Hey-Hey-Hey - Medley / Remastered 2009'
    source={'id':'z'*22,'name':'Beatles For Sale','release_date':'1964',
            'all_tracks':source_tracks}
    album={'title':'Beatles For Sale','release_date':'1964',
           'artists':[{'name':'The Artist'}],'tracks':canonical}
    assert not track_score(canonical[6],source_tracks[6],['The Artist'])[1]
    result=candidate(album,source)
    assert result['verified']==len(names)
    assert result['mappings'][6]['assessment']['reason']=='album_context_medley_prefix'
    source_tracks[6]['duration_ms']=200000
    assert candidate(album,source)['verified']==len(names)-1
    source_tracks[6]['duration_ms']=158000
    source_tracks[6]['name']='Kansas City / Hey-Hey-Hey-Hey - Live / Remastered 2009'
    assert candidate(album,source)['verified']==len(names)-1


def test_mono_stereo_labels_do_not_erase_live_or_remix_identity():
    track={'title':'Pet Sounds','duration_ms':180000}
    assert not track_score(track,spotify_track('Pet Sounds - Live - Mono','s'*22),['The Artist'])[1]
    assert not track_score(track,spotify_track('Pet Sounds - Club Remix - Mono','s'*22),['The Artist'])[1]


def test_compact_track_titles_accept_spacing_but_not_reordered_words():
    from app.matching import track_assessment
    from conftest import spotify_track
    for left,right in [('Cliffdiving','Cliff Diving'),
                       ('11am','11 am'),
                       ("If It Wasn't For Hate", "IF IT WASNT FOR HATE")]:
        assessment=track_assessment({'title':left,'duration_ms':185000},
                                    spotify_track(right,'x'*22,185500),['The Artist'])
        assert assessment['verified'],(left,right,assessment)
    assert not track_assessment({'title':'Different Song','duration_ms':185000},
                               spotify_track('Song Different','z'*22,185000),
                               ['The Artist'])['verified']


def test_contextual_minor_title_change_must_have_unique_position_duration_and_artist():
    from app.matching import candidate
    from conftest import spotify_track
    names=['One','Two','Three','Four','Five','Six','Seven','Eight']
    canonical=[{'position':i,'title':name,'duration_ms':180000}
               for i,name in enumerate(names,1)]
    album={'title':'Example','release_date':'2001','artists':[{'name':'The Artist'}],
           'tracks':canonical}
    tracks=[spotify_track(name,str(i)*22,180000)
            for i,name in enumerate(names,1)]
    tracks[5]['name']='Six - Another Name'
    spotify={'id':'s'*22,'name':'Example','release_date':'2001','all_tracks':tracks}
    assert candidate(album,spotify)['verified'] == 7
    tracks[5]['name']='Sixty'
    # Too weak a title change must not be silently certified.
    assert candidate(album,spotify)['verified'] == 7
    tracks[5]['name']='Sixe'
    # Near-perfect typo: one unique expected slot and corroborating duration.
    assert candidate(album,spotify)['verified'] == 8
    tracks[5]['duration_ms']=190000
    assert candidate(album,spotify)['verified'] == 7
    tracks[5]['duration_ms']=180000
    tracks[5]['artists']=[{'name':'Tribute Band'}]
    assert candidate(album,spotify)['verified'] == 7




def test_numbered_part_roman_numerals_match_arabic_spotify_titles():
    from app.matching import normalize, track_assessment
    from conftest import spotify_track
    cases = [
        ('Earth to Bella, Part I', 'Earth to Bella, Pt. 1'),
        ('Earth to Bella, Part II', 'Earth to Bella, Pt. 2'),
        ('Age of Anxiety, Pt. IV', 'Age of Anxiety, Part 4'),
    ]
    for original, spotify_title in cases:
        matched = track_assessment({'title': original, 'duration_ms': 180000},
                                   spotify_track(spotify_title, 'a'*22, 180500),
                                   ['The Artist'])
        assert matched['verified'], (original, spotify_title, matched)
    assert normalize('I Am the Walrus', True) == 'i am the walrus'
    assert normalize('Part of Me', True) == 'part of me'


def test_acoustic_version_label_matches_same_acoustic_recording_but_not_studio():
    from app.matching import track_assessment
    from conftest import spotify_track
    canonical = {'title': 'Weatherman (acoustic)', 'duration_ms': 180000}
    same = spotify_track('Weatherman - Acoustic Version', 'a'*22, 180254)
    assert track_assessment(canonical, same, ['The Artist'])['verified']
    studio = spotify_track('Weatherman', 'b'*22, 180000)
    assert not track_assessment(canonical, studio, ['The Artist'])['verified']
    nonalbum = spotify_track('Weatherman - Non Album Version', 'c'*22, 180000)
    assert not track_assessment(canonical, nonalbum, ['The Artist'])['verified']
    bad_artist = spotify_track('Weatherman - Acoustic Version', 'd'*22, 180000)
    bad_artist['artists'] = [{'name': 'Cover Band'}]
    assert not track_assessment(canonical, bad_artist, ['The Artist'])['verified']
    bad_duration = spotify_track('Weatherman - Acoustic Version', 'e'*22, 230000)
    assert not track_assessment(canonical, bad_duration, ['The Artist'])['verified']


def test_editorial_subtitles_use_main_title_and_duration_but_not_versions():
    from app.matching import track_assessment
    from conftest import spotify_track
    cases=[
        ('2 + 2 = 5 (The Lukewarm.)','2 + 2 = 5'),
        ('Sail to the Moon. (Brush the Cobwebs Out of the Sky.)','Sail to the Moon'),
        ('Where I End and You Begin. (The Sky Is Falling In.)','Where I End and You Begin'),
        ('A Wolf at the Door. (It Girl. Rag Doll.)','A Wolf At the Door'),
        ('Always All Ways (Apologies, Glances and Messed Up Chances)','Always All Ways'),
    ]
    for mb_title, spotify_title in cases:
        good=track_assessment({'title':mb_title,'duration_ms':180000},
                              spotify_track(spotify_title,'s'*22,180700),['The Artist'])
        assert good['verified'] and good['reason']=='printed_subtitle', (mb_title,good)
        large=track_assessment({'title':mb_title,'duration_ms':180000},
                               spotify_track(spotify_title,'s'*22,215000),['The Artist'])
        assert not large['verified'], (mb_title,large)
    for mb_title in ['F.O.D. (Hidden Track)','Smash (Reprise)',
                     'The Song (Live Acoustic Version)','Song (Alternate Take)']:
        bad=track_assessment({'title':mb_title,'duration_ms':180000},
                             spotify_track(mb_title.split(' (')[0],'s'*22,180000),
                             ['The Artist'])
        assert not bad['verified'], mb_title


def test_full_album_with_editorial_subtitles_is_verified_in_canonical_order():
    from app.matching import candidate
    from conftest import spotify_track
    titles=['2 + 2 = 5 (The Lukewarm.)',
        'Sit Down. Stand Up. (Snakes & Ladders.)',
        'Sail to the Moon. (Brush the Cobwebs Out of the Sky.)',
        'Backdrifts. (Honeymoon Is Over.)',
        'Go to Sleep. (Little Man Being Erased.)',
        'Where I End and You Begin. (The Sky Is Falling In.)',
        'We Suck Young Blood. (Your Time Is Up.)',
        'The Gloaming. (Softly Open Our Mouths in the Cold.)',
        'There There. (The Boney King of Nowhere.)',
        'I Will. (No Man’s Land.)',
        'A Punchup at a Wedding. (No No No No No No No No.)',
        'Myxomatosis. (Judge, Jury & Executioner.)',
        'Scatterbrain. (As Dead as Leaves.)',
        'A Wolf at the Door. (It Girl. Rag Doll.)']
    canonical=[{'position':i,'title':title,'duration_ms':180000}
               for i,title in enumerate(titles,1)]
    spotify_tracks=[spotify_track(title.split('. (')[0].split(' (')[0],
                    str(i%10)*22,180000) for i,title in enumerate(titles,1)]
    album={'title':'Hail to the Thief','release_date':'2003',
           'artists':[{'name':'The Artist'}],'tracks':canonical}
    source={'id':'h'*22,'name':'Hail to the Thief','release_date':'2003',
            'all_tracks':spotify_tracks}
    verified=candidate(album,source)
    assert verified['verified']==14
    assert all(m['verified'] for m in verified['mappings'])
    # Order cannot be silently repaired, even when titles and durations match.
    source['all_tracks'][3],source['all_tracks'][4]=source['all_tracks'][4],source['all_tracks'][3]
    assert candidate(album,source)['verified']<14


def test_featured_artist_credit_requires_primary_artist_and_guest_evidence():
    from app.matching import track_assessment
    from conftest import spotify_track
    canonical={'title':'We Belong Together','duration_ms':180000,
               'artist_names':['Vampire Weekend feat. Danielle Haim']}
    source=spotify_track('We Belong Together (feat. Danielle Haim)','s'*22,180350)
    source['artists']=[{'name':'Vampire Weekend'}]
    assert track_assessment(canonical,source,['Vampire Weekend'])['verified']
    source['name']='We Belong Together'
    assert not track_assessment(canonical,source,['Vampire Weekend'])['verified']
    source['artists']=[{'name':'Vampire Weekend'},{'name':'Danielle Haim'}]
    assert track_assessment(canonical,source,['Vampire Weekend'])['verified']
    source['artists']=[{'name':'Danielle Haim'}]
    assert not track_assessment(canonical,source,['Vampire Weekend'])['verified']
    source['artists']=[{'name':'Vampire Weekend'}]
    source['name']='We Belong Together (feat. Danielle Haim)'
    assert not track_assessment(canonical,source,['Different Group'])['verified']


def test_punchup_editorial_subtitle_accepts_compound_spacing_not_different_song():
    from app.matching import track_assessment
    canonical={'title':'A Punchup at a Wedding. (No No No No No No No No.)',
               'duration_ms':297000}
    match=spotify_track('A Punch Up at a Wedding','p'*22,297850)
    result=track_assessment(canonical,match,['The Artist'])
    assert result['verified'] and result['reason']=='printed_subtitle'
    assert not track_assessment(canonical,spotify_track('A Punch Up at a Wedding',
                                'p'*22,315000),['The Artist'])['verified']
    assert not track_assessment(canonical,spotify_track('A Punch Up at Another Wedding',
                                'p'*22,297000),['The Artist'])['verified']



def test_full_length_hidden_track_composites_never_substitute_the_short_single():
    from app.matching import candidate,track_assessment
    cases=[('El Borracho / [untitled]','El Borracho',1056000),
           ('Smash / Come Out and Play (reprise)','Smash',640000)]
    for canonical_title,spotify_title,duration in cases:
        titles=[f'Other Song {i}' for i in range(1,11)]+[canonical_title]
        tracks=[{'title':t,'position':i,'duration_ms':duration if i==11 else 180000}
                for i,t in enumerate(titles,1)]
        spotify=[spotify_track(t,f'{i:02d}'*11,duration if i==11 else 180000)
                 for i,t in enumerate(titles[:-1]+[spotify_title],1)]
        album={'title':'The Album','release_date':'2001',
               'artists':[{'name':'The Artist'}],'tracks':tracks}
        source={'id':'s'*22,'name':'The Album','release_date':'2001','all_tracks':spotify}
        assert not track_assessment(tracks[-1],spotify[-1],['The Artist'])['verified']
        full=candidate(album,source)
        assert full['verified']==11
        assert full['mappings'][-1]['assessment']['reason']=='album_context_full_hidden_track'
        spotify[-1]['duration_ms']-=30000
        assert candidate(album,source)['verified']==10, 'A short single is not a hidden-track composite'
        spotify[-1]['duration_ms']+=30000
        spotify[-1]['artists']=[{'name':'A Tribute Band'}]
        assert candidate(album,source)['verified']==10
        spotify[-1]['artists']=[{'name':'The Artist'}]
        spotify[-1],spotify[-2]=spotify[-2],spotify[-1]
        assert candidate(album,source)['verified']<11, 'Song order must be preserved'


def test_short_original_song_prefix_is_only_verifiable_in_strict_album_context():
    from app.matching import candidate,track_assessment
    canonical=[{'position':i,'title':f'Other {i}','duration_ms':180000}
               for i in range(1,11)]
    canonical.append({'position':11,'title':'This Song','duration_ms':265000})
    tracks=[spotify_track(t['title'],f'{i:02d}'*11,t['duration_ms'])
            for i,t in enumerate(canonical,1)]
    tracks[-1]['name']='This Song Is About You'
    album={'title':"We'll Live and Die in These Towns", 'release_date':'2007',
           'artists':[{'name':'The Artist'}],'tracks':canonical}
    spotify={'id':'x'*22,'name':album['title'],'release_date':'2007',
             'all_tracks':tracks}
    assert not track_assessment(canonical[-1],tracks[-1],['The Artist'])['verified']
    assert candidate(album,spotify)['verified']==11
    tracks[-1]['duration_ms']+=5000
    assert candidate(album,spotify)['verified']==10
    tracks[-1]['duration_ms']-=5000
    tracks[-1]['name']='This Song - Live'
    assert candidate(album,spotify)['verified']==10
    tracks[-1]['name']='This Song Is About You'
    tracks[-1]['artists']=[{'name':'Other Band'}]
    assert candidate(album,spotify)['verified']==10


def test_album_version_with_interlude_needs_same_full_audio_and_independent_album_context():
    from app.matching import candidate,track_assessment
    canonical=[{'position':i,'title':f'Song {i}','duration_ms':180000}
               for i in range(1,14)]
    spotify=[spotify_track(t['title'],f'{i:02d}'*11,180000)
             for i,t in enumerate(canonical,1)]
    spotify[0]['name']='Song 1 - Album Version (With Interlude)'
    album={'title':'Songs for the Deaf','release_date':'2002',
           'artists':[{'name':'The Artist'}],'tracks':canonical}
    source={'id':'s'*22,'name':album['title'],'release_date':'2002',
            'all_tracks':spotify}
    assert not track_assessment(canonical[0],spotify[0],['The Artist'])['verified']
    assert candidate(album,source)['verified']==13
    spotify[0]['duration_ms']=210000
    assert candidate(album,source)['verified']==12
    spotify[0]['duration_ms']=180000
    spotify[0]['name']='Song 1 - Live Album Version (With Interlude)'
    assert candidate(album,source)['verified']==12


def test_hidden_label_can_match_contiguous_recording_but_not_erase_separate_musicbrainz_track():
    from app.matching import candidate
    canonical=[{'position':i,'title':f'Song {i}','duration_ms':180000}
               for i in range(1,14)]
    spotify=[spotify_track(t['title'],f'{i:02d}'*11,180000)
             for i,t in enumerate(canonical,1)]
    canonical[3]['title']='As Dust Dances'
    canonical[3]['duration_ms']=262000
    spotify[3]['name']="As Dust Dances - contains bonus hidden track '2/15ths'"
    spotify[3]['duration_ms']=262000
    album={'title':'Puzzle','release_date':'2007',
           'artists':[{'name':'The Artist'}],'tracks':canonical}
    source={'id':'s'*22,'name':'Puzzle','release_date':'2007','all_tracks':spotify}
    assert candidate(album,source)['verified']==13
    # The audio may be combined only if the canonical edition itself agrees.
    # A different printed 2/15ths track cannot quietly disappear.
    canonical.insert(4,{'position':5,'title':'2/15ths','duration_ms':30000})
    for i,t in enumerate(canonical,1):t['position']=i
    assert candidate(album,source)['verified']<14


def test_descriptive_spotify_parody_source_credits_preserve_full_album():
    from app.matching import candidate, track_assessment
    canonical_titles = [
        'The Saga Begins', "My Baby's in Love With Eddie Vedder",
        'Pretty Fly for a Rabbi', 'The Weird Al Show Theme', 'Jerry Springer',
        'Germs', 'Polka Power!', 'Your Horoscope for Today',
        "It's All About the Pentiums", "Truck Drivin' Song",
        'Grapefruit Diet', 'Albuquerque']
    spotify_titles = [
        'The Saga Begins (Lyrical Adaption of "American Pie")',
        "My Baby's in Love With Eddie Vedder",
        'Pretty Fly for a Rabbi (Parody of "Pretty Fly (For a White Guy)" by Offspring)',
        'The Weird Al Show Theme',
        'Jerry Springer (Parody of "One Week" by BareNaked Ladies)',
        'Germs', 'Polka Power!', 'Your Horoscope for Today',
        'It\'s All About the Pentiums (An adaptation of "It\'s All About the Benjamins" by Puff Daddy)',
        "Truck Drivin' Song",
        'Grapefruit Diet (Parody of "Zoot Suit Riot" by Cherry Poppin\' Daddies)',
        'Albuquerque']
    durations=[328000,206000,182000,73000,166000,278000,
               261000,239000,214000,147000,210000,682000]
    canonical=[{'position':i,'title':title,'duration_ms':duration}
               for i,(title,duration) in enumerate(zip(canonical_titles,durations),1)]
    tracks=[spotify_track(title,f'{i:02}'*11,duration+400)
            for i,(title,duration) in enumerate(zip(spotify_titles,durations),1)]
    album={'title':'Running With Scissors','release_date':'1999',
           'artists':[{'name':'The Artist'}],'tracks':canonical}
    source={'id':'s'*22,'name':'Running With Scissors','release_date':'1999',
            'all_tracks':tracks}
    assert candidate(album,source)['verified']==12
    for i in [0,2,4,8,10]:
        evidence=track_assessment(canonical[i],tracks[i],['The Artist'])
        assert evidence['verified'] and evidence['reason']=='parody_source_credit'
    tracks[2]['name']='Pretty Fly for a Different Rabbi (Parody of "Pretty Fly" by Offspring)'
    assert candidate(album,source)['verified']==11
    tracks[2]['name']=spotify_titles[2]
    tracks[2]['duration_ms']+=12000
    assert candidate(album,source)['verified']==11
    tracks[2]['duration_ms']-=12000
    tracks[2]['name']='Pretty Fly for a Rabbi - Live'
    assert candidate(album,source)['verified']==11
    tracks[2]['name']=spotify_titles[2]
    tracks[2]['artists']=[{'name':'Tribute Act'}]
    assert candidate(album,source)['verified']==11


def test_parody_annotation_does_not_erase_recording_versions_or_unplayable():
    from app.matching import track_assessment
    base={'title':'Jerry Springer','duration_ms':166000}
    name='Jerry Springer (Parody of "One Week" by BareNaked Ladies)'
    song=spotify_track(name,'p'*22,166100)
    assert track_assessment(base,song,['The Artist'])['verified']
    song['name']='Jerry Springer (Live at the Apollo)'
    assert not track_assessment(base,song,['The Artist'])['verified']
    song['name']='Jerry Springer (Parody of "One Week" by BareNaked Ladies) - Live'
    assert not track_assessment(base,song,['The Artist'])['verified']
    song['name']=name
    song['is_playable']=False
    assert not track_assessment(base,song,['The Artist'])['verified']


def test_compound_interlude_title_requires_same_components_and_audio():
    """A combined hidden-track label is not a missing independent song."""
    from app.matching import track_assessment
    original = {'title': 'Blue Piccadilly / Miss You', 'duration_ms': 595000}
    match = spotify_track('Blue Piccadilly / Interlude / Miss You', 'i'*22, 594200)
    good = track_assessment(original, match, ['The Artist'])
    assert good['verified'] and good['reason'] == 'compound_interlude_title'
    for changed in [
        spotify_track('Blue Piccadilly / Interlude / Another Song', 'j'*22, 594200),
        spotify_track('Miss You / Interlude / Blue Piccadilly', 'j'*22, 594200),
        spotify_track('Blue Piccadilly / Interlude / Miss You', 'j'*22, 550000),
        spotify_track('Blue Piccadilly / Another Song / Miss You', 'j'*22, 594200)
    ]:
        assert not track_assessment(original, changed, ['The Artist'])['verified']
    other = spotify_track('Blue Piccadilly / Interlude / Miss You', 'k'*22, 594200)
    other['artists'] = [{'name': 'Cover Band'}]
    assert not track_assessment(original, other, ['The Artist'])['verified']


def test_compound_interlude_does_not_consume_a_separate_canonical_song():
    original = {'title':'The Original Album', 'release_date':'2006',
                'artists':[{'name':'The Artist'}], 'tracks':[
                    {'position':1,'title':'Blue Piccadilly','duration_ms':240000},
                    {'position':2,'title':'Miss You','duration_ms':200000}]}
    source = {'id':'x'*22,'name':'The Original Album','release_date':'2006',
              'all_tracks':[spotify_track('Blue Piccadilly / Interlude / Miss You',
                                          't'*22,440000)]}
    result = candidate(original, source)
    assert result['verified'] < len(original['tracks'])
