"""Observational trends only. No detector feedback or automatic gain changes."""
import json
import math
import os
from collections import deque
from pathlib import Path
from statistics import median, pstdev


def db(value):
    return round(20 * math.log10(max(1e-8, value)), 1)


def trends(rows, source):
    rows = [r for r in rows if r.get("input") == source and r.get("music", 0) >= 60]
    if not rows:
        return {"sides": 0, "status": "Learning baseline"}
    last = rows[-1]
    relevant = [r for r in rows if r.get("speed") == last.get("speed") and r.get("rpm")]
    noise = [r["idle_db"] for r in rows if r.get("idle_db") is not None]
    result = dict(sides=len(rows), last_side=last.get("record"), last_end=last.get("end"),
                  clicks_min=last["clicks_min"], last_runout_s=last["runout"],
                  runout_s=sum(r["runout"] for r in rows), rpm=last.get("rpm"),
                  speed=last.get("speed"), jitter_ms=last.get("jitter_ms"),
                  rpm_spread=last.get("rpm_spread"), idle_db=last.get("idle_db"),
                  status="Collecting history" if len(rows) < 5 else "Monitoring")
    notes = []
    if len(relevant) >= 3:
        rpm = median(r["rpm"] for r in relevant[-3:])
        result["recent_rpm"] = rpm
        target = 45 if last["speed"] == "45" else 100 / 3
        if abs(rpm / target - 1) > .02:
            notes.append("Check speed with a strobe")
    if len(noise) >= 6:
        result["noise_change_db"] = round(median(noise[-3:]) - median(noise[:-3][-10:]), 1)
        if result["noise_change_db"] >= 6:
            notes.append("Check input noise and connections")
    # Compare each record with its own earlier plays, controlling for pressing and side.
    known = [r for r in rows if r.get("record")]
    by_record = {}
    for row in known:
        by_record.setdefault(row["record"], []).append(row["clicks_min"])
    raised = []
    for name, values in by_record.items():
        if len(values) < 3:
            continue
        base = median(values[:-1][-5:])
        if name == last.get("record"):
            result["previous_clicks_min"] = base
        if values[-1] >= max(base * 2, base + 3):
            raised.append(name)
    recent = {r["record"] for r in known[-6:]}
    if len(recent.intersection(raised)) >= 3:
        notes.append("More clicks on several records · inspect stylus and input")
    elif last.get("record") in raised:
        notes.append("More clicks on this side · check for dust")
    if notes:
        result["status"] = " · ".join(notes)[:240]
    return result


class TurntableHealth:
    def __init__(self, path="/data/turntable_health.json", log=print):
        self.path = Path(path)
        self.log, self.rows, self.problem = log, [], None
        self.read_only = False
        if self.path.exists():
            try:
                rows = json.loads(self.path.read_text())
                if not isinstance(rows, list) or any(not isinstance(r, dict) for r in rows):
                    raise ValueError
                for source in {r["input"] for r in rows}:
                    trends(rows, source)
                self.rows = rows[-180:]
            except (OSError, KeyError, ValueError, TypeError, ArithmeticError):
                self.read_only = True
                self.problem = "Check health history file · logging paused"
                log(self.problem)
        self.source = None
        self.idle = deque(maxlen=200)
        self.clear()
        self.summary = {}

    def clear(self):
        self.music = self.runout = self.quiet = self.clicks = 0
        self.last_click = -1
        self.record = self.speed = None
        self.rpms = deque(maxlen=100)
        self.jitters = deque(maxlen=100)
        self.idle_db = None

    def observe(self, f, now, seconds, source, track):
        if self.source != source:
            self.source = source
            self.clear()
            self.idle.clear()
            self.summary = trends(self.rows, source)
        if f["runout_locked"]:
            if self.music:
                self.runout += seconds
                if f.get("runout_candidate_accepted") and f.get("runout_estimated_rpm") and f.get("runout_support", 0) >= 6:
                    self.speed = f["runout_rpm"]
                    self.rpms.append(f["runout_estimated_rpm"])
                    if f.get("runout_phase_jitter_ms") is not None:
                        self.jitters.append(f["runout_phase_jitter_ms"])
            return
        if self.music and (self.runout or not f["turntable_on"] or self.quiet >= 30):
            self.finish(now)
        if f["music_active"] and f["turntable_on"]:
            if not self.music and len(self.idle) >= 20:
                self.idle_db = db(median(self.idle))
            self.idle.clear()
            self.music += seconds
            self.quiet = 0
            if track and track.get("side") and not track.get("identity_context_conflict"):
                self.record = f'{track["album"]} · {track["disc"]}{track["side"]} · {track.get("side_key", "")}'[:180]
            isolated = f.get("is_pop_candidate") or (f["crest"] >= 8 and
                       f.get("music_rms", 0) > 2 * f.get("sustained_music_rms", 0))
            if isolated and now - self.last_click >= .18:
                self.clicks += 1
                self.last_click = now
        else:
            self.quiet += seconds
            if f["status"] == "Motor Idle" and f["rms"] > 0:
                self.idle.append(f["rms"])
            if not f["turntable_on"]:
                self.idle.clear()

    def finish(self, now):
        if self.music >= 60:
            self.rows.append(dict(input=self.source, end=int(now), record=self.record,
                                  music=round(self.music), runout=round(self.runout, 1),
                                  clicks_min=round(self.clicks * 60 / self.music, 2),
                                  speed=self.speed, idle_db=self.idle_db,
                                  rpm=round(median(self.rpms), 2) if self.rpms else None,
                                  rpm_spread=round(pstdev(self.rpms), 3) if len(self.rpms) >= 3 else None,
                                  jitter_ms=round(median(self.jitters), 1) if self.jitters else None))
            self.rows = self.rows[-180:]
            self.summary = trends(self.rows, self.source)
            if not self.read_only:
                try:
                    temp = self.path.with_suffix(".tmp")
                    temp.write_text(json.dumps(self.rows, allow_nan=False))
                    os.replace(temp, self.path)
                    self.problem = None
                except (OSError, ValueError):
                    self.problem = "Health history not saved · check add-on storage"
                    self.log(self.problem)
        self.clear()

    def snapshot(self):
        result = dict(self.summary)
        if self.runout:
            result["current_runout_s"] = int(self.runout)
        if self.problem:
            result["status"] = self.problem
        return result
