## Unreleased
- Attribute ListenBrainz plays using explicit Spotify and Vinyl Guardian metadata; enrich previously imported recent listens without changing their identity or play counts.
- Remove legacy Last.fm credentials from the Home Assistant settings; preserve the existing case-insensitive account database identity.

## 0.2.38
- Add a unified timeline combining every locally recorded scrobble with dated concerts and festival appearances, with yearly, monthly, weekly and daily scales.
- Offer all-years and single-year views, concert/festival/unclassified filters, and interactive dated markers leading to event bills and individual artist timelines.
- Group multi-day festival appearances into one event marker while retaining the specific artist performances and gig links; normal concert bills with support acts remain concerts.
- Aggregate by the configured local timezone, preserve zero-listening intervals, and avoid importing or retaining new third-party setlist data for the overview.
- Add regression tests for calendar alignment, UK DST boundaries, multi-day festival grouping and timeline API validation.

## 0.2.37
- Add a live music collection across all attended performances: distinctive recorded songs, artists seen, and the most-listened and most-often-performed songs based on currently cached setlists.
- Add individual artist live-song comparisons to actual scrobbles, including a clearly qualified list of songs absent from cached setlists (not necessarily never played live).
- Analyse equal 30-day listening windows before and after each gig, excluding concert day; report both raw artist plays and artist share of all scrobbles, with clear coverage and non-causal caveats.
- Respect user-merged artist identities in the gig catalogue and listening timelines, and make artist names clickable from the gig table.
- Do not store or extend retention of setlist.fm song data; analytics are recalculated from the existing expiring cache.

## 0.2.36
- Infer festivals only from **four or more** attended performances at the same venue across one or consecutive days, so ordinary three-act support bills remain concerts.
- Remove the add-on's separate daily setlist.fm API request budget, allowing attendance and setlist checks to continue until done or rate-limited by the provider.
- Honour HTTP 429 and Retry-After across both setlist and attendance workers, preserving progress for later resumption.

## 0.2.35
- Fix the Live gigs interface under the strict Content Security Policy by loading its JavaScript from an external same-origin file.
- Use Home Assistant's actual ingress prefix for gig-page links and requests.
- Make the three-performance festival rule run after manual imports; preserve explicit festival names and manually overridden types on reimport.\n- Display inferred festivals as purple triangles in artist timelines even without a festival name.\n- Add a browser smoke test to prevent a silently blank attendance and festival dashboard.

## 0.2.30
- Fix artist logos sometimes disappearing on song and album details: height limits now apply only to untrimmed images, keeping the full source image scale for accurate CSS alpha-boundary clipping.
- Test that projected visible pixels, not merely the crop container, remain visible at narrow and wide phone widths and desktop in album and song details.

## 0.2.29
- Trim transparent borders around artist logos automatically using a bounded background image inspection.
- Persist only the visible alpha-boundary coordinates with artist metadata; use CSS to clip the original CDN image on artist, album and song detail pages without storing image copies.
- Refresh existing artist-logo metadata once with a versioned cache key; preserve a readable name and the original image on failures.
- Add tests for transparent, opaque, blank and oversized logos, metadata persistence and safe image URLs.

## 0.2.28
- Always display the album title beneath the artist logo (or fallback artist name) in the left column of album details, matching the existing song-title positioning.
- When album cover art is unavailable, show a simple artwork-unavailable message without duplicating the album title.
- Extend browser regressions for album-title placement, missing artwork and failed artist logos.

## 0.2.27
- Give song and album detail panels the same compact cover-led layout, sized like AudioShelf (330px desktop; 72% up to 290px on phones), without an always-visible SONG/ALBUM bar.
- Place artist logos in the left column below the cover, replacing the artist name only when loaded; show the album name in the cover slot only if artwork is missing. Keep song titles beneath the cover.
- Reuse cached/background artist-logo lookups for album and song API responses, including asynchronous artwork refreshes.
- Cover responsive layout, image/logo failure fallbacks and API logo delivery in regression tests.

## 0.2.26
- Make artist/song/album detail analyses compute only the information their detail dialogs display; single-album pages no longer rank the entire music library.
- Fetch only requested MusicBrainz album tracklists when calculating ordinary album estimates, instead of decoding every saved tracklist.
- Move the periodic all-album tracklist discovery scan into an autonomous background scheduler, keeping API requests responsive without waiting for catalogue scans.
- Add regression coverage for lightweight detail queries, scoped metadata reads and scan scheduling.

