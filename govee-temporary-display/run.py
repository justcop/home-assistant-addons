"""Generic volatile pixel stream controller for Govee pixeld (52×32 RGB)."""
import base64
import binascii
import json
import os
import urllib.request
import socket
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from reactive import ReactiveController, ensure_ssh_key
from ha_countdown import CountdownBinding, render_frames as render_countdown_frames, selected_artwork_mode, music_metadata, render_music_overlay, music_elapsed, music_clock
from artwork_modes import get_artwork_rgb, list_artwork_modes, is_artwork_mode
import artwork_store
import game_library
import shelf_progress

WIDTH, HEIGHT, FRAME_BYTES = 52, 32, 4992
MAX_FRAMES = 2400
with open("/data/options.json", encoding="utf-8") as file:
    opts = json.load(file)
HOST = opts["host"]
DEFAULT_TIMEOUT = int(opts.get("default_timeout", 30))
MAX_TIMEOUT = int(opts.get("max_timeout", 3600))
state = {"frames": (), "fps": 12., "start": 0., "expires": 0., "loop": False, "last_error": None, "owner": "idle"}
lock = threading.RLock()
udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
reactive = ReactiveController(opts, lock, state)
ssh_key_path = opts.get('ssh_key_file', '/data/ssh/id_ed25519')
public_key = ensure_ssh_key(ssh_key_path)
countdown = CountdownBinding(lock, state)
HA_ART_EVENT = "govee_pixel_studio_animation"
HA_ART_STATUS = "sensor.govee_pixel_studio_artwork_bridge"
HA_API = "http://supervisor/core/api"
HA_ART_MAX_LINE = 350_000
ha_art_status = {"connected": False}
music_session = {"expires":0., "track":None, "error":None, "lookup_key":None, "lookup_at":0., "overlay":True, "cast":False, "fallback_mode":None}
cast_cache={}
MUSIC_BLANK = bytes([7,12,25])*(WIDTH*HEIGHT)


def ha_request(path, payload=None, timeout=5):
    token = os.environ.get("SUPERVISOR_TOKEN")
    if not token:
        raise RuntimeError("Home Assistant API token unavailable")
    req = urllib.request.Request(HA_API + path,
        data=json.dumps(payload).encode("utf-8") if payload is not None else None,
        headers={"Authorization":"Bearer " + token,"Content-Type":"application/json"})
    return urllib.request.urlopen(req, timeout=timeout)


def ha_art_report(status, **fields):
    ha_art_status.update(status=status, **fields)
    try:
        with ha_request("/states/" + HA_ART_STATUS, {
            "state": status, "attributes": {"friendly_name":"Govee Pixel Studio artwork bridge",
                                           **ha_art_status}}):
            pass
    except (OSError, RuntimeError):
        pass


def ha_art_notify(message=None, *, problem="upload"):
    try:
        action = "create" if message else "dismiss"
        data = {"notification_id":"govee_pixel_studio_artwork_bridge_" + problem}
        if message:
            data.update(title="Govee Pixel Studio artwork bridge",message=message)
        with ha_request("/services/persistent_notification/" + action, data):
            pass
    except (OSError, RuntimeError):
        pass


def ha_record(entity_id):
    with ha_request("/states/" + entity_id) as response:
        return json.load(response)


def ha_state(entity_id):
    return ha_record(entity_id).get("state")


KEF_PLAYERS = ("media_player.justin_lounge_kef_lsx_ii_lt_2",
               "media_player.lsx_ii_lt_070a5b",
               "media_player.justin_lounge_kef_lsx_ii_lt")


