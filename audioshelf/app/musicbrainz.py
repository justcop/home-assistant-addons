import re
from collections import Counter
import threading
import time
import uuid

import requests

from .errors import AppError
from .release_filters import DEFAULT_FILTERS, VIDEO_FORMATS, filter_description, matches_filters, preference_rank

BAD_EDITION = re.compile(r'bonus|deluxe|expanded|anniversary|collector|special edition|limited edition', re.I)
EXCLUDED_TYPES = {'Compilation', 'Live', 'Remix', 'Soundtrack', 'Demo', 'DJ-mix', 'Mixtape/Street',
                  'Interview', 'Spokenword', 'Audiobook', 'Audio drama', 'Field recording'}


def mbid(value):
    try:
        parsed = str(uuid.UUID(value))
    except (ValueError, AttributeError, TypeError):
        raise AppError('Invalid MusicBrainz identifier.') from None
    if parsed != value.lower():
        raise AppError('Invalid MusicBrainz identifier.')
    return parsed


def literal(value):
    return '"' + re.sub(r'([+\-!(){}\[\]^"~*?:\\/|&])', r'\\\1', value) + '"'


def studio(group):
    return group.get('primary-type') == 'Album' and not EXCLUDED_TYPES.intersection(group.get('secondary-types', []))


def release_rank(release, original_date, filters=None):
    """Rank standard editions by shared country, original-year and format preferences."""
    date = release.get('date', '')
    original_year = original_date[:4]
    year_gap = abs(int(date[:4])-int(original_year)) if date[:4].isdigit() and original_year.isdigit() else 9999
    description = release.get('title','') + ' ' + release.get('disambiguation','')
    country_rank, format_rank = preference_rank(release, DEFAULT_FILTERS if filters is None else filters)
    return (bool(BAD_EDITION.search(description)), country_rank, year_gap,
            format_rank, date or '9999', release['id'])


def release_summary_track_count(release):
    """MusicBrainz's release search includes medium track counts without a detail fetch."""
    audio = [medium for medium in release.get('media', [])
             if medium.get('format') not in VIDEO_FORMATS]
    if not audio:
        return None
    counts = []
    for medium in audio:
        raw = medium.get('track-count', medium.get('track_count'))
        if raw is None and isinstance(medium.get('tracks'), list):
            raw = len(medium['tracks'])
        try:
            value = int(raw)
        except (TypeError, ValueError):
            return None
        if value <= 0:
            return None
        counts.append(value)
    return sum(counts)


def original_release_candidates(releases, original_date, filters):
    """Prefer the prevailing standard-size tracklist within the best region.

    Only used when automatically choosing a tracklist for the first time;
    the Record Store and users' selected canonical releases are untouched.
    No assumptions are made when medium counts are absent or contradictory.
    """
    if not releases:
        return []
    # Region and format are preferences, not evidence that a much later
    # expanded pressing defines the original album. Keep explicit filters,
    # but rank original-era releases ahead of reissues for automatic selection.
    def original_rank(release):
        rank = release_rank(release, original_date, filters)
        return (rank[0], rank[2] > 2, *rank[1:])

    ordered = sorted(releases, key=original_rank)
    reference = standard_release_reference(releases, original_date)
    if reference:
        standard = [r for r in ordered
                    if not EXPANSION.search((r.get('title') or '') + ' ' +
                                            (r.get('disambiguation') or ''))
                    and release_summary_track_count(r) == reference['track_count']]
        if standard:
            return standard + [r for r in ordered if r not in standard]
    primary = (bool(BAD_EDITION.search(ordered[0].get('title', '') + ' ' +
                                        ordered[0].get('disambiguation', ''))),
               preference_rank(ordered[0], filters)[0])
    group = [r for r in ordered
             if (bool(BAD_EDITION.search(r.get('title', '') + ' ' +
                                          r.get('disambiguation', ''))),
                 preference_rank(r, filters)[0]) == primary
             and original_rank(r)[1] == original_rank(ordered[0])[1]]
    counts = [release_summary_track_count(r) for r in group]
    frequencies = Counter(count for count in counts if count is not None and 2 <= count <= 100)
    if not frequencies:
        return ordered
    # Among equally common versions, choose the shorter one only when it is
    # corroborated by at least one other release or the original release era.
    common = max(frequencies.values())
    modes = [count for count, n in frequencies.items() if n == common]
    target = min(modes) if common >= 2 else None
    if target is None:
        return ordered
    ranked = [r for r in ordered if r in group and release_summary_track_count(r) == target]
    return ranked + [r for r in ordered if r not in ranked]



