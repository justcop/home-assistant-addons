# Gizzard Download (temporary)

One-shot, manually started app for artist-authorized, direct free FLAC downloads from the official King Gizzard Bandcamp catalogue. Uses the pinned free-bandcamp-downloader package for catalogue and album parsing; only follows direct free-download links. Does not submit email, buy anything, use cookies, or bypass access controls. Bandcamp restricts automated scraping in its acceptable-use policy; use only with appropriate permission. Stops on access denial or rate limiting.

Output: /media/storage/music/King Gizzard & The Lizard Wizard. Ensure /media/storage is mounted before starting. Each album is staged, ZIP-validated and moved into place only when complete. Existing folders are never overwritten. Restart manually to retry. A report in .download-report.json records successful, skipped and failed albums. Music remains after uninstall; no periodic sync or playback setup.