def vinyl_music_track(previous=None):
    # Vinyl Guardian publishes recognition metadata, but can retain a track
    # while the stylus is paused. Require its actual playing detector.
    if (ha_state("binary_sensor.vinyl_guardian_turntable_power") != "on"
            or ha_state("sensor.vinyl_guardian_vinyl_status") != "Playing"):
        return None
    record=ha_record("sensor.vinyl_guardian_vinyl_current_track")
    if record.get("state") in ("Not Playing","Searching...","unknown","unavailable","Offline","Calibration Mode"):
        return None
    attrs=record.get("attributes",{})
    title=attrs.get("title")
    if not title:
        return None
    now=time.time()
    try:
        pos=max(0,now-float(attrs["start_timestamp"]))
    except (KeyError,TypeError,ValueError,OverflowError):
        pos=None
    normalized={"state":"playing","attributes":{
        "media_title":title,"media_artist":attrs.get("artist"),
        "media_album_name":attrs.get("album"),
        "media_content_id":"vinyl:"+str(attrs.get("identity_key") or title),
        "media_position":pos,
        "media_duration":attrs.get("duration") if attrs.get("duration_known",False) else None}}
    return music_metadata(normalized,now,time.monotonic(),previous)


def current_music_track(previous=None):
    for entity in KEF_PLAYERS:
        try:
            track=music_metadata(ha_record(entity),time.time(),time.monotonic(),previous)
        except OSError:
            continue
        if track is not None:
            return track
    try:
        return vinyl_music_track(previous)
    except OSError:
        return None


def music_display_allowed():
    return (ha_state("switch.ps5_044_power") == "off"
            and ha_state("light.govee_pixel_display") == "on"
            and ha_state("switch.tv_backlight_dreamview") == "off")


def start_music_artwork(frames, timeout):
    if not ha_music_allowed():
        return False
    with lock:
        if countdown.status.get("active") or (snapshot() is not None and state.get("owner") != "ha_music"):
            return False
        state.update(frames=frames,fps=12.,loop=True,start=time.monotonic(),
                     expires=time.monotonic()+timeout,owner="ha_music",music_blank=False,music_match=None)
        return True



def ha_music_allowed():
    # Never take over another activity or a powered-off panel.
    return music_display_allowed() and current_music_track() is not None


def handle_ha_artwork(data):
    request_id = data.get("request_id") if isinstance(data,dict) else None
    if not isinstance(request_id,str) or not 8 <= len(request_id) <= 64:
        return
    item = None
    try:
        if set(data) - {"request_id","name","frames_zlib_base64","timeout","play"}:
            raise ValueError("Unsupported artwork request fields")
        frames64 = data.get("frames_zlib_base64")
        if not isinstance(frames64,str) or not 1 <= len(frames64) <= 250_000:
            raise ValueError("Animation payload must be 1–250000 base64 characters")
        timeout = data.get("timeout",30)
        if type(timeout) is not int or not 1 <= timeout <= min(MAX_TIMEOUT,1800):
            raise ValueError("Animation timeout must be 1–1800 seconds")
        play = data.get("play",True)
        if type(play) is not bool:
            raise ValueError("play must be a boolean")
        item = artwork_store.save({"name":data.get("name"),"frames_zlib_base64":frames64},
                                  request_id=request_id)
        shown = play and start_music_artwork(artwork_store.get_frames(item["id"]),timeout)
        ha_art_report("playing" if shown else "saved",request_id=request_id,
                      artwork_id=item["id"],error=None,last_success=int(time.time()))
        ha_art_notify()
    except (OSError, RuntimeError, TypeError, ValueError) as exc:
        # Do not log the supplied payload or expose e.g. a token from an HTTP error.
        ha_art_report("error",request_id=request_id,artwork_id=item["id"] if item else None,
                      error="Artwork request failed; check gallery storage and request format.")
        if isinstance(exc,(OSError,RuntimeError)):
            ha_art_notify("Artwork request could not finish. Check the Pixel Studio external storage "
                          "and Home Assistant connection; the existing gallery is retained.")


