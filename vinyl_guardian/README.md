# Vinyl Guardian

## Record sides and track changes

After recognition, Guardian checks up to five MusicBrainz vinyl releases per album. Only explicitly numbered sides with matching artist and title contribute. Album layouts can differ. When they disagree, the display omits the uncertain side. The chosen sleeve and year are catalogue metadata, not an identification of the precise pressing. Apple album order remains a fallback.

The three- and five-second probes overlap. A fresh five-to-ten-second window now confirms an expected transition. A conflicting late match may trigger another check at ten to seventeen seconds. The predicted ending stays fixed during a retry. After two overruns the track reports reacquisition and Guardian samples fresh audio sooner. Timing offsets alter display position without granting extra listening time.

During playback, up to 24 eight-second excerpts from the current side are kept in RAM. Runout, power-off, an input change, 30 seconds of silence or a restart clears this buffer. If two recognised songs bracket one missing track with matching timing, Guardian may send two separated excerpts through the existing Shazam service. Both identity and playback offsets must agree. It never submits a listen from catalogue order alone. No additional persistent audio library is created.

## Turntable Health

The Turntable Health sensor summarises up to 180 completed sides of at least a minute. Runout timing estimates platter speed and jitter. Quiet motor periods estimate input noise. Transient counts are a proxy for clicks. Changes can also come from music, dust, different cuts or input changes. Compare repeated plays before inspecting the record or stylus. A cross-record flag requires increased clicks on three separate sides with earlier observations. Mono capture does not measure channel balance. No trend changes detector thresholds or audio settings.

The small trend history lives in `/data/turntable_health.json`. Restore the app backup for this history, the stylus counter, the submission queue and attribution retries. The calibration profile remains in backed-up Share. Diagnostic recordings follow the selected external storage directory and require their own media backup. If a history file cannot be parsed, the sensor reports the problem and leaves it intact for recovery.

## ListenBrainz and Listening Analytics

Set a ListenBrainz token for automatic submissions. A nonzero cutover holds earlier queued entries without sending them. Zero allows all dates. A failed submission remains queued in `/data/pending_scrobbles.json` and persistent failures raise a Home Assistant notification. Check token and connectivity. Duration lookup uses Apple followed by MusicBrainz.

Optional vinyl attribution requires `listening_analytics_url`, `listening_analytics_token` and `listening_analytics_username` matching the analyser account. Check the username after upgrade if Supervisor removed obsolete options. Failed reports retry separately in `/data/listening-source-pending.sqlite3` and never cause another ListenBrainz submission.

### Diagnostic audio storage

New experiment event clips are stored as lossless 16-bit FLAC in
`experiments/event_audio` under the configured recording directory. Sample rate,
channels and PCM samples are preserved. Frame traces and JSON metadata remain
alongside each clip. Existing WAV clips remain supported by the review player,
diagnostic ZIP exports, retention rules and offline replay/regression tools.
Existing recordings are not converted. Calibration and continuous dataset WAV
recordings retain their existing format.


While music is playing, every recognised track receives a periodic Shazam check
at 30-second intervals using the latest ten seconds of audio, regardless of
whether its duration is known or it has already scrobbled. A matching identity
preserves the playback clock and scrobble state. A different identity triggers
confirmation from a separate audio window. Failed matches retain the current
identity and are retried on the next interval. Active recognition and boundary
checks can delay a periodic check; delayed checks use fresh audio.
