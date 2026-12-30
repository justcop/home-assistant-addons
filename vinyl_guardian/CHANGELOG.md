# Changelog

## Side recognition and turntable health

- Check physical vinyl layouts, verify possible missed songs against buffered audio and resolve track changes in capture order.
- Report speed, runout, input noise and record-specific click trends.
- Use ListenBrainz exclusively. Preserve pre-cutover queue entries and separate Listening Analytics attribution.

## 5.10.7

- Report accepted vinyl scrobbles to Listening Analytics using an optional URL and shared token.
- Retain only pending delivery notifications, retry in the background during outages, and remove them after acknowledgement.
- Verify Last.fm acceptance and use returned corrected metadata for attribution. Failed or ignored submissions no longer appear as successful scrobbles.