def ha_artwork_events():
    failures=0
    while True:
        try:
            with ha_request("/stream?restrict=" + HA_ART_EVENT,timeout=90) as stream:
                if stream.headers.get_content_type() != "text/event-stream":
                    raise ValueError("Unexpected HA event response")
                ha_art_report("ready",connected=True)
                established=False
                # HA sends periodic ping lines. Ignore everything except the exact event.
                while True:
                    line=stream.readline(HA_ART_MAX_LINE+1)
                    if not line:
                        raise OSError("Home Assistant stream closed")
                    if len(line)>HA_ART_MAX_LINE:
                        raise ValueError("Artwork event exceeds size limit")
                    if not line.startswith(b"data: "):
                        continue
                    raw=line[6:].strip()
                    if not established:
                        established=True
                        failures=0
                        ha_art_notify(problem="stream")
                    if not raw.startswith(b"{"):
                        continue
                    event=json.loads(raw)
                    if isinstance(event,dict) and event.get("event_type")==HA_ART_EVENT:
                        handle_ha_artwork(event.get("data"))
        except (OSError, RuntimeError, ValueError):
            failures+=1
            ha_art_report("disconnected",connected=False)
            if failures==3:
                ha_art_notify("The Home Assistant artwork event stream is unavailable. "
                              "New remote artwork uploads will not be received. "
                              "Check the app and Home Assistant connection.",problem="stream")
            time.sleep(min(30,2**min(failures,5)))


def resolve_music_artwork(track):
    return shelf_progress.resolve(track["artist"], track["title"])


def save_artwork_batch(items):
    """Create-only, individually acknowledged and retry-safe gallery uploads."""
    if not isinstance(items,list) or not 1<=len(items)<=12:
        raise ValueError("Artwork batch must contain 1–12 entries")
    if any(not isinstance(it,dict) or it.get("id") is not None or not it.get("request_id") for it in items):
        raise ValueError("Every batch entry must be create-only and have a request ID")
    results=[]
    for item in items:
        request_id=item["request_id"]
        try:
            created=artwork_store.save(item,request_id=request_id)
            results.append({"request_id":request_id,"ok":True,"item":created})
        except (OSError,ValueError) as exc:
            results.append({"request_id":request_id,"ok":False,"error":str(exc)[:200]})
    return results


def publish_cast_track(track):
    """Present digital or vinyl metadata in the existing Vinyl Guardian card format."""
    playing=track is not None
    pos=music_elapsed(track,time.monotonic()) if playing else None
    dur=track.get("duration") if playing else None
    if playing:
        attrs={"title":track["title"],"artist":track["artist"],"album":track["album"],
               "duration":dur if dur is not None else 0,"duration_known":dur is not None,
               "start_timestamp":round(time.time()-pos) if pos is not None else None}
        name=track["title"]+" - "+track["artist"]
        if pos is not None and dur and dur>0:
            filled=max(0,min(10,int(pos/dur*10)))
            progress="["+"█"*filled+"░"*(10-filled)+"] "+music_clock(pos).zfill(5)+" / "+music_clock(dur).zfill(5)
        else:
            progress="▶ "+music_clock(pos).zfill(5)+" / "+music_clock(dur).zfill(5)
    else:
        attrs={}
        name="Not Playing"
        progress="[░░░░░░░░░░] 00:00 / 00:00"
    records={
        "binary_sensor.govee_music_cast_power":("on" if playing else "off",{}),
        "sensor.govee_music_cast_status":("Playing" if playing else "Powered Off",{}),
        "sensor.govee_music_cast_track":(name,attrs),
        "sensor.govee_music_cast_progress":(progress,{})}
    for entity,(value,attributes) in records.items():
        payload={"state":value,"attributes":{"friendly_name":entity.split(".")[1].replace("_"," ").title(),**attributes}}
        if cast_cache.get(entity)==payload:
            continue
        try:
            with ha_request("/states/"+entity,payload):
                pass
            cast_cache[entity]=payload
        except (OSError,RuntimeError):
            # Retry changed states at the next music tick; never cache a failed write.
            pass


