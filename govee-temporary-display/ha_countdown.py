"""Reusable Home Assistant state-driven countdown overlay for the pixel display.

Reads two HA entity states through the Supervisor's authenticated local API.
The template is stored in the add-on's /data, not in Home Assistant config.
"""
import json
import math
from datetime import datetime
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from artwork_modes import get_artwork_rgb, is_artwork_mode, resolve_game_artwork
from artwork_store import get_frames
import game_library

W,H=52,32
FILE=Path("/data/countdown_binding.json")
FONT={
"A":["010","101","111","101","101"],"B":["110","101","110","101","110"],
"C":["011","100","100","100","011"],"D":["110","101","101","101","110"],
"E":["111","100","110","100","111"],"F":["111","100","110","100","100"],
"G":["011","100","101","101","011"],"H":["101","101","111","101","101"],
"I":["111","010","010","010","111"],"J":["011","001","001","101","010"],
"K":["101","101","110","101","101"],"L":["100","100","100","100","111"],
"M":["101","111","111","101","101"],"N":["101","111","111","111","101"],
"O":["010","101","101","101","010"],"P":["110","101","110","100","100"],
"Q":["010","101","101","111","011"],"R":["110","101","110","101","101"],
"S":["011","100","010","001","110"],"T":["111","010","010","010","010"],
"U":["101","101","101","101","111"],"V":["101","101","101","101","010"],
"W":["101","101","111","111","101"],"X":["101","101","010","101","101"],
"Y":["101","101","010","010","010"],"Z":["111","001","010","100","111"],
"0":["111","101","101","101","111"],"1":["010","110","010","010","111"],
"2":["110","001","111","100","111"],"3":["110","001","011","001","110"],
"4":["101","101","111","001","001"],"5":["111","100","110","001","110"],
"6":["011","100","111","101","111"],"7":["111","001","010","010","010"],
"8":["111","101","111","101","111"],"9":["111","101","111","001","110"],
":":["0","1","0","1","0"]," ":["000"]*5,
}

# A 3x5 pixel lettering system remains readable at the physical 52x32 size.
MUSIC_FONT = dict(FONT, **{".":["000","000","000","000","010"],
                         "-":["000","000","111","000","000"],
                         "/":["001","001","010","100","100"],
                         "&":["010","101","010","101","011"],
                         "'":["010","010","000","000","000"],
                         "?":["110","001","010","000","010"]})


def music_metadata(record, now_wall, now_mono, previous=None):
    """Capture a live player snapshot and anchor its track clock to monotonic time."""
    if not isinstance(record,dict) or record.get("state")!="playing":
        return None
    attr=record.get("attributes",{})
    title=str(attr.get("media_title") or "").strip()[:200]
    if not title:
        return None
    artist=str(attr.get("media_artist") or "Unknown artist").strip()[:200]
    album=str(attr.get("media_album_name") or "Unknown album").strip()[:200]
    key=(str(attr.get("media_content_id") or title),artist,title,album)
    def number(value):
        try:
            n=float(value)
            return n if math.isfinite(n) and n>=0 else None
        except (TypeError,ValueError):
            return None
    pos=number(attr.get("media_position"))
    duration=number(attr.get("media_duration"))
    updated=attr.get("media_position_updated_at")
    if pos is not None and isinstance(updated,str):
        try:
            stamp=datetime.fromisoformat(updated.replace("Z","+00:00"))
            if stamp.tzinfo is not None:
                pos+=max(0,now_wall-stamp.timestamp())
        except (ValueError,OverflowError):
            pass
    elif pos is not None and previous and previous.get("key")==key and previous.get("raw_position")==pos:
        pos=music_elapsed(previous,now_mono)
    if pos is not None and duration is not None:
        pos=min(pos,duration)
    same=previous and previous.get("key")==key
    return {"key":key,"artist":artist,"title":title,"album":album,
            "position":pos,"raw_position":number(attr.get("media_position")),
            "duration":duration,"anchor":now_mono,
            "scroll_start":previous["scroll_start"] if same else now_mono}


def music_elapsed(track, now_mono):
    if track.get("position") is None:
        return None
    pos=track["position"]+max(0,now_mono-track["anchor"])
    return min(pos,track["duration"]) if track.get("duration") is not None else pos


def music_clock(value):
    if value is None:
        return "--:--"
    seconds=int(max(0,value))
    return f"{seconds//60}:{seconds%60:02d}"


