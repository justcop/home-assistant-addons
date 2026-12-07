# Gizzard Download — sequential catalogue archive

The normal browser checkout was successfully tested with 12 Bar Bruise in FLAC. Source archives are retained in `/media/storage/music/bandcamp-inbox`; validated albums go into `/media/storage/music/King Gizzard & The Lizard Wizard`.

Bandcamp's acceptable-use policy restricts automated scraping. Batch mode is disabled unless you have confirmed platform permission. Only after obtaining that permission, create `bandcamp-batch-authorized.txt` in the inbox containing exactly `I confirm Bandcamp permits this automated batch`, then manually start the app. Do not use this file to bypass a restriction. No payment, email submission, stealth, alternate download hosts, automatic retry or parallel checkout.

## Progress and resume

The app discovers visible official album links, processes one at a time, and pauses 30 seconds between downloads. It skips verified existing imports, including 12 Bar Bruise, and stops on the first unexpected error or access restriction. The Home Assistant app Log tab shows numbered album stages, preparation heartbeats, completed counts, bytes saved, elapsed time and errors. Browser transfers do not currently expose a byte-by-byte progress meter.

The atomically updated `.catalogue-progress.json` in the artist library records each album's status, stage, timestamps, elapsed time, output folder and archive size where available. Restart manually after resolving an error; completed imports are checked before downloading. No files are overwritten or deleted. If a run is interrupted after a ZIP was saved but before import, use the offline importer before restarting to avoid an existing archive collision.