def update_music_metadata():
    with lock:
        now=time.monotonic()
        active=now<music_session["expires"]
        current=state.get("owner")=="ha_music"
        previous=music_session["track"]
        if not active and not current:
            music_session.update(track=None,error=None,lookup_key=None,lookup_at=0.)
            return
    try:
        track=current_music_track(previous)
        allowed=track is not None and music_display_allowed()
        error=None
    except (OSError,RuntimeError,ValueError):
        allowed=False
        track=None
        error="Home Assistant music state unavailable"
    # Resolve on a track change or periodically while missing, so a newly
    # saved ahead-of-time match appears without restarting the session.
    matched_id=None
    matched_frames=None
    fallback_frames=None
    lookup=False
    with lock:
        now=time.monotonic()
        active=now<music_session["expires"]
        current=state.get("owner")=="ha_music"
        safe=active and allowed and not countdown.status.get("active") and (current or snapshot() is None)
        key=track.get("key") if track else None
        if safe and key is not None:
            lookup=(key!=music_session.get("lookup_key") or now-music_session.get("lookup_at",0.)>=10)
            if lookup:
                music_session.update(lookup_key=key,lookup_at=now)
    if lookup:
        try:
            matched_id=resolve_music_artwork(track)
            if matched_id and matched_id!=state.get("music_match"):
                matched_frames=artwork_store.get_frames(matched_id)
            elif not matched_id and not music_session["overlay"] and music_session.get("fallback_mode") and (not current or state.get("music_match")):
                fallback_frames=artwork_store.get_frames(music_session["fallback_mode"])
        except (OSError,ValueError):
            error="Matched music artwork could not be read"
    with lock:
        now=time.monotonic()
        active=now<music_session["expires"]
        current=state.get("owner")=="ha_music"
        music_session.update(track=track if (active or current) else None,error=error)
        if not allowed:
            music_session.update(lookup_key=None,lookup_at=0.)
            if current:
                clear()
            return
        if active and not countdown.status.get("active") and (current or snapshot() is None):
            lease=min(now+12,music_session["expires"])
            if matched_frames is not None:
                state.update(frames=matched_frames,fps=12.,loop=True,start=now,expires=lease,
                             owner="ha_music",music_blank=False,music_match=matched_id)
            elif current and state.get("music_match") and lookup and not matched_id and not error:
                # A new unmatched song must not display the previous song's artwork.
                clear()
                state.update(frames=fallback_frames or (MUSIC_BLANK,),fps=12.,loop=True,start=now,expires=lease,
                             owner="ha_music",music_blank=True,music_match=None)
            elif snapshot() is None:
                state.update(frames=fallback_frames or (MUSIC_BLANK,),fps=12.,loop=True,start=now,expires=lease,
                             owner="ha_music",music_blank=True,music_match=None)
            elif current and (state.get("music_blank") or state.get("music_match")):
                state["expires"]=lease


def follow_kef_artwork():
    """Run only outside explicit sessions. Yield to all other display owners."""
    with lock:
        if time.monotonic() < music_session["expires"]:
            return
        if state.get("owner") != "kef_auto" and snapshot() is not None:
            return
    track = None
    match = frames = None
    error = None
    try:
        if ha_state("switch.floor_lamp_2_dreamview") == "on":
            for entity in KEF_PLAYERS:
                try:
                    track = music_metadata(ha_record(entity), time.time(), time.monotonic())
                except OSError:
                    continue
                if track:
                    break
        if (track and ha_state("light.govee_pixel_display") == "on"
                and ha_state("switch.tv_backlight_dreamview") == "off"
                and ha_state("switch.ps5_044_power") != "on"
                and ha_state("input_boolean.govee_automatic_gaming_dreamview_active") == "off"):
            match = resolve_music_artwork(track)
            if match:
                with lock:
                    if state.get("owner") == "kef_auto" and state.get("music_match") == match:
                        frames = state["frames"]
                if not frames:
                    frames = artwork_store.get_frames(match)
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, AttributeError):
        error = "Automatic KEF artwork or Home Assistant state unavailable"
        frames = None
    with lock:
        now = time.monotonic()
        if now < music_session["expires"]:
            return
        music_session["error"] = error
        ours = state.get("owner") == "kef_auto"
        if not frames or countdown.status.get("active"):
            if ours:
                clear()
        elif ours and state.get("music_match") == match:
            state["expires"] = now + 8
        elif ours or snapshot() is None:
            state.update(frames=frames, fps=12., loop=True, start=now, expires=now+8,
                         owner="kef_auto", music_blank=False, music_match=match)