def render_music_overlay(background, track, now_mono):
    """Three independent scrolling rows + live elapsed/total timer and progress bar."""
    if len(background)!=W*H*3:
        raise ValueError("Invalid music background size")
    out=bytearray(v//4 for v in background)
    def pixel(x,y,color):
        if 0<=x<W and 0<=y<H:
            offset=(y*W+x)*3
            out[offset:offset+3]=bytes(color)
    def glyphs(text):
        return [MUSIC_FONT.get(ch,MUSIC_FONT["?"]) for ch in text.upper()]
    def width(gs):
        return sum(len(g[0])+1 for g in gs)-1 if gs else 0
    def draw(gs,x,y,color):
        for g in gs:
            for iy,row in enumerate(g):
                for ix,bit in enumerate(row):
                    if bit=="1":
                        pixel(x+ix,y+iy,color)
            x+=len(g[0])+1
    def lane(text,y,color):
        gs=glyphs(text)
        span=width(gs)
        if span<=W:
            draw(gs,(W-span)//2,y,color)
        else:
            offset=int(max(0,now_mono-track["scroll_start"]-1)*7)%(span+12)
            draw(gs,-offset,y,color)
            draw(gs,span+12-offset,y,color)
    lane(track["artist"],1,(102,211,255))
    lane(track["title"],9,(255,255,224))
    lane(track["album"],17,(208,160,255))
    elapsed=music_elapsed(track,now_mono)
    duration=track.get("duration")
    timer=glyphs(music_clock(elapsed)+"/"+music_clock(duration))
    if width(timer)>W:
        timer=glyphs(music_clock(elapsed))
    draw(timer,max(0,(W-width(timer))//2),25,(255,204,112))
    if elapsed is not None and duration is not None and duration>0:
        lit=round(W*min(1,elapsed/duration))
        for x in range(W):
            pixel(x,31,(255,204,112) if x<lit else (35,38,48))
    return bytes(out)


def validate(cfg, allow_missing_mode=False):
    if not isinstance(cfg,dict): raise ValueError("configuration must be an object")
    for name in ("state_entity","deadline_entity","power_entity"):
        value=cfg.get(name)
        if name=="power_entity" and value is None: continue
        if not isinstance(value,str) or len(value)>120 or not value.replace("_","").replace(".","").isalnum() or "." not in value:
            raise ValueError("invalid "+name)
    states=cfg.get("active_states",["active"])
    if not isinstance(states,list) or not 1<=len(states)<=5 or not all(isinstance(x,str) and 0<len(x)<30 for x in states):
        raise ValueError("invalid active_states")
    title=cfg.get("title_lines",["GRAND","THEFT","AUTO"])
    if not isinstance(title,list) or not 1<=len(title)<=3 or not all(isinstance(x,str) and 1<=len(x)<=12 and all(k.upper() in FONT for k in x) for x in title):
        raise ValueError("invalid title lines")
    marker=cfg.get("mark","VI")
    if not isinstance(marker,str) or len(marker)>3 or any(k.upper() not in FONT for k in marker):
        raise ValueError("invalid mark")
    mode=cfg.get("artwork_mode")
    if mode is None:
        # Migrate existing GTA countdown bindings to automatic game selection.
        mode="auto" if marker.upper()=="VI" else "classic"
    if mode not in ("auto", "classic") and not (allow_missing_mode or is_artwork_mode(mode)):
        raise ValueError("unknown artwork_mode")
    game_entity=cfg.get("game_entity", "sensor.justcop_now_playing")
    activity_entity=cfg.get("activity_entity", "sensor.ps5_044_activity")
    for name,value in (("game_entity",game_entity),("activity_entity",activity_entity)):
        if not isinstance(value,str) or len(value)>120 or not value.replace("_","").replace(".","").isalnum() or "." not in value:
            raise ValueError("invalid "+name)
    binding={"state_entity":cfg["state_entity"],"deadline_entity":cfg["deadline_entity"],
             "active_states":states,"title_lines":[x.upper() for x in title],
             "mark":marker.upper(),"artwork_mode":mode,
             "game_entity":game_entity,"activity_entity":activity_entity}
    if cfg.get("power_entity"):
        binding["power_entity"]=cfg["power_entity"]
    return binding

def countdown_label(remaining):
    """Use minutes alone below one hour, retaining rounded-up whole minutes.

    59:59 deliberately displays 60M rather than 1H 00M; hours only appear
    once at least a full hour actually remains.
    """
    remaining=max(0,int(remaining))
    total_minutes=(remaining+59)//60
    if remaining < 3600:
        return f"{total_minutes}M"
    hours,minutes=divmod(total_minutes,60)
    return f"{hours}H {minutes:02d}M"

def selected_artwork_mode(cfg,game_title=None,activity="none"):
    """Resolve a fixed or game-specific display mode from one saved binding."""
    mode=cfg.get("artwork_mode", "auto" if cfg.get("mark")=="VI" else "classic")
    if mode=="auto":
        return resolve_game_artwork(game_title,activity)
    if mode!="classic" and not is_artwork_mode(mode):
        # A missing external drive must never disable an authorised timer.
        return "ps5_default"
    return mode


def render(cfg,remaining,game_title=None,activity="none", *, background=None, resolved_mode=None):
    out=bytearray(W*H*3)
    def put(x,y,c):
        if 0<=x<W and 0<=y<H:
            k=(y*W+x)*3
            out[k:k+3]=bytes(c)
    def text(s,x,y,color,scale=1):
        for ch in s:
            rows=FONT.get(ch,FONT[" "])
            width=len(rows[0])
            for iy,row in enumerate(rows):
                for ix,cell in enumerate(row):
                    if cell=="1":
                        for dx in range(scale):
                            for dy in range(scale):
                                put(x+ix*scale+dx,y+iy*scale+dy,color)
            x+=(width+1)*scale
    mark=cfg["mark"]
    artwork_mode=resolved_mode if resolved_mode is not None else selected_artwork_mode(cfg,game_title,activity)
    if artwork_mode!="classic":
        # A corrupt/unmounted user image cannot stop the gaming countdown.
        try:
            out[:] = background if background is not None else get_artwork_rgb(artwork_mode)
        except (OSError, ValueError):
            out[:] = get_artwork_rgb("ps5_default")
    else:
        # Legacy generic title/mark layout, preserved for other bindings.
        for y in range(H):
            for x in range(W):
                put(x,y,(max(0,10+y//5),4,22+y//3))
        for y in range(2,22):
            for x in range(28,51):
                if (x-39)**2/135+(y-11)**2/75<=1:
                    put(x,y,(129+min(120,y*5),40+y*4,112+max(0,13-y)*4))
        if mark:
            text(mark,32,5,(25,3,40),3)
            text(mark,31,4,(250,129,122),3)
        for idx,line in enumerate(cfg["title_lines"]):
            text(line,3,2+idx*7,(17,5,36),2 if len(line)<=3 else 1)
            text(line,2,1+idx*7,(255,250,237),2 if len(line)<=3 else 1)
        for x in range(2,W-2):
            put(x,20,(224,51,151) if x%3 else (255,147,109))
    remaining=max(0,int(remaining))
    # Display whole hours and minutes only. Round up so a partial minute
    # is never shown as zero while the session is still running.
    label=countdown_label(remaining)
    # Keep long custom sessions within the 52-pixel display as well.
    double_width=sum((len(FONT[c][0])+1)*2 for c in label)-2
    scale=2 if double_width<=W-2 else 1
    total=sum((len(FONT[c][0])+1)*scale for c in label)-scale
    start=(W-total)//2
    if artwork_mode!="classic":
        # Overprint a high-contrast timer on the logo; only digit outlines
        # go dark, rather than obscuring the colours with a black footer bar.
        y0=20 if scale==2 else 23
        lit=set()
        xpos=start
        for ch in label:
            for gy,row in enumerate(FONT[ch]):
                for gx,cell in enumerate(row):
                    if cell=="1":
                        for dy in range(scale):
                            for dx in range(scale):
                                lit.add((xpos+gx*scale+dx,y0+gy*scale+dy))
            xpos+=(len(FONT[ch][0])+1)*scale
        outline=set()
        for x,y in lit:
            for dy in (-1,0,1):
                for dx in (-1,0,1):
                    if 0<=x+dx<W and 0<=y+dy<H:
                        outline.add((x+dx,y+dy))
        for x,y in outline:
            put(x,y,(18,2,39))
        for x,y in lit:
            put(x,y,(255,249,228))
    else:
        text(label,start,22,(255,231,241),scale)
    return bytes(out)

def render_frames(cfg,remaining,game_title=None,activity="none", *, mode=None):
    """Compose the same outlined timer over every native-resolution background frame."""
    mode=mode if mode is not None else selected_artwork_mode(cfg,game_title,activity)
    if mode=="classic":
        return (render(cfg,remaining,resolved_mode=mode),)
    try:
        backgrounds=get_frames(mode)
    except (OSError,ValueError):
        backgrounds=(get_artwork_rgb("ps5_default"),)
    cache={}
    result=[]
    for frame in backgrounds:
        if frame not in cache:
            cache[frame]=render(cfg,remaining,background=frame,resolved_mode=mode)
        result.append(cache[frame])
    return tuple(result)


def read_entity(entity):
    token=os.environ.get("SUPERVISOR_TOKEN","")
    if not token:raise RuntimeError("SUPERVISOR_TOKEN unavailable: enable homeassistant_api")
    url="http://supervisor/core/api/states/"+urllib.parse.quote(entity,safe="._")
    req=urllib.request.Request(url,headers={"Authorization":"Bearer "+token,"Content-Type":"application/json"})
    with urllib.request.urlopen(req,timeout=4) as response:
        return json.load(response)

class CountdownBinding:
    def __init__(self,lock,state):
        self.lock,self.state=lock,state
        self.config=None
        self.status={"configured":False,"active":False,"error":None,"seconds_remaining":0}
        if FILE.is_file():
            try:self.config=validate(json.loads(FILE.read_text()),allow_missing_mode=True)
            except (OSError,ValueError):pass
        self.status["configured"]=self.config is not None
        self.status["binding"]=self.config
        threading.Thread(target=self.worker,daemon=True,name="ha-countdown-watcher").start()

    def configure(self,cfg):
        new=validate(cfg)
        # Atomic replacement to avoid corrupting persistent settings.
        temp=FILE.with_suffix(".tmp")
        temp.write_text(json.dumps(new))
        temp.replace(FILE)
        with self.lock:
            self.config=new
            self.status["configured"]=True
            self.status["error"]=None
            self.status["binding"]=new
        return new

    def worker(self):
        rotation=game_library.Rotation()
        last_check=0
        end_time=0
        visible=False
        last_label=None
        last_mode=None
        last_config=None
        game_title="unknown"
        activity="none"
        resolved_mode=selected_artwork_mode(self.config) if self.config else "ps5_default"
        while True:
            now=time.monotonic()
            with self.lock:cfg=self.config
            if not cfg:
                time.sleep(.5);continue
            if now-last_check>2:
                last_check=now
                try:
                    st=read_entity(cfg["state_entity"])
                    dt=read_entity(cfg["deadline_entity"])
                    # HA input_datetime's timestamp is Unix time (handles UK BST correctly).
                    end_time=float(dt["attributes"]["timestamp"])
                    # The overlay is visible only while the bound device is actually on.
                    # Unknown/unavailable/off all hide it (fail closed).
                    power_on=True
                    if cfg.get("power_entity"):
                        power_on=(read_entity(cfg["power_entity"])["state"]=="on")
                    visible=(st["state"] in cfg["active_states"] and end_time>time.time() and power_on)
                    with self.lock:self.status["error"]=None
                except Exception as exc:
                    visible=False
                    with self.lock:self.status["error"]=str(exc)[:250]
                # Game selection never alters the gaming limits or the
                # countdown's visibility. An unavailable sensor means fallback.
                game_title="unknown"
                activity="none"
                game_error=None
                try:
                    activity=read_entity(cfg["activity_entity"]).get("state","none")
                    game_title=read_entity(cfg["game_entity"]).get("state","unknown")
                except Exception as exc:
                    game_error=str(exc)[:250]
                library_error=None
                resolved_mode=selected_artwork_mode(cfg,game_title,activity)
                try:
                    game_library.observe(game_title,activity)
                    rotating=rotation.select(game_title,activity,visible and cfg["artwork_mode"]=="auto",now)
                    if rotating is not None:
                        resolved_mode=rotating
                except (OSError,ValueError,TypeError,KeyError) as exc:
                    library_error=str(exc)[:250]
                with self.lock:
                    self.status.update(game_entity=cfg["game_entity"],
                                       activity_entity=cfg["activity_entity"],
                                       game_title=game_title,ps5_activity=activity,
                                       selected_artwork_mode=resolved_mode,
                                       game_detection_error=game_error,game_library_error=library_error)
            remaining=max(0,int(end_time-time.time()+.999))
            if not remaining:visible=False
            # Keep the previous frame stream alive while preparing a replacement.
            # The lease tolerates sequential HA request timeouts but never
            # extends past the actual session deadline.
            def lease():
                return time.monotonic()+max(0,min(25,end_time-time.time()))
            with self.lock:
                self.status.update(active=visible,seconds_remaining=remaining if visible else 0)
                owner=self.state.get("owner","idle")
                if visible and owner in ("idle","countdown","ha_music","kef_auto"):
                    display_label=countdown_label(remaining)
                    needs_render=(display_label!=last_label or resolved_mode!=last_mode
                                  or owner!="countdown" or cfg is not last_config)
                    if owner=="countdown":
                        self.state["expires"]=lease()
                else:
                    needs_render=False
                    if not visible and owner=="countdown":
                        self.state.update(frames=(),expires=0.,owner="idle")
                        last_label=None
                        last_mode=None
                        last_config=None
            if needs_render:
                # Decode and composite GIFs outside the transport lock so the
                # sender can maintain its heartbeat throughout artwork changes.
                frames=render_frames(cfg,remaining,game_title,activity,mode=resolved_mode)
                with self.lock:
                    owner=self.state.get("owner","idle")
                    if (owner in ("idle","countdown","ha_music","kef_auto") and self.config is cfg
                            and time.time()<end_time):
                        phase=self.state["start"] if owner=="countdown" and resolved_mode==last_mode and cfg is last_config else time.monotonic()
                        self.state.update(frames=frames,fps=12.,loop=True,
                                          start=phase,expires=lease(),owner="countdown")
                        last_label=display_label
                        last_mode=resolved_mode
                        last_config=cfg
            time.sleep(.15)