## 0.2.25
- Repair malformed album listening-analysis cache entries automatically, rather than passing missing play totals to the interface.
- Keep polling even when an ingress proxy returns a pending payload with HTTP 200; protect against incomplete overview responses.
- Show an automatic loading message and cancel abandoned album-detail requests, avoiding repeated background polling after closing a detail.
- Add browser and backend regression coverage for the album detail crash.

## 0.2.24
- Automatically start and periodically resume release-year MusicBrainz lookups after add-on startup, even without opening the Release Years page.
- Keep song and album matching progress visible through 100% completion and show a rolling estimate of time remaining.
- Automatically render previously uncached analytics when ready; the browser polls an explicit pending status rather than showing "try again later".
- Run two cache workers to keep short details responsive while longer global calculations are being prepared.
- Speed up regular album rankings by estimating only visible rows and limiting album-specific song aggregation. Sorting by estimated listens still scores every album.

## 0.2.23
- Redesign album detail around a full-width square album cover, edge-to-edge on phones.
- Put the album artist and title below the cover on the left, with the existing Spotify, record store, and shelf actions stacked on the right.
- Keep artist/song detail layouts and asynchronous artwork updates unchanged.
- Sort release-year heatmap decades newest first and hide individual progress bars above 99% completion.
- Correct original album years by inspecting up to 100 MusicBrainz release groups and accepting verified release-group disambiguations. Recheck legacy album-year results so later editions no longer permanently misdate originals.
- Prefer higher-resolution album artwork sources, falling back to the original thumbnail if needed.

## 0.2.22
- Show the 20 most played albums for a selected year, using the original album release year independently of the song release year, alongside the top 20 songs.
- Report precise background recording and album lookup progress across the full library, with completed matches, unmatched results and pending work distinguished.
- Remove hard catalogue scan caps to allow completion with large listening libraries.

## 0.2.21
- Fit all seven bottom navigation items on one mobile row and make release-year heatmap fluid, with abbreviated year labels on narrow phones.
- Correct release-year attribution by preferring a song’s earliest verified release year across its albums and its MusicBrainz recording date, rather than relying on a newer album release date. Enrich songs even when album dates already exist.

## 0.2.20
- Add release-year heatmap counting every scrobble, with period/source filters, song drill-down and progressive MusicBrainz enrichment. Unidentified years are explicitly excluded.

# Changelog

## 0.2.19

- When choosing estimated album listens, immediately show that the view is updating instead of appearing unresponsive.
- Display live album-tracklist processing progress, including completed, queued, unprocessed, unresolved and short albums. Refresh the progress automatically while metadata is being imported.
- Differentiate genuinely short albums (fewer than six tracks) from albums whose metadata could not be identified, without inventing an estimated listen count.
- Add API and browser regression checks for estimated-listens controls and processing status.


## 0.2.18

- Add estimated album listens using the play count of the third least played track from an identified complete tracklist (at least six songs). Unplayed tracks count as zero; albums with unknown tracklists do not receive guessed estimates.
- Find canonical audio tracklists through paced MusicBrainz metadata lookups, with a Last.fm fallback, and persist the metadata locally. Identify existing albums in the background without reimporting scrobbles.
- Add estimated album listens to global and artist-level album analysis, sortable album rankings, and album details with a track-by-track explanation. Retain total track scrobbles alongside the new measure.
- Respect time periods, vinyl-only listening and existing grouping rules. Update cached analytical results as metadata becomes available.

## 0.2.17

- Automatically combine artist names that differ only by a leading “The”, including renamed artists whose old and new recordings do not overlap. Conflicting artist MusicBrainz IDs prevent this merge; accents and punctuation still require matching recording evidence.
- Reconcile existing scrobbles when upgrading and new evidence as it arrives, retaining originals, song and album groups, the normal merge history and the ability to undo automatic merges without immediately reapplying them.
- Keep uncertain name similarities in artist merge suggestions rather than combining unrelated artists.

## 0.2.12

- Accept TheAudioDB's R2 image CDN in metadata validation and browser image policy. This fixes photos and logos that were previously rejected as unavailable.
- Add TheAudioDB album covers as another fallback, match recognised remaster/deluxe album suffixes conservatively, and retain artist identity checks.
- Display photos and covers as soon as they arrive while other lookups continue. Preserve usable images if another image fails.
- Retry previously cached misses after upgrading, preserve successful URL metadata, allow slower provider responses and pace each provider request. Cache provider outages briefly rather than treating them as day-long missing artwork.

## 0.2.11

- Link Listening Analytics to owned albums and artists in AudioShelf, with separate record store search links.

## 0.2.10