# Edition labels are weak evidence but useful to avoid treating a 41-track
# deluxe pressing as the original 12-track album merely because Spotify
# happens to carry all forty-one recordings.
EXPANSION = re.compile(r'\b(?:bonus|deluxe|expanded|collector(?:s|\'s)?|anniversary|special edition)\b', re.I)


def standard_release_reference(releases, original_date):
    """Find a corroborated original-era track count, or abstain if ambiguous.

    Never infer that the shortest release is automatically the original:
    regional editions, hidden tracks, and double albums legitimately differ.
    Require at least TWO distinct official, non-expanded original-era
    MusicBrainz releases agreeing on a count, with no equally common rival.
    """
    years = [int(release.get('date', '')[:4]) for release in releases
             if (release.get('date') or '')[:4].isdigit()
             and release.get('status', 'Official') == 'Official']
    first = int(original_date[:4]) if original_date[:4].isdigit() else (min(years) if years else None)
    if first is None:
        return None
    grouped = {}
    for release in releases:
        year = (release.get('date') or '')[:4]
        description = release.get('title', '') + ' ' + release.get('disambiguation', '')
        count = release_summary_track_count(release)
        if (release.get('status', 'Official') != 'Official' or
                not year.isdigit() or abs(int(year) - first) > 2 or
                count is None or count < 2 or count > 100 or
                EXPANSION.search(description)):
            continue
        grouped.setdefault(count, []).append(release)
    if not grouped:
        return None
    leaders = sorted(grouped.items(), key=lambda item: len(item[1]), reverse=True)
    top_count, evidence = leaders[0]
    if len(evidence) < 2 or (len(leaders) > 1 and len(leaders[1][1]) == len(evidence)):
        return None
    return {'track_count': top_count, 'supporting_releases': len(evidence),
            'release_ids': [item['id'] for item in evidence],
            'reference_release_id': min(evidence, key=lambda r: (
                abs(int(r['date'][:4])-first), r['date'], r['id']))['id']}


def credited_artists(credits):
    """Return recorded credit labels and their canonical MusicBrainz artists.

    An edition can print a longer performer credit than the underlying artist
    identity, so compare both without inventing name-specific aliases.
    """
    names = []
    for credit in credits or []:
        if not isinstance(credit, dict):
            continue
        for name in (credit.get('name'), (credit.get('artist') or {}).get('name')):
            if name and name not in names:
                names.append(name)
    return names


def release_tracks(release):
    tracks = []
    for medium in sorted(release.get('media', []), key=lambda m: m.get('position', 1)):
        if medium.get('format') in VIDEO_FORMATS:
            continue
        for track in sorted(medium.get('tracks', []), key=lambda t: t.get('position', 1)):
            recording = track.get('recording', {})
            if recording.get('video'):
                continue
            tracks.append({'title': track.get('title') or recording.get('title', 'Untitled'),
                'artist_names': credited_artists(track.get('artist-credit') or recording.get('artist-credit')),
                'disc_number': medium.get('position', 1), 'track_number': track.get('position', len(tracks)+1),
                'duration_ms': track.get('length') or recording.get('length'),
                'recording_id': recording.get('id'), 'isrcs': recording.get('isrcs', []),
                'recording_title': recording.get('title', ''),
                'recording_aliases': [a['name'] for a in recording.get('aliases', []) if a.get('name')]})
    return tracks