def ha_music_guard():
    while True:
        time.sleep(2)
        with lock:
            if state.get("owner") == "kef_auto" and time.monotonic() < music_session["expires"]:
                clear()
        update_music_metadata()
        follow_kef_artwork()
        with lock:
            cast=music_session.get("cast") and time.monotonic()<music_session["expires"]
            track=music_session["track"] if cast else None
        if cast or cast_cache:
            publish_cast_track(track)


def clear():
    state.update(frames=(), start=0., expires=0., loop=False, owner="idle",music_blank=False,music_match=None)

def snapshot():
    now = time.monotonic()
    frames = state["frames"]
    if not frames or now >= state["expires"]:
        return None
    index = int((now - state["start"]) * state["fps"])
    if not state["loop"] and index >= len(frames):
        return None
    return frames[index % len(frames)]

def sender():
    """Stream even static frames for pixeld live-mode heartbeat; never transmit at idle."""
    while True:
        with lock:
            frame = snapshot()
            if frame is None and state["frames"]:
                clear()
            track=music_session["track"] if state.get("owner")=="ha_music" and music_session.get("overlay",True) else None
        if frame is not None and track is not None:
            frame=render_music_overlay(frame,track,time.monotonic())
        if frame is not None:
            try:
                udp.sendto(frame, (HOST, 7777))
                with lock:
                    state["last_error"] = None
            except OSError as exc:
                with lock:
                    state["last_error"] = str(exc)
        time.sleep(1/12)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(fmt % args, flush=True)

    def reply(self, code, payload):
        data = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path in ("/", "/index.html"):
            html = Path("/index.html").read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
        elif self.path == "/api/audio/ssh-public-key":
            self.reply(200, {"public_key": public_key,
                             "username": opts.get("ssh_user", "root"),
                             "host": HOST})
        elif self.path == "/api/games":
            try:
                self.reply(200,{"games":game_library.list_games()})
            except (OSError,ValueError,TypeError,KeyError) as exc:
                self.reply(503,{"error":str(exc)[:250]})
        elif self.path in ("/api/shelf/summary", "/api/shelf/queue", "/api/shelf/project"):
            self.reply(200, shelf_progress.report(self.path.rsplit("/", 1)[-1]))
        elif self.path == "/api/artwork/storage":
            self.reply(200, artwork_store.gallery()["storage"])
        elif self.path == "/api/artwork/gallery":
            self.reply(200, artwork_store.gallery())
        elif self.path.startswith("/api/artwork/image/"):
            try:
                mode=self.path.split("?")[0].rsplit("/",1)[-1]
                png=artwork_store.get_png(mode)
                self.send_response(200)
                self.send_header("Content-Type","image/gif" if png.startswith(b"GIF") else "image/png")
                self.send_header("Cache-Control","no-store")
                self.send_header("X-Content-Type-Options","nosniff")
                self.send_header("Content-Length",str(len(png)))
                self.end_headers()
                self.wfile.write(png)
            except (ValueError,OSError) as exc:
                self.reply(404,{"error":str(exc)})
        elif self.path == "/api/artwork/modes":
            with lock:
                cfg=countdown.config
                self.reply(200, {"modes":list_artwork_modes(),
                                 "selection":cfg.get("artwork_mode") if cfg else None,
                                 "selected_artwork_mode":countdown.status.get("selected_artwork_mode"),
                                 "game_entity":cfg.get("game_entity") if cfg else None,
                                 "game_title":countdown.status.get("game_title")})
        elif self.path == "/api/countdown/status":
            with lock:
                self.reply(200, dict(countdown.status, owner=state.get("owner","idle")))
        elif self.path == "/api/audio/status":
            with lock:
                self.reply(200, dict(reactive.metrics))
        elif self.path == "/api/status":
            with lock:
                frame = snapshot()
                self.reply(200, {"active": frame is not None, "seconds_remaining":
                    max(0, round(state["expires"] - time.monotonic(), 1)) if frame is not None else 0,
                    "frame_count": len(state["frames"]), "fps": state["fps"], "loop": state["loop"],
                    "host": HOST, "width": WIDTH, "height": HEIGHT, "last_error": state["last_error"],
                    "owner": state.get("owner", "idle"), "automatic_kef": True,
                    "matched_artwork": state.get("music_match") if state.get("owner") == "kef_auto" else None,
                    "ha_artwork_bridge": dict(ha_art_status),
                    "music_session":{"active": time.monotonic()<music_session["expires"],
                                     "seconds_remaining":max(0,round(music_session["expires"]-time.monotonic())),
                                     "track":music_session["track"],"error":music_session["error"],
                                     "overlay":music_session["overlay"],"cast":music_session["cast"],"fallback_mode":music_session["fallback_mode"]}})
        else:
            self.reply(404, {"error": "not found"})

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if not 2 <= n <= 4_000_000:
                return self.reply(413, {"error": "request exceeds 4 MB"})
            body = json.loads(self.rfile.read(n))
            if not isinstance(body, dict):
                raise ValueError("expected JSON object")
            if self.path == "/api/clear":
                with lock:
                    reactive.stop()
                    clear()
                return self.reply(200, {"ok": True, "active": False})
            if self.path == "/api/games/update":
                return self.reply(200,{"game":game_library.update(body)})
            if self.path == "/api/shelf/resolve":
                mode = shelf_progress.resolve(shelf_progress.clean(body["artist"]),
                                              shelf_progress.clean(body["title"], 450))
                return self.reply(200, {"matched": mode is not None, "mode": mode})
            if self.path == "/api/shelf/import":
                return self.reply(200, shelf_progress.install(body))
            if self.path == "/api/shelf/check":
                shelf_progress.WAKE.set()
                return self.reply(200, {"queued": True})
            if self.path == "/api/artwork/music-labels":
                return self.reply(200, {"updated": artwork_store.label_music(body.get("labels"))})
            if self.path == "/api/artwork/save":
                item=artwork_store.save(body)
                return self.reply(200,{"ok":True,"item":item})
            if self.path == "/api/artwork/save-batch":
                results=save_artwork_batch(body.get("items"))
                return self.reply(200,{"ok":all(r["ok"] for r in results),"results":results})
            if self.path == "/api/artwork/delete":
                artwork_store.delete(body.get("id"))
                return self.reply(200,{"ok":True})
            if self.path == "/api/artwork/resolve":
                kind=body.get("kind")
                value=body.get("value")
                mode=artwork_store.resolve(kind,value)
                if not mode and kind == "song" and " — " in value:
                    mode=shelf_progress.lookup(shelf_progress.music_index(artwork_store.gallery()["items"]),
                                               *value.split(" — ", 1))
                if bool(body.get("show",False)) and mode:
                    timeout=int(body.get("timeout",DEFAULT_TIMEOUT))
                    if not 1<=timeout<=MAX_TIMEOUT:
                        raise ValueError("timeout out of range")
                    frames=artwork_store.get_frames(mode) if artwork_store.exists(mode) else (get_artwork_rgb(mode),)
                    with lock:
                        reactive.stop()
                        state.update(frames=frames,fps=12.,loop=True,
                                     start=time.monotonic(),
                                     expires=time.monotonic()+timeout,owner="manual")
                return self.reply(200,{"ok":True,"mode":mode,"matched":mode is not None})
            if self.path == "/api/artwork/preview-countdown":
                mode=body.get("mode")
                if not is_artwork_mode(mode):
                    raise ValueError("unknown artwork mode")
                remaining=int(body.get("remaining",2100))
                timeout=int(body.get("timeout",10))
                if not 0<=remaining<=359999 or not 1<=timeout<=30:
                    raise ValueError("invalid countdown preview")
                with lock:
                    if countdown.config is None:
                        return self.reply(409,{"error":"countdown is not configured"})
                    preview_cfg=dict(countdown.config,artwork_mode=mode)
                    frames=render_countdown_frames(preview_cfg,remaining)
                    reactive.stop()
                    state.update(frames=frames,fps=12.,loop=True,
                                 start=time.monotonic(),
                                 expires=time.monotonic()+timeout,owner="manual")
                return self.reply(200,{"ok":True,"mode":mode,"timeout":timeout,"frames":len(frames),"fps":12})
            if self.path == "/api/music/session":
                enabled=body.get("enabled",True)
                timeout=body.get("timeout",43200)
                overlay=body.get("overlay",music_session.get("overlay",True))
                cast=body.get("cast",music_session.get("cast",False))
                fallback_mode=body.get("fallback_mode",music_session.get("fallback_mode"))
                if fallback_mode is not None and (not isinstance(fallback_mode,str) or not artwork_store.exists(fallback_mode)):
                    raise ValueError("Unknown fallback artwork")
                if type(enabled) is not bool or type(overlay) is not bool or type(cast) is not bool or type(timeout) is not int or not 1<=timeout<=43200:
                    raise ValueError("Music session flags must be booleans and timeout 1–43200 seconds")
                with lock:
                    music_session["expires"]=time.monotonic()+timeout if enabled else 0.
                    music_session.update(lookup_key=None,lookup_at=0.,overlay=overlay,cast=cast if enabled else False,fallback_mode=fallback_mode)
                    if not enabled:
                        music_session["track"]=None
                        if state.get("owner")=="ha_music":
                            clear()
                return self.reply(200,{"ok":True,"enabled":enabled,"timeout":timeout if enabled else 0,"overlay":overlay,"cast":cast if enabled else False,"fallback_mode":fallback_mode})
            if self.path == "/api/artwork/show":
                mode=body.get("mode")
                timeout=int(body.get("timeout", DEFAULT_TIMEOUT))
                if not 1 <= timeout <= MAX_TIMEOUT:
                    raise ValueError("timeout out of range")
                frames=artwork_store.get_frames(mode) if artwork_store.exists(mode) else (get_artwork_rgb(mode),)
                if body.get("music") is True:
                    if not start_music_artwork(frames,timeout):
                        return self.reply(409,{"error":"Music playback unavailable or screen belongs to another activity"})
                    return self.reply(200,{"ok":True,"mode":mode,"timeout":timeout,"music":True})
                with lock:
                    reactive.stop()
                    state.update(frames=frames, fps=12., loop=True,
                                 start=time.monotonic(),
                                 expires=time.monotonic()+timeout, owner="manual")
                return self.reply(200, {"ok":True,"mode":mode,"timeout":timeout})
            if self.path == "/api/countdown/preview":
                seconds = int(body.get("remaining", 3600))
                timeout = int(body.get("timeout", 10))
                if not 0 <= seconds <= 359999 or not 1 <= timeout <= 30:
                    raise ValueError("preview duration or time remaining outside range")
                with lock:
                    if countdown.config is None:
                        return self.reply(409, {"error": "configure countdown first"})
                    # Optional simulated title allows testing game selection
                    # without starting a PS5 session or modifying its timer.
                    title=body.get("game_title",countdown.status.get("game_title"))
                    if title is not None and (not isinstance(title,str) or len(title)>160):
                        raise ValueError("invalid game_title")
                    activity=body.get("activity","playing" if title else countdown.status.get("ps5_activity","none"))
                    if not isinstance(activity,str) or len(activity)>50:
                        raise ValueError("invalid activity")
                    mode=selected_artwork_mode(countdown.config,title,activity)
                    reactive.stop()
                    state.update(frames=render_countdown_frames(countdown.config,seconds,title,activity),
                                 start=time.monotonic(),fps=12.,loop=True,
                                 expires=time.monotonic()+timeout, owner="manual")
                return self.reply(200, {"ok":True,"preview_seconds":timeout,"artwork_mode":mode,"frames":len(state["frames"]),"fps":12})
            if self.path == "/api/countdown/configure":
                current = countdown.configure(body)
                return self.reply(200, {"ok": True, "binding": current})
            if self.path == "/api/reactive/start":
                timeout = int(body.get("timeout", DEFAULT_TIMEOUT))
                if not 1 <= timeout <= MAX_TIMEOUT:
                    raise ValueError("timeout out of range")
                key_path = ssh_key_path
                if not Path(key_path).is_file():
                    return self.reply(503, {"error": "SSH key missing from " + key_path})
                reactive.start(timeout, body.get("renderer", "psychedelic"))
                with lock:
                    state["owner"] = "reactive"
                return self.reply(200, {"ok": True, "timeout": timeout,
                                        "audio_source": "Govee built-in microphone",
                                        "renderer": reactive.metrics.get("renderer")})
            if self.path == "/api/heartbeat":
                timeout = int(body.get("timeout", DEFAULT_TIMEOUT))
                if not 1 <= timeout <= MAX_TIMEOUT:
                    raise ValueError("timeout out of range")
                with lock:
                    if snapshot() is None:
                        return self.reply(409, {"error": "nothing playing"})
                    state["expires"] = time.monotonic() + timeout
                return self.reply(200, {"ok": True, "timeout": timeout})
            if self.path == "/api/show":
                frame = base64.b64decode(body["rgb_base64"], validate=True)
                if len(frame) != FRAME_BYTES:
                    raise ValueError("expected exactly 4992 RGB bytes")
                fps, frames, looping = 12., (frame,), True
                timeout = int(body.get("timeout", DEFAULT_TIMEOUT))
            elif self.path == "/api/play":
                fps = float(body.get("fps", 12))
                if not 1 <= fps <= 12:
                    raise ValueError("fps must be 1–12")
                raw = base64.b64decode(body["frames_zlib_base64"], validate=True)
                decoder = zlib.decompressobj()
                decoded = decoder.decompress(raw, FRAME_BYTES * MAX_FRAMES + 1)
                if decoder.unconsumed_tail or len(decoded) > FRAME_BYTES * MAX_FRAMES or not decoder.eof:
                    raise ValueError("animation exceeds limits or invalid zlib")
                decoded += decoder.flush()
                if len(decoded) == 0 or len(decoded) % FRAME_BYTES:
                    raise ValueError("decompressed payload must contain whole 4992-byte RGB frames")
                frames = tuple(decoded[i:i+FRAME_BYTES] for i in range(0, len(decoded), FRAME_BYTES))
                looping = bool(body.get("loop", False))
                duration = len(frames) / fps
                timeout = int(body.get("timeout", max(1, int(duration + .999))))
            else:
                return self.reply(404, {"error": "not found"})
            if not 1 <= timeout <= MAX_TIMEOUT:
                raise ValueError("timeout out of range")
            with lock:
                reactive.stop()
                state.update(frames=frames, fps=fps, loop=looping, owner="manual",
                             start=time.monotonic(), expires=time.monotonic()+timeout)
            return self.reply(200, {"ok": True, "frames": len(frames), "fps": fps, "loop": looping,
                                    "timeout": timeout})
        except OSError as exc:
            return self.reply(503, {"error": str(exc)[:350]})
        except (KeyError, ValueError, TypeError, binascii.Error, json.JSONDecodeError, zlib.error) as exc:
            return self.reply(400, {"error": str(exc)})

def project_notification(message):
    data = {"notification_id": "govee_shelf_progress"}
    if message:
        data.update(title="Govee Pixel Studio · AudioShelf", message=message)
    with ha_request("/services/persistent_notification/" + ("create" if message else "dismiss"), data):
        pass


threading.Thread(target=shelf_progress.audit, args=(project_notification,),
                 name="shelf-audit", daemon=True).start()
threading.Thread(target=sender, name="udp-sender", daemon=True).start()
threading.Thread(target=ha_artwork_events, name="ha-artwork-events", daemon=True).start()
threading.Thread(target=ha_music_guard, name="ha-music-guard", daemon=True).start()
print(f"Govee pixel transport :8098 -> {HOST}:7777", flush=True)
ThreadingHTTPServer(("0.0.0.0", 8098), Handler).serve_forever()