- Artist detail pages show artist photos and transparent logos from TheAudioDB when available. Background lookups cache remote URLs and retain album cover fallback.

## 0.2.9

- Add a Spotify action to artist, album and song detail pages. It opens a Spotify search already scoped to the selected artist, album or track and does not require Spotify credentials.
- Fall back to Deezer's public album metadata when Last.fm has no usable cover image. Keep remote URL-only caching, trusted image hosts and the existing paced background lookup.

## 0.2.8

- Prevent an in-flight background read from restoring the browser session after sign-out. Direct browser sessions now expire seven days after sign-in.

- Find covers in older scrobbles and more of an artist’s albums. When imported images are missing, retrieve small Last.fm album thumbnail URLs in a paced background worker. Store URL metadata only and show a loading or unavailable status.
- Make statistic totals clickable in Overview, Trends and detail pages. Open artist, album, song or scrobble lists with the current item, dates, source and version display retained. Show the item filter in rankings and preserve Back navigation to the detail view.

## 0.2.7

- Save Overview/Trends, detail analyses and artist/album/song rankings across restarts. Show saved results immediately while a single background worker refreshes changed data.
- Refresh saved views nightly at 03:00 in the configured timezone, even when no browser is open. Keep up to 24 recent views per account, including separate date/source/version filters.
- Show when saved results were updated and replace changed results automatically, preserving timeline zoom and scroll. Failed refreshes retain saved results.

## 0.2.6

- Add a Listening Analytics record-and-chart logo to the Home Assistant add-on, web header, login, browser favicon and installed app icons.

## 0.2.5

- Add remote Last.fm album thumbnails to artist, album and song details without storing image files or fetching metadata during page load. Artist/song artwork is labelled with its representative album. Missing or failed covers leave the statistics usable.

## 0.2.4


- Move combined/original version display into Settings and remember the preference.
- Offer selected version names as merge-name choices, preferring names without brackets then the highest scrobble count, with free text editing retained.
- Default to all-time statistics and add Reset to clear date, source, search and item filters.
- Replace the prominent source dropdown with a small highlighted Vinyl only record toggle, and enlarge the statistics icons.
- Widen the diary song column and retain table scrolling on phones.
- Add menu and detail navigation history so browser/Android Back and Forward restore the previous view and filters.

## 0.2.3

- Choose individual versions from merge suggestions, including a subset of already grouped versions, and edit their combined display name before merging. Undo restores previous names and grouping.
- Move sign-out and theme controls into Settings. Put a compact Sync button beside Settings.
- Replace the graph zoom slider with pinch zoom and accessible zoom/reset buttons. Keep one-finger scrolling within the graph.
- Tighten the year/month heatmap gutter and spacing to fit small phone screens.

## 0.2.2

- Identify invalid startup settings by name without printing credentials, including web password length errors.
- Treat null optional credentials and passwords as blank, keeping direct browser access disabled.
- Report storage access failures separately from configuration errors.

## 0.2.1

- Add contained horizontal timeline scrolling and zoom, calendar-year selection, and year/month heatmaps in the library and entity details.
- Add five persistent colour palettes, full-screen phone detail sheets and background scroll locking.
- Replace the full unmerged-song list with suggestions, explained skipped candidates and existing merges, with remembered dismissals and optional artist-specific suffix learning.
- Add loading feedback and revision-aware analysis caching for faster repeated views.
- Add an installable network-only web app with an offline connection notice; private data is never cached in the service worker.

- Improve phone layouts with persistent bottom navigation, larger touch targets, safe-area spacing and readable date controls.
- Add web app manifest and home-screen icons, retaining Home Assistant authentication.
- Add a configurable web password, secure login cookies, CSRF checks, login rate limiting and sign out for an optional direct HTTPS web app.
- Keep Home Assistant Ingress access and disable direct browser access unless a password is configured.

## 0.2.0

- Store authenticated vinyl source reports in the analyser's account database, independently of history sync and reconciliation.
- Add All listening, Vinyl only and Unknown source filters throughout analytics and detail views.
- Add optional local port and shared connection token for Vinyl Guardian. Show connection status and received-report count.

## 0.1.0

- Add a responsive light and dark Last.fm analytics dashboard with date filters, rankings, discovery, rediscovery, artist concentration and listening heatmaps.
- Add resumable history import and periodic sync with transactional storage, duplicate preservation and checked recent-history reconciliation.
- Add reversible song and album grouping, raw-versus-combined totals and version drill-down.
- Add Home Assistant Ingress packaging for amd64 and aarch64, persistent account databases, safe setup, health monitoring and a fictional demo.