class MusicBrainz:
    def __init__(self, store):
        self.store = store
        self.lock = threading.Lock()
        self.last_call = 0
        self.session = requests.Session()
        self.session.headers.update({'User-Agent': 'AudioShelf/0.5.5 (https://github.com/justcop/home-assistant-addons)',
                                     'Accept': 'application/json'})

    def membership(self, group, artist_id=None):
        override = self.store.setting('catalogue:'+group['id'])
        if override is not None:
            return override == 'include'
        selections = []
        for credit in group.get('artist-credit', []):
            if isinstance(credit, dict) and 'artist' in credit:
                if artist_id and credit['artist']['id'] != artist_id:
                    continue
                series = self.store.catalogue_series(credit['artist']['id'])
                if series:
                    selections.append(group['id'] in self.series_members(series))
        if selections:
            return (any(selections) and group.get('primary-type') == 'Album'
                    and not (EXCLUDED_TYPES-{'Soundtrack'}).intersection(group.get('secondary-types', [])))
        return studio(group)

    def series_members(self, series_id):
        key = 'series-members:'+series_id
        cached = self.store.cache_get(key)
        if cached is not None:
            if not self.store.setting('series_snapshot:'+series_id):
                self.store.set_setting('series_snapshot:'+series_id,
                    {'id': series_id, 'name': 'Curated catalogue', 'members': cached, 'saved_at': time.time()})
            return set(cached)
        try:
            detail = self.get('series/'+mbid(series_id), {'inc': 'release-group-rels'})
            if detail.get('type') not in {'Release group', 'Release group series'}:
                raise AppError('Choose a MusicBrainz release-group series.')
            members = {r['release-group']['id'] for r in detail.get('relations', []) if 'release-group' in r}
            if not members:
                raise AppError('That series has no album members.')
            self.store.cache_put(key, sorted(members))
            # Keep a last successful snapshot for every chosen catalogue, rather
            # than shipping artist-specific album lists. It survives cache deletion.
            self.store.set_setting('series_snapshot:'+series_id,
                {'id': series_id, 'name': detail.get('name', 'Curated catalogue'),
                 'members': sorted(members), 'saved_at': time.time()})
        except AppError as error:
            saved = self.store.setting('series_snapshot:'+series_id)
            if not saved or error.status < 500 and error.status != 429:
                raise
            members = set(saved['members'])
            self.store.cache_put(key, sorted(members), ttl=300)
        return members

    def catalogue_candidates(self, artist_id, query=None):
        """Discover release-group series without treating a name as a canonical rule."""
        detail = self.get('artist/'+mbid(artist_id))
        query = (query or detail['name']).strip()[:160]
        result = self.get('series', {'query': 'series:'+literal(query), 'limit': 30})
        return {'query': query, 'series': [
            {key: s.get(key, '') for key in ('id', 'name', 'type', 'disambiguation')}
            for s in result.get('series', []) if s.get('type') in {'Release group', 'Release group series'}]}

    def get(self, entity, params=None):
        params = dict(params or {}, fmt='json')
        key = 'mb:' + entity + ':' + str(sorted(params.items()))
        cached = self.store.cache_get(key)
        if cached is not None:
            return cached
        for attempt in range(3):
            # Shared process-wide instance serialises ALL cache misses and retries.
            with self.lock:
                cached = self.store.cache_get(key)
                if cached is not None:
                    return cached
                time.sleep(max(0, 1.05-(time.monotonic()-self.last_call)))
                self.last_call = time.monotonic()
                try:
                    response = self.session.get('https://musicbrainz.org/ws/2/'+entity, params=params, timeout=(8,30))
                except requests.RequestException:
                    raise AppError('MusicBrainz is unreachable. Please try again.', 502) from None
            if response.status_code in {429, 503} and attempt < 2:
                time.sleep(1+attempt)
                continue
            if response.status_code == 404:
                raise AppError('That MusicBrainz entry could not be found.', 404)
            if not response.ok:
                raise AppError('MusicBrainz is temporarily unavailable. Please try again.', 502)
            try:
                result = response.json()
            except ValueError:
                raise AppError('MusicBrainz returned an unreadable response.', 502) from None
            self.store.cache_put(key, result)
            return result

    def search(self, query, kind='artist', album_artist=None):
        field = 'artist' if kind == 'artist' else 'releasegroup'
        expression = field + ':' + literal(query)
        if kind == 'album':
            expression += ' AND primarytype:album AND status:official'
            if album_artist:
                # Last.fm import: do not lose a valid album behind 30 unrelated
                # artists' records with the same title.
                expression += ' AND artist:' + literal(album_artist)
        result = self.get('artist' if kind == 'artist' else 'release-group',
                          {'query': expression, 'limit': 100 if album_artist else 30})
        if kind == 'artist':
            return result.get('artists', [])
        groups = [g for g in result.get('release-groups', []) if self.membership(g)]
        self.store.catalogue(groups)
        return [self.store.album(g['id']) for g in groups]

    def artist_albums(self, artist_id, manage=False):
        mbid(artist_id)
        offset, groups = 0, []
        while True:
            page = self.get('release-group', {'artist': artist_id, 'type': 'album', 'release-group-status':'website-default',
                                           'inc': 'artist-credits', 'limit':100, 'offset':offset})
            items = page.get('release-groups', [])
            groups.extend(g for g in items if g.get('primary-type') == 'Album')
            offset += len(items)
            if not items or offset >= page.get('release-group-count', offset):
                break
        self.store.catalogue(groups)
        catalogue = {g['id']: g for g in groups}
        result = []
        for album in self.store.albums(artist_id):
            group = catalogue.get(album['id'])
            if group is None:
                continue
            included = self.membership(group, artist_id)
            if included or manage:
                album.update(catalogue_included=included, catalogue_override=self.store.setting('catalogue:'+group['id']),
                             secondary_types=group.get('secondary-types', []))
                result.append(album)
        return result

    def ensure_group(self, album_id):
        group = self.get('release-group/'+mbid(album_id), {'inc':'artist-credits'})
        if group.get('primary-type') != 'Album' or not self.membership(group):
            raise AppError('The MVP collects studio albums only.')
        self.store.catalogue([group])
        return self.store.album(album_id)

    def release_page(self, album_id, offset=0):
        album = self.store.album(album_id)
        page = self.get('release', {'release-group': mbid(album_id), 'status': 'official', 'inc': 'media',
                                  'limit': 100, 'offset': offset})
        batch = page.get('releases', [])
        next_offset = offset+len(batch)
        filters = self.store.release_filters(album_id)
        items = sorted(({**r, 'preference_rank': list(release_rank(r, album['release_date'], filters))}
                        for r in batch if matches_filters(r, filters)),
                       key=lambda r: release_rank(r, album['release_date'], filters))
        self.store.diagnostic(album_id, 'release_page', {'offset': offset, 'scanned': len(batch), 'matched': len(items),
            'filters': filters, 'considered': [{'id': r['id'], 'country': r.get('country'), 'date': r.get('date'),
                'formats': [m.get('format') for m in r.get('media', [])], 'included': matches_filters(r, filters)} for r in batch]})
        return {'releases': items, 'next_offset': next_offset if batch and next_offset < page.get('release-count', next_offset) else None,
                'filters': filters}

    def releases(self, album_id):
        album = self.store.album(album_id)
        offset, items = 0, []
        while True:
            page = self.release_page(album_id, offset)
            items.extend(page['releases'])
            if page['next_offset'] is None:
                break
            offset = page['next_offset']
        filters = self.store.release_filters(album_id)
        return sorted((r for r in items if matches_filters(r, filters)),
                      key=lambda r: release_rank(r, album['release_date'], filters))

    def use_release(self, album_id, release_id, reviewed=False):
        release = self.get('release/'+mbid(release_id), {'inc':'recordings+release-groups+isrcs+artist-credits'})
        if release.get('release-group',{}).get('id') != album_id or release.get('status') != 'Official':
            raise AppError('Choose an official edition of this album.')
        if not matches_filters(release, self.store.release_filters(album_id)):
            raise AppError('This edition does not match your MusicBrainz release filters. Change them in Settings first.')
        tracks = release_tracks(release)
        if not tracks:
            raise AppError('This edition has no usable audio tracklist. Please choose another.')
        release['label'] = ' · '.join(filter(None, [release.get('country'),release.get('date'),
            ', '.join(m.get('format','') for m in release.get('media',[])), release.get('disambiguation')]))
        self.store.set_tracks(album_id, release, tracks, reviewed)
        self.store.diagnostic(album_id, 'selected_release', {'id': release_id, 'label': release['label'],
            'track_count': len(tracks), 'reviewed': reviewed})
        return self.store.album(album_id)

    def ensure_tracks(self, album_id):
        album = self.store.album(album_id)
        if album['tracks']:
            return album
        releases = self.releases(album_id)
        if not releases:
            raise AppError('No MusicBrainz editions match your release filters (' +
                           filter_description(self.store.release_filters(album_id)) + '). Change them in Settings.')
        for release in original_release_candidates(releases, album['release_date'],
                                                   self.store.release_filters(album_id))[:8]:
            try:
                return self.use_release(album_id, release['id'])
            except AppError as error:
                self.store.diagnostic(album_id, 'unusable_release', {'id': release['id'], 'reason': str(error)})
                if error.status != 400:
                    raise
        raise AppError('No complete tracklist found. Choose an original MusicBrainz edition in album settings.')

    def enrich_recordings(self, album, positions):
        """Resolve uncertain names from their exact recording IDs, including old shelves.

        Lookups use the shared rate limiter/cache. Metadata-only writes preserve
        printed titles, order, review state and every existing Spotify mapping.
        """
        changed = False
        seen = set()
        for track in album['tracks']:
            recording_id = track.get('recording_id')
            if (track['position'] not in positions or not recording_id or recording_id in seen
                    or (track.get('method') == 'manual' and track.get('verified'))):
                continue
            seen.add(recording_id)
            try:
                recording = self.get('recording/'+mbid(recording_id), {'inc': 'aliases+isrcs'})
                if recording.get('id') != recording_id:
                    continue
                title = recording.get('title', '')
                aliases = [a['name'] for a in recording.get('aliases', []) if a.get('name')]
                isrcs = sorted(set(track.get('isrcs', []) + recording.get('isrcs', [])))
                if (title, aliases, isrcs) != (track.get('recording_title'), track.get('recording_aliases'), track.get('isrcs')):
                    self.store.recording_metadata(album['id'], recording_id, title, aliases, isrcs)
                    changed = True
            except AppError as error:
                self.store.diagnostic(album['id'], 'recording_metadata_unavailable',
                                      {'recording_id': recording_id, 'message': str(error)})
                # An outage should not multiply into one failed request per track.
                if error.status >= 500 or error.status == 429:
                    break
        return self.store.album(album['id']) if changed else album
