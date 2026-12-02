"use strict";
const $ = (s) => document.querySelector(s);
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const number = (n) => new Intl.NumberFormat("en-GB").format(n ?? 0);
const initial = new URLSearchParams(location.search);
const initialDetail = ["artist","album","song"].includes(initial.get("detail_kind")) && initial.get("detail_id") ? {kind:initial.get("detail_kind"),id:initial.get("detail_id"),groupMode:initial.get("detail_group")==="1"} : null;
let initiallyRestoredDetail = false;
let savedMode = "merged";
try { savedMode = localStorage.getItem("listening-version-mode") || "merged"; } catch (_) {}
const views = [
  "overview",
  "trends",
  "release-years",
  "artists",
  "albums",
  "songs",
  "history",
  "gigs",
  "settings",
];
const state = {
  view: views.includes(initial.get("view")) ? initial.get("view") : "overview",
  period: initial.get("period") || "all",
  source: ["vinyl", "spotify", "unknown"].includes(initial.get("source")) ? initial.get("source") : "all",
  mode: (initial.get("mode") || savedMode) === "raw" ? "raw" : "merged",
  start: initial.get("start") || "",
  end: initial.get("end") || "",
  demo: initial.get("demo") === "1",
  q: initial.get("q") || "",
  offset: Math.max(0, Number(initial.get("offset")) || 0),
  filter: initial.get("entity") && initial.get("id") ? {kind:initial.get("entity"),id:initial.get("id"),name:initial.get("name") || initial.get("entity")} : null,
  albumSort: initial.get("album_sort") === "estimated" ? "estimated" : "scrobbles",
  releaseYear: /^\d{4}$/.test(initial.get("release_year") || "") ? Number(initial.get("release_year")) : null,
  groupKind: "song",
  groupTab: "suggested",
  eraAsOf: initial.get("as_of") || "",
  eraSelected: [],
  selected: new Map(),
};
let statusData,
  requestController,
  loadSerial = 0,
  detailSerial = 0,
  toastTimer,
  searchTimer,
  detailController;
const titles = {
  overview: ["Overview", "Understand the patterns behind your plays."],
  trends: ["Listening trends", "See how your listening changes over time."],
  "release-years": ["Release years", "Which years of music do you return to most?"],
  artists: ["Artists", "The artists shaping your listening."],
  albums: ["Albums", "A clearer view across album editions."],
  songs: ["Songs", "Your real favourites, with versions brought together."],
  gigs: ["Live gigs", "Your concerts, festivals and the music you heard live."],
  history: [
    "Listening history",
    "Explore the individual plays behind the numbers.",
  ],
  settings: [
    "Settings & grouping",
    "Your connection, data quality and version decisions.",
  ],
};
let themeChoice = "auto";
try { themeChoice = localStorage.getItem("listening-theme") || "auto"; } catch (_) {}
if (!["auto","light","dark"].includes(themeChoice)) themeChoice="auto";
function applyThemeChoice() {
  document.documentElement.dataset.theme = themeChoice === "auto"
    ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    : themeChoice;
  document.querySelectorAll("[data-theme-choice]").forEach(b=>
    b.setAttribute("aria-pressed", String(b.dataset.themeChoice===themeChoice)));
  updateThemeColour();
}
applyThemeChoice();
function formatDate(
  ts,
  options = { day: "numeric", month: "short", year: "numeric" },
) {
  return ts
    ? new Intl.DateTimeFormat("en-GB", {
        ...options,
        timeZone: statusData?.timezone || "Europe/London",
      }).format(new Date(ts * 1000))
    : "—";
}
function ago(ts) {
  if (!ts) return "Not synced yet";
  const seconds = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  return seconds < 60
    ? "Synced just now"
    : seconds < 3600
      ? `Synced ${Math.floor(seconds / 60)}m ago`
      : `Synced ${Math.floor(seconds / 3600)}h ago`;
}
function query(extra = {}) {
  const p = {
    period: state.period,
    source: state.source,
    mode: state.mode,
    start: state.start,
    end: state.end,
    ...(state.filter ? { entity: state.filter.kind, id: state.filter.id } : {}),
    ...extra,
  };
  if (state.demo) p.demo = "1";
  for (const k of Object.keys(p))
    if (p[k] === null || p[k] === undefined || p[k] === "") delete p[k];
  return new URLSearchParams(p);
}
async function api(path, extra = {}, opts = {}) {
  // First-time analyses return 202 until their shared cache job is ready.
  // Poll without recursive promises; leave the current page/modal loading.
  const { onPending, ...fetchOptions } = opts;
  let malformedCount = 0;
  while (true) {
    if (opts.signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
    const response = await fetch(`api/${path}?${query(extra)}`, {
      ...fetchOptions,
      headers: {
        ...(opts.body ? {
          "Content-Type": "application/json",
          "X-CSRF-Token": $("meta[name=csrf-token]").content,
        } : {}),
        ...opts.headers,
      },
    });
    if (response.status === 401) {
      location.assign(new URL("login", document.baseURI));
      throw new Error("Sign in to continue.");
    }
    let data;
    try { data = await response.json(); }
    catch (_) { throw new Error(`The server returned ${response.status}. Please reload the page.`); }
    // Some ingress/proxy paths present a pending response as HTTP 200.
    // Never treat a pending or incomplete overview as real analytics data.
    const incompleteOverview = path === "overview" && response.ok &&
      (!data || typeof data.current?.plays !== "number" || !Array.isArray(data.timeline));
    if ((response.ok || response.status === 202) && (data?._pending || incompleteOverview)) {
      if (incompleteOverview && !data?._pending && ++malformedCount > 8)
        throw new Error("Listening statistics could not be prepared. Please reopen this album.");
      onPending?.(data);
      const delay = Math.max(1000, Math.min(10000, Number(data.retry_after || 2) * 1000));
      await new Promise((resolve, reject) => {
        if (opts.signal?.aborted) {
          reject(new DOMException("Request cancelled", "AbortError"));
          return;
        }
        const abort = () => {
          clearTimeout(timer);
          reject(new DOMException("Request cancelled", "AbortError"));
        };
        const timer = setTimeout(() => {
          opts.signal?.removeEventListener("abort", abort);
          resolve();
        }, delay);
        opts.signal?.addEventListener("abort", abort, {once:true});
      });
      continue;
    }
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
  }
}
function toast(text) {
  clearTimeout(toastTimer);
  $("#toast").textContent = text;
  $("#toast").hidden = false;
  toastTimer = setTimeout(() => ($("#toast").hidden = true), 5000);
}
function report(error) {
  if (error.name === "AbortError") return;
  $("#error").textContent = error.message;
  $("#error").hidden = false;
}
function navigationState() {
  const keys = ["view", "period", "source", "mode", "start", "end", "demo", "q", "offset", "filter", "albumSort", "releaseYear", "groupKind", "groupTab", "eraAsOf"];
  return Object.fromEntries(keys.map(key => [key, state[key]]));
}
function detailUrl(detail) {
  const url = new URL(location.href);
  for (const key of ["detail_kind","detail_id","detail_group"]) url.searchParams.delete(key);
  if (detail) {
    url.searchParams.set("detail_kind", detail.kind);
    url.searchParams.set("detail_id", detail.id);
    if (detail.groupMode) url.searchParams.set("detail_group", "1");
  }
  return url.pathname + url.search;
}
function urlState(historyMode = "push") {
  if (historyMode === "none") return;
  const nav = navigationState();
  const q = query({ view: state.view, q:state.q, offset:state.offset || null, album_sort:state.albumSort === "estimated" ? "estimated" : null, release_year:state.view === "release-years" ? state.releaseYear : null, as_of:state.view === "trends" ? state.eraAsOf : null, name:state.filter?.name });
  const url = `${location.pathname}?${q}`;
  const current = history.state;
  if (!current?.listening || historyMode === "replace") {
    history.replaceState({listening:true, nav, detail:null}, "", url);
  } else if (JSON.stringify(current.nav) !== JSON.stringify(nav)) {
    history.pushState({listening:true, nav, detail:null}, "", url);
  } else if (current.detail && !$("#detail-dialog").open) {
    history.replaceState({listening:true, nav, detail:null}, "", url);
  }
}
window.addEventListener("popstate", async event => {
  if (!event.state?.listening) return;
  clearTimeout(searchTimer);
  detailSerial++;
  detailController?.abort();
  $("#confirm-dialog").close();
  $("#detail-dialog").close();
  Object.assign(state, event.state.nav);
  state.selected.clear();
  const serial = loadSerial + 1;
  await load({historyMode:"none"});
  if (serial === loadSerial && event.state.detail) {
    const {kind,id,groupMode} = event.state.detail;
    showDetail(kind, id, groupMode, true);
  }
});
function changeView(view) {
  state.view = view;
  $("#more-nav").hidden = true;
  $("#nav-more").setAttribute("aria-expanded", "false");
  state.q = "";
  state.offset = 0;
  state.filter = null;
  state.selected.clear();
  load();
}
async function openArtistFromGig(name) {
  const artist = String(name || "").trim();
  if (!artist) return;
  try {
    const data = await api("rankings", { kind:"artist", q:artist, offset:0, period:"all", source:"all" });
    const match = (data.rows || []).find(row => row.name?.toLocaleLowerCase() === artist.toLocaleLowerCase());
    if (match) {
      await showDetail("artist", match.id);
      return;
    }
  } catch (error) { /* Artist list still provides a navigable fallback. */ }
  state.view = "artists";
  state.q = artist;
  state.offset = 0;
  state.filter = null;
  await load();
}

function difference(current, previous, compare = true) {
  if (!compare || previous === null || previous === undefined)
    return "";
  if (!previous)
    return `<span class="change">${current ? "New in period" : "No change"}</span>`;
  const pct = ((current - previous) / previous) * 100;
  return `<span class="change">${pct > 0 ? "+" : ""}${pct.toFixed(1)}%</span><span class="metric-foot">vs previous period</span>`;
}
function metrics(data, mode = state.mode, filter = state.filter, all = false) {
  return `<div class="metrics">${[
    ["plays", "Scrobbles", "trend", "history"],
    ["artists", "Artists", "artist", "artists"],
    ["albums", "Albums", "album", "albums"],
    ["songs", mode === "raw" ? "Song entries" : "Songs", "song", "songs"],
  ].map(([k, label, icon, view]) =>
    `<button type="button" class="metric metric-link" data-browse="${view}" data-mode="${mode}" data-all="${all}" ${filter ? `data-entity="${esc(filter.kind)}" data-id="${esc(filter.id)}" data-name="${esc(filter.name)}"` : ""} aria-label="View ${label.toLowerCase()}${filter ? ` for ${esc(filter.name)}` : ""}"><span class="metric-label">${label}<svg aria-hidden="true"><use href="#icon-${icon}"/></svg></span><span class="metric-value">${number(data.current[k])}</span><span class="metric-comparison">${difference(data.current[k], data.previous?.[k], data.period.compare)}</span></button>`
  ).join("")}</div>`;
}
function filterChip() {
  return state.filter ? `<div class="filter-chip">${esc(state.filter.name)}<button class="icon-button" id="clear-filter" aria-label="Clear item filter">×</button></div>` : "";
}
function panelHead(title, sub, action = "") {
  return `<div class="panel-head"><div><h2>${title}</h2>${sub ? `<p>${sub}</p>` : ""}</div>${action}</div>`;
}
function calendarHeatmap(data, filter = null, mode = state.mode) {
  const months = new Map();
  for (const b of data.timeline) {
    const key = b.label.slice(0, 7);
    const prior = months.get(key);
    if (prior) { prior.plays += b.plays; prior.end = b.end; }
    else months.set(key, { ...b, label: key });
  }
  const years = [...new Set([...months.keys()].map(k => k.slice(0, 4)))];
  const max = Math.max(1, ...[...months.values()].map(b => b.plays));
  const ds = filter ? ` data-entity="${esc(filter.kind)}" data-id="${esc(filter.id)}" data-name="${esc(filter.name)}" data-history-mode="${mode}"` : "";
  return `<section class="calendar-section"><h3>Listening by year and month</h3><small>Selected period. Darker cells mean more scrobbles. Tap a month to explore.</small><div class="calendar-scroll"><div class="calendar-heatmap"><span></span>${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"].map(m=>`<span class="calendar-month">${m}</span>`).join("")}${years.map(y=>`<span class="calendar-year">${y}</span>${Array.from({length:12},(_,i)=> {
    const b = months.get(`${y}-${String(i+1).padStart(2,"0")}`);
    return b ? `<button class="calendar-cell" data-chart-start="${b.start}" data-chart-end="${b.end}"${ds} style="--intensity:${b.plays ? .18 + .82 * b.plays / max : 0}" title="${b.label}: ${number(b.plays)} scrobbles" aria-label="${b.label}, ${number(b.plays)} scrobbles"></button>` : '<span class="calendar-cell unavailable" title="Outside selected period"></span>';
  }).join("")}`).join("")}</div></div></section>`;
}

function releaseYearsHTML(data) {
  const years = data.years || [];
  const counts = new Map(years.map(item => [item.year, item.plays]));
  const decades = [...new Set(years.map(item => Math.floor(item.year / 10) * 10))].sort((a,b) => b-a);
  const max = Math.max(1, ...years.map(item => item.plays));
  const pct = data.total ? Math.round(100 * data.identified / data.total) : 0;
  const lookup = data.lookup || {};
  const headings = Array.from({length:10}, (_,i) => '<span class="release-year-column">' + i + '</span>').join("");
  const cells = decades.map(decade => '<span class="release-year-decade">' + decade + 's</span>' +
    Array.from({length:10}, (_,i) => {
      const year = decade+i, plays = counts.get(year);
      if (!plays) return '<span class="release-year-gap" aria-hidden="true"></span>';
      const intensity = (0.15+0.85*Math.sqrt(plays/max)).toFixed(3);
      return '<button class="release-year-cell" type="button" data-release-year="' + year +
        '" aria-pressed="' + (data.selected_year === year) + '" title="' + year + ': ' +
        number(plays) + ' scrobbles" aria-label="' + year + ', ' + number(plays) +
        ' scrobbles" style="--intensity:' + intensity + '">' +
        '<span class="release-year-full">' + year + '</span>' +
        '<span class="release-year-short" aria-hidden="true">' + String(year % 100).padStart(2, '0') +
        '</span></button>';
    }).join("")).join("");
  const progressDetails = (group, label) => {
    if (!group || !group.total || group.checked / group.total >= 0.95) return '';
    const pct = Math.round(100 * group.checked / group.total);
    const description = !lookup.enabled ? 'Matching is paused.' :
      group.complete ? 'Lookup pass complete for the current library.' :
      group.processing || group.queued ? number(group.queued) + ' queued' +
      (group.processing ? ', one being checked.' : '.') :
      number(group.pending) + ' awaiting lookup or retry.';
    return '<div class="release-lookup-group"><div class="release-lookup-label"><strong>' +
      esc(label) + '</strong><span>' + number(group.checked) + ' / ' +
      number(group.total) + ' checked (' + pct + '%)</span></div>' +
      '<progress max="' + (group.total || 1) + '" value="' + group.checked +
      '" aria-label="' + esc(label) + ' matching progress"></progress>' +
      '<p class="method-note">' + number(group.matched) + ' dated, ' +
      number(group.unresolved) + ' checked with no usable year, ' +
      number(group.pending) + ' not yet checked. ' + esc(description) + '</p></div>';
  };
  // Metadata lookup can keep retrying the last difficult matches for a long time.
  // At 95% checked, retire the progress panel rather than showing 100% forever.
  const hasCatalogue = (lookup.songs?.total || lookup.albums?.total) > 0;
  const complete = lookup.songs?.complete && lookup.albums?.complete;
  const eta = lookup.eta_seconds == null ? '' :
    ' · Roughly ' + (lookup.eta_seconds < 3600
      ? Math.max(1, Math.ceil(lookup.eta_seconds / 60)) + ' min'
      : (lookup.eta_seconds / 3600).toFixed(1) + ' hours') + ' remaining at the recent lookup rate';
  const matchingProgress = [lookup.songs, lookup.albums].filter(group => group?.total > 0);
  const reachedThreshold = matchingProgress.length > 0 && matchingProgress.every(group => group.checked / group.total >= 0.95);
  const progress = hasCatalogue && !reachedThreshold
    ? '<section class="release-lookup-status" aria-label="Release-year matching status">' +
      '<h3>' + (complete ? 'Metadata matching complete' : 'Metadata matching in progress') + '</h3>' +
      progressDetails(lookup.songs, 'Songs') +
      progressDetails(lookup.albums, 'Albums') +
      '<p class="method-note">' + (complete
        ? 'All currently imported songs and albums have been checked.'
        : lookup.enabled ? 'Matching continues automatically in the background, even when this page is closed' + eta + '.'
          : 'Metadata lookups are paused.') +
      ' A completed pass does not guarantee every historical date is correct. Unmatched recordings may use provisional album dates.</p></section>' : '';
  const grid = years.length
    ? '<p class="method-note">Darker squares mean more scrobbles. Replaying the same song adds to its release year. Tap a year to see its most played songs.</p>' +
      '<div class="release-year-scroll" tabindex="0" aria-label="Release year heatmap, decades in rows">' +
      '<div class="release-year-grid"><span></span>' + headings + cells + '</div></div>'
    : '<p class="empty">No identified release years yet. This heatmap fills in as music metadata is found.</p>';
  const rankedRows = (rows, kind) => (rows || []).map((entry,i) =>
    '<button class="list-row" data-detail="' + kind + '" data-id="' + esc(entry.id) + '" data-group-detail="true">' +
    '<span class="rank">' + (i+1) + '</span><span class="list-name"><strong>' +
    esc(entry.name) + '</strong><small>' + esc(entry.artist) + '</small></span>' +
    '<span class="list-count">' + number(entry.plays) + '</span></button>').join("") ||
    '<p class="method-note">No identified ' + kind + ' releases for this year and listening filter yet.</p>';
  const detail = data.selected_year == null ? "" :
    '<div class="grid-two release-year-rankings">' +
    '<section class="panel release-year-details">' +
    panelHead('Top 20 songs from ' + data.selected_year, 'Songs attributed to this original release year.') +
    rankedRows(data.top_songs, 'song') + '</section>' +
    '<section class="panel release-year-details">' +
    panelHead('Top 20 albums from ' + data.selected_year, 'Albums originally released in this year, ranked by track scrobbles.') +
    rankedRows(data.top_albums, 'album') + '</section></div>';
  return '<section class="panel release-years-panel">' +
    panelHead('Music by year of release', 'Original release year, not the year you scrobbled it.') +
    '<div class="release-year-summary"><strong>' + number(data.identified) +
    '</strong> dated scrobbles <span>of ' + number(data.total) + ' (' + pct + '%)</span></div>' +
    '<p class="method-note">' + number(data.unidentified) +
    ' plays have no identified release year and are excluded rather than assigned an arbitrary year.</p>' +
    progress + grid + '<p class="method-note">The earliest known release year for a song is preferred across albums and reissues, using MusicBrainz recording dates and eligible album dates. Album dates are provisional until song matching finishes. The date and vinyl filters above apply to plays, not release years.</p>' +
    '</section>' + detail;
}

function prettyPeriod(label) {
  const value=String(label || "");
  if (/^\d{4}-\d{2}$/.test(value)) {
    const [year,month]=value.split("-").map(Number);
    return new Intl.DateTimeFormat("en-GB", {month:"short",year:"2-digit",timeZone:"UTC"}).format(new Date(Date.UTC(year,month-1,1)));
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Intl.DateTimeFormat("en-GB",{day:"numeric",month:"short",year:"2-digit",timeZone:"UTC"}).format(new Date(value+"T12:00:00Z"));
  }
  return value;
}
function chartGigMarkers(bins, gigs) {
  if (!Array.isArray(gigs) || !gigs.length || !bins.length) return "";
  const clusters=new Map();
  gigs.forEach(gig => {
    const date=String(gig.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const index=bins.findIndex(b=>date >= b.start && date <= b.end);
    if (index < 0) return;
    const row=clusters.get(index) || {date,count:0,festival:false,labels:[]};
    row.count++;
    row.festival ||= gig.show_type === "festival";
    row.labels.push(gig.festival || gig.venue || "Concert");
    clusters.set(index,row);
  });
  if (!clusters.size) return "";
  return '<div class="gig-marker-layer" aria-label="Gigs on this listening timeline">'+
    [...clusters].map(([index,gig])=>{
      const label=prettyPeriod(bins[index].label);
      const aria=gig.count+" live performance"+(gig.count===1?"":"s")+" in "+label+": "+gig.labels.join(", ");
      const horizontal=((index+.5)/bins.length*100).toFixed(4);
      return '<button type="button" class="gig-chart-marker" data-gig-marker="'+esc(gig.date)+'" data-gig-type="'+(gig.festival?'festival':'concert')+
        '" style="left:'+horizontal+'%" aria-label="'+esc(aria)+'" title="'+esc(aria)+'">'+(gig.count>1?gig.count:(gig.festival?'▲':'●'))+'</button>';
    }).join("")+'</div>';
}
function chart(data, filter = null, mode = state.mode, gigs = null, compact = false) {
  const bins = data.timeline || [], max = Math.max(4,...bins.map(b=>b.plays));
  const rounded = Math.ceil(max / 4) * 4;
  const best = bins.reduce((a,b)=>(b.plays>a.plays?b:a),{plays:0,label:""});
  const ds = filter
    ? ` data-entity="${esc(filter.kind)}" data-id="${esc(filter.id)}" data-name="${esc(filter.name)}" data-history-mode="${mode}"`
    : "";
  const labelEvery=Math.max(1,Math.ceil(bins.length/8));
  const markers=filter?.kind==="artist" ? chartGigMarkers(bins,gigs) : "";
  const bars=bins.map((b,i)=>
    `<button data-label="${i%labelEvery===0?esc(prettyPeriod(b.label)):""}"
      data-chart-start="${esc(b.start)}" data-chart-end="${esc(b.end)}" data-period-label="${esc(prettyPeriod(b.label))}"
      data-period-plays="${number(b.plays)}"${ds}
      style="height:${Math.max(.5,(b.plays/rounded)*100)}%"
      aria-label="${esc(prettyPeriod(b.label))}, ${number(b.plays)} scrobbles. Open listening history"></button>`).join("");
  return `<div class="chart-tools"><div class="chart-zoom-buttons" role="group" aria-label="Timeline zoom"><button class="button" data-chart-zoom="out" aria-label="Zoom out">−</button><button class="button" data-chart-zoom="reset" aria-label="Reset zoom">Reset</button><button class="button" data-chart-zoom="in" aria-label="Zoom in">+</button></div><small>Hover or tap a bar to see its count; select it to open the plays.</small></div>
    <div class="chart-layout"><div class="chart-axis"><span>${number(rounded)}</span><span>${number(rounded*.75)}</span><span>${number(rounded*.5)}</span><span>${number(rounded*.25)}</span><span>0</span></div>
    <div class="chart-scroll" tabindex="0" aria-label="Scrollable listening timeline">
      <div class="bar-chart" style="--bins:${bins.length}" role="group" aria-label="Scrobbles over time with gig markers">${bars}${markers}</div>
    </div></div>
    <div class="chart-tooltip" role="status" aria-live="polite">Select a bar for its date and count.${markers?' Concerts and festivals are marked on the same timeline.':''}</div>
    <div class="chart-foot"><span><strong>${number(data.current.plays)}</strong> scrobbles in this period</span><span>${best.plays?`Peak: <strong>${esc(prettyPeriod(best.label))}</strong>`:"No plays yet"}</span></div>
    ${compact?"":calendarHeatmap(data,filter,mode)}`;
}
function detailAttrs(kind, row) {
  return `data-detail="${kind}" data-id="${esc(row.id)}"`;
}
function rowArtwork(kind, row, mode = state.mode) {
  const name=String(row.artist || row.name || "");
  const initials=name.split(/\s+/).filter(Boolean).slice(0,2).map(part=>part[0]).join("").toUpperCase();
  return `<span class="art-tile" data-art-kind="${esc(kind)}" data-art-id="${esc(row.id)}" data-art-mode="${esc(mode)}" aria-hidden="true"><span class="artwork-fallback">${esc(initials)}</span></span>`;
}
const thumbnailCache=new Map();
const thumbnailQueue=[];
let thumbnailActive=0;
function loadArtworkQueue() {
  while (thumbnailActive<3 && thumbnailQueue.length) {
    const el=thumbnailQueue.shift();
    if (!el?.isConnected) continue;
    const key=[el.dataset.artKind,el.dataset.artId,el.dataset.artMode].join("|");
    const apply=image=>{
      if (!el.isConnected || !image) return;
      const url=String(image);
      if (!url.startsWith("https://")) return;
      const img=document.createElement("img");
      img.alt="";
      img.loading="lazy";
      img.referrerPolicy="no-referrer";
      img.decoding="async";
      img.onerror=()=>img.remove();
      img.src=url;
      el.replaceChildren(img);
    };
    if (thumbnailCache.has(key)) {apply(thumbnailCache.get(key));continue;}
    thumbnailActive++;
    const params={entity:el.dataset.artKind,id:el.dataset.artId,mode:el.dataset.artMode,source:"all",period:"all"};
    api("artwork",params).then(data=>{
      const image=el.dataset.artKind==="artist" ? (data.artist_photo || data.artwork?.url) : data.artwork?.url;
      if (image) {thumbnailCache.set(key,image);apply(image);}
    }).catch(()=>{}).finally(()=>{thumbnailActive--;loadArtworkQueue();});
  }
}
function activateRowArtwork(root=document) {
  const nodes=[...root.querySelectorAll("[data-art-kind][data-art-id]:not([data-art-queued])")];
  const observer=new IntersectionObserver(entries=>{
    entries.forEach(entry=>{
      if (!entry.isIntersecting) return;
      observer.unobserve(entry.target);
      thumbnailQueue.push(entry.target);
      loadArtworkQueue();
    });
  },{rootMargin:"120px"});
  nodes.forEach(node=>{
    node.dataset.artQueued="true";
    observer.observe(node);
  });
}
function topList(title, kind, rows, view, metric = "scrobbles", scope = null, totalPlays = null) {
  const list=(rows||[]).map((r,i)=>{
    const subtitle=kind==="artist"
      ? (totalPlays ? (100*r.plays/totalPlays).toFixed(1)+"% of plays" : "Artist")
      : (r.artist || (r.versions>1 ? number(r.versions)+" editions" : ""));
    const secondary=kind!=="artist" && r.versions>1 ? " · "+number(r.versions)+" versions" : "";
    return `<button class="list-row" ${detailAttrs(kind,r)}>
      <span class="rank">${i+1}</span>${rowArtwork(kind,r)}
      <span class="list-name"><strong>${esc(r.name)}</strong><small>${esc(subtitle)}${secondary}</small></span>
      <span class="list-count" title="${metric==="estimated"?"Estimated album listens":"Track scrobbles"}">${metric==="estimated"?(r.estimated_listens===null?"—":number(r.estimated_listens)):number(r.plays)}</span>
    </button>`;
  }).join("");
  return `<section class="panel">${panelHead(title,"",`<button class="button quiet" data-view="${view}" ${scope?`data-scope-kind="${esc(scope.kind)}" data-scope-id="${esc(scope.id)}" data-scope-name="${esc(scope.name)}"`:""}>View all ↗</button>`)}
    <div>${list || '<div class="empty">No listening in this period.</div>'}</div></section>`;
}
function discovery(data) {
  const d = data.discovery;
  const pct =
    data.current.plays && d.complete
      ? Math.round((d.plays / data.current.plays) * 100)
      : 0;
  return `<section class="panel">${panelHead("Discovery & familiarity", "Artists first heard in your imported history")}<div class="insight-number">${d.complete ? `${pct}<span class="discovery-percentage">%</span>` : "—"}</div><p class="discovery-description">${d.complete ? "of plays were artists new to this period" : "Waiting for your complete history"}</p><div class="split-bar" role="img" aria-label="${pct}% new artist plays"><span class="panel-split-progress" style="--ratio:${pct}%"></span></div><div class="legend"><span>New ${d.complete ? number(d.plays) : "—"}</span><span>Familiar ${d.complete ? number(data.current.plays - d.plays) : "—"}</span></div><div class="insight-note">${d.complete ? `<strong>${number(d.artists)} artists</strong> first appear in this period. “New” refers to your available listening history, not necessarily the first time you ever heard them.` : "This measure needs the full import so older favourites are not mistaken for discoveries."}</div></section>`;
}
function insightsStrip(data) {
  const g=data.grouping || {}, saved=(g.raw_songs||0)-(g.songs||0);
  const r=data.returning?.[0];
  if (!saved && !r) return "";
  return `<div class="insight-strip">${saved ? `<article class="insight-card">
    <svg class="insight-svg" aria-hidden="true"><use href="#icon-song"/></svg><div><h3>One song, a clearer total</h3>
    <p>${number(saved)} duplicate song entries are grouped together. <button class="text-button" data-view="settings">Review grouping →</button></p></div></article>` : ""}
    ${r ? `<article class="insight-card"><svg class="insight-svg" aria-hidden="true"><use href="#icon-history"/></svg>
    <div><h3>Back in rotation</h3><p><button class="text-button" ${detailAttrs("artist",r)}>${esc(r.name)}</button>
    returned after ${number(Math.floor(r.gap_days))} days without a recorded play, with ${number(r.plays)} plays this period.</p></div></article>` : ""}</div>`;
}
function heatmap(data) {
  const max = Math.max(1, ...data.hours.flat());
  return `<section class="panel">${panelHead("When you listen", `Scrobbles by local weekday and hour · ${esc(data.period.timezone)}`)}<div class="heatmap-scroller" tabindex="0" role="region" aria-label="Hours of listening by weekday, horizontally scrollable"><div class="heatmap"><span></span>${Array.from({ length: 24 }, (_, i) => `<span class="hour">${i % 3 === 0 ? String(i).padStart(2, "0") : ""}</span>`).join("")}${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day, d) => `<span class="day">${day}</span>${data.hours[d].map((count, h) => `<span class="cell" role="img" style="opacity:${0.07 + (0.93 * count) / max}" title="${day} ${String(h).padStart(2, "0")}:00: ${number(count)} scrobbles" aria-label="${day} ${h}:00, ${number(count)} scrobbles"></span>`).join("")}`).join("")}</div></div><p class="method-note">Repeated daylight-saving hours share a cell. These are scrobble timestamps, not measured listening duration.</p></section>`;
}
function overviewHTML(data) {
  const estimated=(data.top_albums_estimated || []).filter(a=>a.estimated_listens!==null && a.estimated_listens!==undefined);
  return `${metrics(data)}
    <section class="panel overview-chart-panel">${panelHead("Listening activity","A snapshot of plays in the selected period",'<button class="button quiet" data-view="trends">Explore trends →</button>')}${chart(data,null,state.mode,null,true)}</section>
    ${insightsStrip(data)}
    ${state.period!=="all" && data.discovery?.complete ? `<div class="compact-insight">${discovery(data)}</div>` : ""}
    <div class="grid-equal">${topList("Top artists","artist",data.top_artists || [],"artists","scrobbles",null,data.current.plays)}
      ${topList("Top albums","album",data.top_albums || [],"albums")}
      ${topList("Top songs","song",data.top_songs || [],"songs")}</div>
    ${estimated.length ? `<section class="panel estimated-overview">${panelHead("Most played albums (estimated)", "A different measure of listening through an album")}
      ${topList("Estimated album listens","album",estimated.slice(0,8),"albums","estimated")}
      <details class="method-note"><summary>How are album listens estimated?</summary>
      <p>The estimate uses the third least played track from a complete tracklist of six or more songs, including tracks never scrobbled. This avoids favouring longer albums.</p></details></section>` : ""}`;
}

/* Rolling-year views are loaded independently of the main overview cache. */
let eraData = null;
let eraController = null;

function eraChart(data, selected) {
  const artists = data.artists.filter(a => selected.includes(a.id));
  const points = data.points;
  if (!artists.length || points.length < 2)
    return '<p class="method-note">Not enough complete listening history for a comparison yet.</p>';
  const width = 660, height = 240, left = 43, right = 16, top = 12, bottom = 37;
  const maxShare = Math.max(1, ...points.flatMap(p => artists.map(a => p.shares[a.id] || 0)));
  const maximum = Math.ceil(maxShare / 5) * 5;
  const x = index => left + index * (width - left - right) / Math.max(1, points.length - 1);
  const y = share => top + (1 - share / maximum) * (height - top - bottom);
  const colours = ['var(--era-1)','var(--era-2)','var(--era-3)','var(--era-4)','var(--era-5)'];
  const grid = [0, .5, 1].map(f =>
    '<line x1="' + left + '" x2="' + (width-right) + '" y1="' + y(maximum*f) + '" y2="' +
    y(maximum*f) + '" stroke="currentColor" opacity=".15"/><text x="' + (left-7) +
    '" y="' + (y(maximum*f)+4) + '" text-anchor="end" fill="currentColor" font-size="11">' +
    (maximum*f).toFixed(f===0?0:1) + '%</text>').join('');
  const labels = points.map((p,index) => ({p,index})).filter((v,i,all) =>
    i === 0 || i === all.length-1 || (v.p.date.slice(5,7) === '12' && Number(v.p.date.slice(0,4))%2 === 0))
    .map(({p,index}) => '<text x="' + x(index) + '" y="' + (height-8) +
      '" text-anchor="middle" fill="currentColor" font-size="11">' + esc(p.date.slice(0,4)) + '</text>').join('');
  const lines = artists.map((a,index) => {
    const colour = colours[index%colours.length];
    const paths = [];
    let part = [];
    for (let j=0;j<points.length;j++) {
      const share = points[j].shares[a.id];
      if (share == null) {
        if (part.length) paths.push(part.join(' '));
        part = [];
      } else {
        part.push(x(j).toFixed(1) + ',' + y(share).toFixed(1));
      }
    }
    if (part.length) paths.push(part.join(' '));
    return paths.map(path => '<polyline points="' + path + '" fill="none" stroke="' + colour +
      '" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>').join('');
  }).join('');
  const legend = artists.map((a,index) => '<span><i class="era-colour-' + (index%5) +
    '"></i>' + esc(a.name) + ' · ' + a.current_share + '% at selected date</span>').join('');
  return '<div class="era-chart-scroll"><svg viewBox="0 0 ' + width + ' ' + height +
    '" role="img" aria-label="365-day rolling artist listening share chart for ' +
    esc(artists.map(a=>a.name).join(', ')) + '">' + grid + lines + labels +
    '</svg></div><div class="era-legend">' + legend + '</div>';
}
function renderMusicalEras(data) {
  const slot = $('#musical-eras');
  if (!slot) return;
  const options = data.artists.slice(0, 20);
  const eligible = new Set(options.map(a=>a.id));
  state.eraSelected = state.eraSelected.filter(id=>eligible.has(id));
  if (!state.eraSelected.length)
    state.eraSelected = (data.suggested || []).filter(id=>eligible.has(id)).slice(0,3);
  const note = !data.complete_history
    ? 'History import is still running; these comparisons may change.'
    : !data.sufficient
      ? 'Fewer than 300 plays in the selected 365-day window; rankings are withheld to avoid misleading shares.'
      : 'Each point is the preceding 365 local calendar days. Monthly points are drawn here; peak shares are calculated from every day.';
  const buttons = options.map(a=>'<button type="button" class="era-choice" data-era-toggle="' +
    esc(a.id) + '" aria-pressed="' + state.eraSelected.includes(a.id) + '">' +
    esc(a.name) + '</button>').join('');
  const neglected = data.neglected.length
    ? data.neglected.map(a=>'<div class="era-neglected-row"><button type="button" class="era-artist-link" data-detail="artist" data-id="' +
        esc(a.id) + '">' + esc(a.name) + '</button><span>' + a.favourite_years +
        ' historical top-20 years · ' + a.baseline_share + '% then → ' + a.current_share +
        '% now · last played ' + esc(a.last_played) + '</span></div>').join('')
    : '<p class="method-note">No sustained former favourites currently meet the neglect criteria.</p>';
  const timeline = data.points.length > 1
    ? '<div class="era-choices" role="group" aria-label="Compare up to five artists">' +
       buttons + '</div>' + eraChart(data, state.eraSelected)
    : '<p class="method-note">A full year of listening history is required before this chart can start.</p>';
  const dateControl = '<label class="era-date-label">As at <input id="era-date" type="date" value="' +
    esc(data.as_of) + '" min="' + esc(data.first_complete || data.as_of) + '"></label>';
  slot.innerHTML = '<div id="era-cache-status" hidden></div><section class="panel era-panel">' +
    '<div class="panel-head"><div><h2>Musical eras</h2><p>How have your favourites changed?</p></div>' +
    dateControl + '</div><p class="method-note">' + esc(note) + '</p>' + timeline +
    '</section><section class="panel era-panel"><h2>Neglected favourites</h2>' +
    '<p class="method-note">Once among your top 20 in two full years, now below 25% of their historical share and unplayed for at least 60 days. Minimum 120 historical plays.</p>' +
    (data.complete_history && data.sufficient ? neglected :
      '<p class="method-note">This ranking needs a completed history import and at least 300 plays in the selected year.</p>') +
    '</section>';
}
function artistEraHTML(data) {
  const artist = data && data.artists && data.artists[0];
  if (!artist || !data.points.length)
    return '<section class="panel"><h2>Musical eras</h2><p class="method-note">A complete 365-day period is needed for a rolling timeline.</p></section>';
  return '<section class="panel era-panel"><h2>Musical eras</h2>' +
    '<p class="method-note">Rolling share of your listening, with monthly points and daily peak detection.</p>' +
    '<div class="era-stats"><span><strong>' + artist.peak_share + '%</strong><small>Peak' +
    (artist.peak_date ? ' · ' + esc(artist.peak_date) : '') + '</small></span>' +
    '<span><strong>' + artist.current_share + '%</strong><small>Past 365 days · ' +
    number(artist.current_plays) + ' plays</small></span></div>' +
    eraChart(data,[artist.id]) + '</section>';
}
async function loadMusicalEras(serial) {
  if (serial !== loadSerial || state.view !== 'trends') return;
  const extra = {as_of:state.eraAsOf || null};
  eraController?.abort();
  eraController = new AbortController();
  const signal = eraController.signal;
  const slot = $('#musical-eras');
  if (slot) slot.innerHTML = '<section class="panel"><h2>Musical eras</h2><p class="method-note">Calculating rolling 365-day listening shares…</p></section>';
  try {
    const data = await api('musical-eras',extra,{signal});
    if (signal.aborted || serial !== loadSerial || state.view !== 'trends' || state.eraAsOf !== (extra.as_of || '')) return;
    eraData = data;
    renderMusicalEras(data);
    watchCachedView('eras','musical-eras',extra,data,next=>{
      if (signal.aborted || serial !== loadSerial || state.view !== 'trends') return;
      eraData = next;
      renderMusicalEras(next);
    },()=>!signal.aborted && serial===loadSerial && state.view==='trends' &&
      state.eraAsOf === (extra.as_of || ''),'#era-cache-status');
  } catch (error) {
    if (error.name !== 'AbortError' && serial === loadSerial && state.view === 'trends')
      $('#musical-eras').innerHTML = '<section class="panel"><h2>Musical eras</h2><p class="method-note">' +
        esc(error.message) + '</p></section>';
  }
}

function trendsHTML(data) {
  const returners=data.returning || [];
  return `<section class="panel trends-chart-panel">
    ${panelHead("Your listening over time","Hover or tap a bar to see its count. Select a bar to explore plays.")}${chart(data,null,state.mode,null,true)}
    <details class="trends-heatmap"><summary>Explore by calendar month</summary>${calendarHeatmap(data)}</details>
  </section>
  <div class="grid-two">
    ${heatmap(data)}
    <section class="panel">${panelHead("Artist concentration","Share of plays from your five most played artists")}
      <div class="insight-number">${data.top_five_share}%</div>
      <p class="method-note">${number(data.current.artists)} artists in this period. Higher numbers mean your plays are concentrated around a few favourites.</p>
      <div class="split-bar"><span class="panel-split-progress" style="--ratio:${data.top_five_share}%"></span></div>
      <div class="legend"><span>Top five</span><span>Other artists</span></div>
    </section>
  </div>
  ${state.period!=="all" && data.discovery?.complete ? discovery(data) : ""}
  ${returners.length ? `<section class="panel">${panelHead("Rediscoveries","Artists returning after at least 90 days without a play")}
    ${returners.map(r=>`<button class="list-row" ${detailAttrs("artist",r)}><span class="list-name"><strong>${esc(r.name)}</strong><small>${number(Math.floor(r.gap_days))} days between plays</small></span><span class="list-count">${number(r.plays)}</span></button>`).join("")}</section>` : ""}
  <div id="musical-eras" class="musical-eras"><section class="panel"><h2>Musical eras</h2><p class="method-note">Preparing rolling 365-day listening shares…</p></section></div>`;
}
function pager(total) {
  return `<div class="pager"><span>${total ? `${number(state.offset + 1)}–${number(Math.min(state.offset + 50, total))} of ${number(total)}` : "No results"}</span><div><button class="button" data-page="prev" ${state.offset === 0 ? "disabled" : ""}>Previous</button><button class="button" data-page="next" ${state.offset + 50 >= total ? "disabled" : ""}>Next</button></div></div>`;
}
function albumProgressHTML(progress) {
  if (!progress) return '<p class="method-note" id="album-progress" role="status" aria-live="polite">Checking album tracklist processing status…</p>';
  const done = progress.ready + progress.ineligible + progress.unresolved;
  let message;
  if (!progress.total) {
    message = "No albums have been imported yet.";
  } else if (!progress.enabled) {
    message = `Tracklist processing isn't running. ${number(progress.ready)} of ${number(progress.total)} albums have usable tracklists.`;
  } else if (!progress.ready && (progress.pending || progress.queued || progress.processing)) {
    message = `Album estimates haven't been processed yet. ${number(done)} of ${number(progress.total)} albums checked; ${number(progress.queued)} queued${progress.processing ? ", one being checked now" : ""}.`;
  } else {
    message = `${number(progress.ready)} of ${number(progress.total)} albums have complete tracklists. ${number(progress.pending)} not checked, ${number(progress.queued)} queued, ${number(progress.unresolved)} could not be identified, ${number(progress.ineligible)} have fewer than six tracks.`;
  }
  return `<p class="method-note" id="album-progress" role="status" aria-live="polite">${message}</p>`;
}
function rankTable(data, kind, settings = false) {
  const rows=data.rows || [];
  const max=Math.max(1,...rows.map(row=>row.plays));
  const comparison=!settings && rows.some(row=>row.previous!==null && row.previous!==undefined);
  const album=kind==="album" && !settings;
  const albumControls=album ? `<div class="segment" role="group" aria-label="Album ranking measure">
    <button data-album-sort="scrobbles" aria-pressed="${state.albumSort==="scrobbles"}">Rank by scrobbles</button>
    <button data-album-sort="estimated" aria-pressed="${state.albumSort==="estimated"}">Rank by estimated listens</button></div>
    ${state.albumSort==="estimated" ? albumProgressHTML(data.album_progress) : ""}
    <details class="method-note"><summary>How estimated album listens work</summary><p>Third least played track in a complete tracklist of at least six songs. Albums without confirmed tracklists display a dash.</p></details>` : "";
  const heading=kind==="artist"?"Artist":kind==="album"?"Album / artist":"Song / artist";
  const columns=3+(album?1:0)+(comparison?2:0);
  const body=rows.map((r,i)=>{
    const subtitle=kind==="artist" ? (r.versions>1?number(r.versions)+" known artist names":"") :
      [r.artist,r.versions>1?number(r.versions)+" versions":""].filter(Boolean).join(" · ");
    const change=r.previous===null||r.previous===undefined?"—":
      !r.previous?'New':(r.plays>=r.previous?"+":"")+((r.plays-r.previous)*100/r.previous).toFixed(1)+"%";
    return `<tr data-row-detail="${kind}" data-row-id="${esc(r.id)}" tabindex="0" aria-label="Open ${esc(r.name)} details">
      <td>${state.offset+i+1}</td>
      <td class="name-cell"><button class="text-button rank-row-button" aria-label="${esc(r.name)}" ${detailAttrs(kind,r)}>
        <span class="rank-title">${rowArtwork(kind,r)}<span><strong>${esc(r.name)}</strong>
        ${subtitle?`<small>${esc(subtitle)}</small>`:""}</span></span></button></td>
      <td class="num"><strong>${number(r.plays)}</strong><div class="row-progress"><i style="--ratio:${(r.plays/max)*100}%"></i></div></td>
      ${album?`<td class="num"><strong title="${esc(r.estimate_status==="ready"?`${r.track_count} tracks · ${r.tracklist_source}`:"Complete tracklist not yet identified")}">${r.estimated_listens===null||r.estimated_listens===undefined?"—":number(r.estimated_listens)}</strong></td>`:""}
      ${comparison?`<td class="num">${r.previous===null||r.previous===undefined?"—":number(r.previous)}</td><td class="num"><span class="change">${change}</span></td>`:""}
    </tr>`;
  }).join("");
  return `${filterChip()}${albumControls}<section class="panel table-panel">
    <div class="table-head"><div><h2>Ranked ${esc(state.view)}</h2><small>${number(data.total)} results · ${state.mode==="raw"?"Original listening entries":"Combined versions"}</small></div>
      <input id="search" aria-label="Search ${esc(state.view)}" type="search" placeholder="Search ${esc(state.view)}…" value="${esc(state.q)}"></div>
    <div class="table-wrap"><table><thead><tr><th>#</th><th>${heading}</th><th class="num">Scrobbles</th>
      ${album?'<th class="num">Est. listens</th>':""}
      ${comparison?'<th class="num">Previous</th><th class="num">Change</th>':""}</tr></thead>
      <tbody>${body || `<tr><td colspan="${columns}" class="empty">No results for this search or date range.</td></tr>`}</tbody></table></div>
    ${pager(data.total)}</section>`;
}
function historyHTML(data) {
  let lastDay = "";
  const rows = data.rows
    .map((r) => {
      const day = r.local_time.slice(0, 10);
      const head =
        day !== lastDay
          ? `<tr class="history-day"><td colspan="4">${formatDate(r.ts, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</td></tr>`
          : "";
      lastDay = day;
      return (
        head +
        `<tr><td>${formatDate(r.ts, { hour: "2-digit", minute: "2-digit", timeZoneName: "short" })}</td><td class="name-cell"><button class="text-button" data-detail="song" data-id="${state.mode === "raw" ? r.song_id : r.song_group}"><strong>${esc(state.mode === "raw" ? r.title : r.song_name)}</strong></button>${r.title !== r.song_name && state.mode !== "raw" ? `<small>Scrobbled as ${esc(r.title)}</small>` : ""}</td><td><button class="text-button" data-detail="artist" data-id="${esc(r.artist_key)}">${esc(r.artist)}</button>${r.source === "vinyl" ? "<small>Vinyl</small>" : r.source === "spotify" ? "<small>Spotify</small>" : ""}</td><td>${r.album_id ? `<button class="text-button" data-detail="album" data-id="${state.mode === "raw" ? r.album_id : r.album_group}">${esc(state.mode === "raw" ? r.album : r.album_name)}</button>` : "<small>No album supplied</small>"}</td></tr>`
      );
    })
    .join("");
  return `${filterChip()}<section class="panel table-panel"><div class="table-head"><div><h2>Your listening diary</h2><small>${number(data.total)} scrobbles · ${esc(statusData.timezone)}</small></div><input id="search" type="search" aria-label="Search history" placeholder="Search songs, artists or albums…" value="${esc(state.q)}"></div><div class="table-wrap"><table class="history-table"><colgroup><col class="history-time"><col class="history-song"><col class="history-artist"><col class="history-album"></colgroup><thead><tr><th>Time</th><th>Song</th><th>Artist</th><th>Album</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="empty">No scrobbles match this selection.</td></tr>'}</tbody></table></div>${pager(data.total)}</section>`;
}
function updateCandidateName(card) {
  const choices = [...card.querySelectorAll(".candidate-version:checked")]
    .sort((a, b) => Number(/[()[\]{}]/.test(a.dataset.name)) - Number(/[()[\]{}]/.test(b.dataset.name))
      || Number(b.dataset.plays) - Number(a.dataset.plays)
      || a.dataset.name.localeCompare(b.dataset.name));
  const input = card.querySelector(".candidate-name");
  const select = card.querySelector(".candidate-name-choice");
  input.disabled = select.disabled = choices.length < 2;
  select.innerHTML = choices.map(v => `<option value="${v.value}" data-name="${esc(v.dataset.name)}">${esc(v.dataset.name)} (${number(v.dataset.plays)} scrobbles)</option>`).join("")
    + '<option value="custom">Custom name…</option>';
  if (input.dataset.edited) {
    select.value = "custom";
    return;
  }
  const preferred = choices.find(v => v.value === select.dataset.chosen) || choices[0];
  if (preferred) {
    select.value = preferred.value;
    input.value = preferred.dataset.name;
  } else {
    input.value = "";
  }
}

function settingsHTML(data) {
  const groupKindTabs = `<div class="segment review-kind-tabs" role="group" aria-label="Review category">
    ${[["artist","Artists"],["song","Songs"],["album","Albums"]].map(([kind,label])=>`<button data-group-kind="${kind}" aria-pressed="${state.groupKind===kind}">${label}</button>`).join("")}
    </div>`;
  if (state.groupKind === "artist") {
    const suggested = (data.suggestions || []).map(item =>
      '<article class="review-card"><strong>' + esc(item.names.join(' ↔ ')) +
      '</strong><p class="method-note">' + esc(item.reason) + ' · ' + number(item.plays) + ' scrobbles</p>' +
      '<button class="button primary" data-suggest-artist-a="' + esc(item.ids[0]) +
      '" data-suggest-artist-b="' + esc(item.ids[1]) +
      '" data-suggest-name="' + esc(item.names[0]) + '">Review merge</button></article>').join('');
    const entries = data.rows.map(a => '<article class="review-card"><label><input class="group-select" type="checkbox" data-id="' +
      esc(a.id) + '" data-name="' + esc(a.name) + '" ' +
      (state.selected.has(String(a.id)) ? 'checked' : '') + '><strong>' + esc(a.name) +
      '</strong> · ' + number(a.plays) + ' plays</label>' +
      (a.versions > 1 ? '<p class="method-note">Combined names: ' + esc(a.originals.join(' · ')) + '</p>' : '') +
      '</article>').join('');
    return '<section class="panel"><div class="panel-head"><div><h2>Artist identities</h2><p>Combine alternative names for the same artist. Identically named songs and albums combine automatically while explicit manual separations stay intact.</p></div>' +
      '<button class="button" id="undo" ' + (statusData.events.some(e => !e.undone) ? '' : 'disabled') + '>Undo latest change</button></div>' +
      groupKindTabs + '<div class="review-filters">' +
      '<input id="search" type="search" placeholder="Search artist names…" aria-label="Search artists" value="' + esc(state.q) + '"></div>' +
      '<div class="selection-bar"><span id="selected-count">' + state.selected.size + ' selected</span>' +
      '<label>Combined artist name <input id="artist-name" type="text" maxlength="1000" placeholder="Use the selected artist name"></label>' +
      '<button class="button primary" id="merge-artists" ' + (state.selected.size < 2 ? 'disabled' : '') + '>Merge selected artists</button></div>' +
      (suggested ? '<h3 class="settings-version-heading">Suggested artist matches</h3><p class="method-note">Suggestions only. Nothing combines until you approve the pair.</p><div class="review-list">' + suggested + '</div>' : '') +
      '<h3 class="settings-version-heading">All artists</h3><div class="review-list">' + (entries || '<div class="empty">No artists found.</div>') + '</div>' +
      pager(data.total) + '</section>';
  }
  const card = r => state.groupTab === "merged"
    ? `<article class="review-card"><h3>${esc(r.artist)}</h3><button class="text-button" data-detail="${state.groupKind}" data-id="${r.id}" data-group-detail="true">${esc(r.name)} · ${r.versions.length} versions · ${number(r.plays)} plays</button><p>${r.versions.map(v => esc(v.name)).join(" · ")}</p></article>`
    : `<article class="review-card"><h3>${esc(r.artist)}</h3><fieldset class="review-choices"><legend>Choose the versions to combine</legend>${r.versions.map(v => `<label><input type="checkbox" class="candidate-version" value="${v.id}" data-name="${esc(v.name)}" data-plays="${v.plays}"><span>${esc(v.name)}<small>${number(v.plays)} scrobbles</small></span></label>`).join("")}</fieldset><label class="merge-name">Name from selected versions<select class="candidate-name-choice" disabled><option value="">Select at least two versions</option></select></label><label class="merge-name">Combined name, editable<input class="candidate-name" type="text" maxlength="1000" placeholder="Select versions, then choose a name" disabled></label><p>${esc(r.reason)}</p><div class="review-actions"><button class="button primary" data-candidate-merge="${r.ids.join(",")}" disabled>Merge selected</button>${r.learnable ? `<button class="button" data-candidate-learn="${r.ids.join(",")}" data-suffix="${esc(r.suffix)}" data-artist="${esc(r.artist)}" title="Select every listed version to learn this suffix" disabled>Merge and learn suffix</button>` : ""}${state.groupTab !== "skipped" || r.dismissed ? `<button class="button" data-candidate-key="${esc(r.key)}" data-candidate-action="${state.groupTab === "skipped" ? "restore" : "dismiss"}">${state.groupTab === "skipped" ? "Reconsider" : "Keep separate"}</button>` : ""}</div></article>`;
  return `<section class="panel"><div class="panel-head"><div><h2>Version review</h2><p>Select two or more versions to combine. Unselected versions keep their current grouping.</p></div><button class="button" id="undo" ${statusData.events.some(e => !e.undone) ? "" : "disabled"}>Undo latest change</button></div><div class="segment review-kind-tabs" role="group" aria-label="Review category">
   ${[["artist","Artists"],["song","Songs"],["album","Albums"]].map(([kind,label])=>`<button data-group-kind="${kind}" aria-pressed="${state.groupKind===kind}">${label}</button>`).join("")}
   </div><div class="review-filters"><input id="search" type="search" aria-label="Search merge candidates" placeholder="Search candidates or merges…" value="${esc(state.q)}"></div><div class="segment review-tabs">${[["suggested","Suggestions"],["skipped","Skipped candidates"],["merged","Already merged"]].map(([tab,label])=>`<button data-group-tab="${tab}" aria-pressed="${tab===state.groupTab}">${label}</button>`).join("")}</div><p class="method-note">Skipped candidates include live performances and mixes that automatic rules kept separate, plus your rejected suggestions. “Merge and learn suffix” remembers only that exact suffix for this artist and type, for future imports with a matching base entry. Undo removes the rule and its later assignments.</p><div class="review-list">${data.rows.map(card).join("") || '<div class="empty">No matches in this review.</div>'}</div>${pager(data.total)}</section><section class="panel detail-section-spacing"><h2>Learned rules</h2>${data.rules.length ? data.rules.map(r=>`<p class="method-note">${esc(r.artist)} · ${esc(r.kind)} · ${esc(r.suffix)}</p>`).join("") : '<p class="method-note">Approve a learnable suggestion to create a rule.</p>'}<h3 class="learned-rules-heading">Connection and data</h3><p class="method-note">${esc(statusData.username)} · ${number(statusData.counts.plays)} scrobbles · ${esc(statusData.timezone)} · ${statusData.import_state.complete ? "Import complete" : "Import in progress"}. Configure credentials and the web password in Home Assistant. Vinyl reporting: ${statusData.source_reporting_enabled ? "enabled" : "not configured"}, ${number(statusData.source_reports)} reports received.</p></section>`;
}
function setupHTML() {
  return `<section class="panel setup"><div class="setup-mark" aria-hidden="true">◫</div><h2>Your listening, ready to explore</h2><p>Connect Last.fm to bring your listening history together. Explore trends, find returning favourites and combine versions into meaningful totals.</p><ol><li>Open this add-on’s <strong>Configuration</strong> tab in Home Assistant.</li><li>Enter your <strong>Last.fm username</strong> and <a href="https://www.last.fm/api/account/create" target="_blank" rel="noopener noreferrer">API key</a>.</li><li>Save, restart the add-on and reopen this dashboard.</li></ol><p>The first import runs in the background and resumes after restarts. Your Last.fm history is never edited.</p><a class="button primary" href="?demo=1">Explore a fictional demo ↗</a></section>`;
}
async function fetchStatus() {
  statusData = await api("status");
  const yearGroup = $("#year-options");
  const years = statusData.years || [];
  yearGroup.innerHTML = years.map(y => `<option value="year:${y}">${y}</option>`).join("");
  $("#period").value = state.period;
  $("#listener").textContent = statusData.username || "Your library";
  $("#connection").textContent = statusData.demo
    ? "Fictional demo"
    : statusData.configured
      ? (statusData.listenbrainz_cutover && Date.now()/1000 >= statusData.listenbrainz_cutover ? "Connected to ListenBrainz" : "Connected to Last.fm")
      : "Not connected";
  $("#refresh").disabled = statusData.demo || !statusData.configured;
  $("#sync-label").textContent = statusData.demo
    ? "Demo data"
    : statusData.sync.phase === "importing"
      ? "Importing history…"
      : statusData.sync.phase === "syncing"
        ? "Syncing…"
        : statusData.sync.phase === "error"
          ? "Sync needs attention"
          : ago(statusData.last_sync);
  $("#footer-note").textContent =
    `${number(statusData.counts.plays)} scrobbles · ${statusData.timezone}`;
  const imp = statusData.import_state;
  let banner = "";
  if (statusData.demo)
    banner =
      '<span><strong>Fictional demo.</strong> These plays illustrate the dashboard and are not your listening history.</span><a href="./">Return to your data</a>';
  else if (statusData.sync.error)
    banner = `<span><strong>Sync paused.</strong> ${esc(statusData.sync.error)}</span>`;
  else if (imp.cursor && !imp.complete) {
    const pct =
      imp.upper === imp.lower
        ? 0
        : Math.min(
            99,
            Math.round(
              ((imp.upper - imp.cursor) / (imp.upper - imp.lower)) * 100,
            ),
          );
    banner = `<span><strong>Importing your history.</strong> ${number(statusData.counts.plays)} plays saved. ${pct}% of the date span checked. You can explore while it runs.<div class="progress-track"><span style="--ratio:${pct}%"></span></div></span>`;
  }
  const playing = statusData.now_playing.track;
  $("#now-playing").hidden = !playing || state.source !== "all";
  $("#now-playing").innerHTML = playing
    ? `<span class="playing-dot"></span><span><strong>Now playing</strong> ${esc(playing.title)} · ${esc(playing.artist)}</span><small>Reported at ${formatDate(statusData.now_playing.checked_at, { hour: "2-digit", minute: "2-digit" })}</small>`
    : "";
  $("#banner").innerHTML = banner;
  $("#banner").hidden = !banner;
}
const cacheTimers = {};
function cacheLabel(data, target) {
  const marker = $(target);
  const cache = data?._cache;
  marker.hidden = !cache;
  if (!cache) return;
  const updated = formatDate(cache.generated, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  marker.textContent = `Saved view · updated ${updated}${cache.error ? " · Update delayed; showing saved results" : cache.stale || cache.refreshing ? " · Updating…" : ""}`;
}
function replaceCachedView(container, html) {
  const element = $(container);
  const positions = [...element.querySelectorAll(".chart-scroll")].map(el => ({ left: el.scrollLeft, zoom: Number(el.dataset.zoom || 1) }));
  const top = element.scrollTop;
  element.innerHTML = html;
  activateRowArtwork(element);
  element.scrollTop = top;
  element.querySelectorAll(".chart-scroll").forEach((el, i) => {
    if (!positions[i]) return;
    setChartZoom(el, positions[i].zoom);
    el.scrollLeft = positions[i].left;
  });
}
function watchCachedView(slot, path, extra, data, render, valid, target) {
  clearTimeout(cacheTimers[slot]);
  cacheLabel(data, target);
  const content = value => JSON.stringify({ ...value, _cache: undefined });
  let displayed = content(data);
  async function tick() {
    if (!valid()) return;
    if (document.hidden) { cacheTimers[slot] = setTimeout(tick, 15000); return; }
    try {
      const next = await api(path, extra);
      if (!valid()) return;
      const updated = content(next);
      if (updated !== displayed && document.activeElement?.id !== "search") {
        render(next);
        displayed = updated;
      }
      cacheLabel(next, target);
      data = next;
    } catch (_) {
      if (!valid()) return;
      $(target).textContent = "Update delayed; showing saved results";
    }
    const processingAlbums = (path === "rankings" && extra.kind === "album" && data?.album_progress?.enabled && (data.album_progress.pending > 0 || data.album_progress.queued > 0 || data.album_progress.processing > 0))
      || (path === "release-years" && data?.lookup?.enabled && (data.lookup.songs?.pending > 0 || data.lookup.albums?.pending > 0 || data.lookup.queued > 0 || data.lookup.processing > 0));
    cacheTimers[slot] = setTimeout(tick, data?._cache?.error ? 60000 : data?._cache?.stale || data?._cache?.refreshing ? 2000 : processingAlbums ? 10000 : 60000);
  }
  if (data?._cache) {
    const processingAlbums = (path === "rankings" && extra.kind === "album" && data?.album_progress?.enabled && (data.album_progress.pending > 0 || data.album_progress.queued > 0 || data.album_progress.processing > 0))
      || (path === "release-years" && data?.lookup?.enabled && (data.lookup.songs?.pending > 0 || data.lookup.albums?.pending > 0 || data.lookup.queued > 0 || data.lookup.processing > 0));
    cacheTimers[slot] = setTimeout(tick, data._cache.error ? 60000 : data._cache.stale || data._cache.refreshing ? 2000 : processingAlbums ? 10000 : 60000);
  }
}
async function load({historyMode = "push"} = {}) {
  const serial = ++loadSerial;
  clearTimeout(cacheTimers.main);
  clearTimeout(cacheTimers.eras);
  eraController?.abort();
  eraData = null;
  $("#cache-status").hidden = true;
  requestController?.abort();
  requestController = new AbortController();
  const signal = requestController.signal;
  $("#error").hidden = true;
  $("#content").setAttribute("aria-busy", "true");
  $("#loading-status").hidden = false;
  $("#page-title").textContent = titles[state.view][0];
  $("#page-description").textContent = titles[state.view][1] + (state.source === "vinyl" ? " Showing confirmed vinyl scrobbles." : state.source === "spotify" ? " Showing confirmed Spotify scrobbles." : state.source === "unknown" ? " Showing scrobbles without confirmed attribution." : "");
  $("#nav-more").setAttribute("aria-current", ["gigs","history","release-years","settings"].includes(state.view) ? "page" : "false");
  document.querySelectorAll("[data-view]").forEach((b) => {
    if (b.closest("nav") || b.classList.contains("settings-nav"))
      b.setAttribute(
        "aria-current",
        b.dataset.view === state.view ? "page" : "false",
      );
  });
  document
    .querySelectorAll("[data-mode]")
    .forEach((b) =>
      b.setAttribute("aria-pressed", b.dataset.mode === state.mode),
    );
  $("#toolbar").hidden = ["settings", "gigs"].includes(state.view);
  $("#toolbar-version").hidden = ["settings", "gigs"].includes(state.view);
  $("#settings-preferences").hidden = state.view !== "settings";
  $("#period").value = state.period;
  $("#reset-filters").hidden = state.period === "all" && state.source === "all" && !state.start && !state.end && !state.filter;
  $("#source").setAttribute("aria-pressed", state.source === "vinyl");
  $("#source").title = state.source === "vinyl" ? "Vinyl only is active. Show all listening" : "Show vinyl listening only";
  $("#now-playing").hidden = state.source !== "all" || !statusData?.now_playing?.track;
  $("#custom-dates").hidden = state.period !== "custom";
  $("#start").value = state.start;
  $("#end").value = state.end;
  urlState(historyMode);
  try {
    if (!statusData) await fetchStatus();
    if (serial !== loadSerial) return;
    if (!statusData.configured && !statusData.demo) {
      $("#content").innerHTML = setupHTML();
      return;
    }
    let html, cachedView;
    if (["overview", "trends"].includes(state.view)) {
      const data = await api("overview", {}, { signal });
      const view = state.view;
      const render = next => {
        replaceCachedView("#content", view === "overview" ? overviewHTML(next) : trendsHTML(next));
        if (view === "trends") loadMusicalEras(serial);
      };
      cachedView = { path: "overview", extra: {}, data, render };
      html = view === "overview" ? overviewHTML(data) : trendsHTML(data);
    } else if (state.view === "gigs") {
      html = $("#gigs-view-template").innerHTML;
    } else if (state.view === "release-years") {
      const extra = { release_year: state.releaseYear };
      const data = await api("release-years", extra, { signal });
      cachedView = { path: "release-years", extra, data, render: next => replaceCachedView("#content", releaseYearsHTML(next)) };
      html = releaseYearsHTML(data);
    } else if (state.view === "history") {
      html = historyHTML(
        await api("history", { q: state.q, offset: state.offset }, { signal }),
      );
    } else if (state.view === "settings") {
      await fetchStatus();
      html = settingsHTML(await api(state.groupKind === "artist" ? "artists-review" : "grouping-review",
        { kind: state.groupKind, tab: state.groupTab, q: state.q, offset: state.offset }, { signal }));
    } else {
      const kind = { artists: "artist", albums: "album", songs: "song" }[
        state.view
      ];
      const extra = { kind, q: state.q, offset: state.offset, album_sort:kind === "album" ? state.albumSort : null };
      const data = await api("rankings", extra, { signal });
      cachedView = { path: "rankings", extra, data, render: next => replaceCachedView("#content", rankTable(next, kind)) };
      html = rankTable(data, kind);
    }
    if (serial === loadSerial) {
      $("#content").innerHTML = html;
      activateRowArtwork($("#content"));
      if (state.view === "gigs") window.ListeningGigs?.mount($("#content"), openArtistFromGig);
      if (state.view === "trends") loadMusicalEras(serial);
      if (cachedView) watchCachedView("main", cachedView.path, cachedView.extra, cachedView.data, cachedView.render, () => serial === loadSerial, "#cache-status");
    }
  } catch (error) {
    report(error);
  } finally {
    if (serial === loadSerial) {
      $("#content").setAttribute("aria-busy", "false");
      $("#loading-status").hidden = true;
    }
  }
}
function safeLogoTrim(value) {
  if (!value || typeof value !== "object") return null;
  const {image_width:iw, image_height:ih, x, y, width:w, height:h} = value;
  if (![iw,ih,x,y,w,h].every(n => Number.isInteger(n)) || iw < 1 || ih < 1 ||
      w < 4 || h < 4 || x < 0 || y < 0 || x + w > iw || y + h > ih ||
      iw * ih > 4000000) return null;
  return {iw,ih,x,y,w,h};
}
function artistLogoHTML(detail, kind = "artist") {
  // The name stays readable until a usable logo has actually loaded.
  // On album/song pages the logo replaces the ARTIST name, not the title.
  const name = kind === "artist" ? detail.name : detail.artist;
  const fallback = kind === "artist"
    ? `<h2 class="artist-title-fallback">${esc(name)}</h2>`
    : `<p class="artist-title-fallback album-detail-artist">${esc(name)}</p>`;
  if (!detail.artist_logo) return fallback;
  const img = `<img class="artist-logo" src="${esc(detail.artist_logo)}" alt="${esc(name)}" decoding="async" referrerpolicy="no-referrer" fetchpriority="high">`;
  const crop = safeLogoTrim(detail.artist_logo_trim);
  if (!crop) return fallback + img;
  // Clip an original CDN image in the browser using only its saved alpha
  // bounds. We do not download or serve a second copy of the actual image.
  const {iw,ih,x,y,w,h} = crop;
  const style = `--logo-aspect:${w} / ${h};--logo-ratio:${w/h};--logo-scale:${iw / w};--logo-left:${-100*x/w}%;--logo-top:${-100*y/h}%`;
  return `${fallback}<span class="artist-logo-crop" style="${style}">${img}</span>`;
}
function albumCoverUrl(source) {
  // Last.fm's small thumbnails look blurred when stretched to phone width.
  // Request the corresponding larger CDN rendition, and keep the original
  // as an explicit fallback if that variant is not available.
  try {
    const url = new URL(source);
    if (!["lastfm.freetls.fastly.net", "lastfm-img2.akamaized.net"].includes(url.hostname))
      return source;
    if (!/^\/i\/u\/(174s|300x300)\//.test(url.pathname)) return source;
    url.pathname = url.pathname.replace(/^\/i\/u\/(174s|300x300)\//, "/i/u/500x500/");
    return url.href;
  } catch (_) { return source; }
}
function artworkHTML(detail, kind) {
  if (kind === "artist" && detail.artist_photo) {
    return `<figure class="detail-artwork artist-photo"><img src="${esc(detail.artist_photo)}" alt="${esc(detail.artist_name || detail.name)} artist photo" width="176" height="176" decoding="async" referrerpolicy="no-referrer"></figure>`;
  }
  if (!detail.artwork) {
    // A logo by itself is enough for an artist header, without a fallback box.
    if (kind === "artist" && detail.artist_logo) return "";
    if (kind === "album" || kind === "song") {
      // Album titles now live under the artist's logo/name, even when cover
      // artwork is unavailable. Songs retain the track title fallback on art.
      if (kind === "album") {
        return `<div class="album-cover-fallback" role="status"><p class="method-note">${detail.artwork_pending
          ? "Loading artwork…" : "No album artwork available"}</p></div>`;
      }
      return `<div class="album-cover-fallback" role="status"><h2>${esc(detail.name)}</h2>${detail.artwork_pending
        ? '<p class="method-note">Loading artwork…</p>' : ''}</div>`;
    }
    return `<p class="method-note" role="status">${detail.artwork_pending ? "Loading artwork…" : "No album artwork available"}</p>`;
  }
  const art = detail.artwork;
  if (kind === "album" || kind === "song") {
    const coverUrl = albumCoverUrl(art.url);
    const backup = coverUrl !== art.url ? ` data-fallback-src="${esc(art.url)}"` : "";
    return `<figure class="detail-artwork"><img src="${esc(coverUrl)}"${backup} alt="Cover of ${esc(art.album)} by ${esc(art.artist)}" width="500" height="500" decoding="async" fetchpriority="high" referrerpolicy="no-referrer"></figure>`;
  }
  return `<figure class="detail-artwork"><img src="${esc(art.url)}" alt="Cover of ${esc(art.album)} by ${esc(art.artist)}" width="112" height="112" decoding="async" referrerpolicy="no-referrer"><figcaption>${esc(art.album)} · ${esc(art.source || "Last.fm")}</figcaption></figure>`;
}
function spotifyLink(detail, kind) {
  const artist = kind === "artist" ? detail.name : detail.artist;
  const query = kind === "artist"
    ? `artist:"${artist}"`
    : kind === "album" ? `album:"${detail.name}" artist:"${artist}"`
    : `track:"${detail.name}" artist:"${artist}"`;
  const url = "https://open.spotify.com/search/" + encodeURIComponent(query);
  const icon = `<svg class="spotify-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="11" fill="currentColor"/><path d="M5.1 8.8c4.4-1.35 9.9-.75 13.9 1.55M6.1 12c3.7-1.15 8.1-.5 11.45 1.5M7.1 15.05c3.05-.9 6.5-.4 9.25 1.25" stroke="#1ed760" stroke-width="1.7" stroke-linecap="round" fill="none"/></svg>`;
  return `<a class="button spotify-link" href="${url}" target="_blank" rel="noopener noreferrer" aria-label="Find ${esc(detail.name)} on Spotify">${icon}<span>Find on Spotify</span></a>`;
}
function detailHeaderHTML(detail, kind) {
  const links = `${spotifyLink(detail, kind)} ${recordStoreLink(detail, kind)} <span id="shelf-link-slot"></span>`;
  if (kind === "artist") {
    return `<div class="artist-detail-hero"><div id="artist-logo-slot" class="artist-logo-stage">${artistLogoHTML(detail)}</div><div class="detail-heading detail-media-actions artist-detail-heading"><div id="detail-artwork-slot">${artworkHTML(detail, kind)}</div><div class="artist-actions">${links}</div></div></div>`;
  }
  if (kind === "album" || kind === "song") {
    // Match AudioShelf's cover dimensions on both desktop and phones.
    // Place the album title below the artist logo/name, just like song titles.
    // Keep it in the left-hand column even if the logo or artwork is missing.
    const trackTitle = kind === "song"
      ? `<h2 class="song-detail-name">${esc(detail.name)}</h2>`
      : `<h2 class="album-detail-name">${esc(detail.name)}</h2>`;
    return `<div class="album-detail-hero"><div id="detail-artwork-slot" class="album-detail-cover">${kind === "song" && detail.link_album_id ? `<button type="button" class="detail-nav-hit cover-nav-hit" data-nav-detail="album" data-nav-id="${esc(detail.link_album_id)}" data-nav-group="${state.mode === "merged"}" aria-label="View album ${esc(detail.artwork?.album || detail.listening_albums?.[0] || "")}">${artworkHTML(detail, kind)}</button>` : artworkHTML(detail, kind)}</div><div class="album-detail-info"><div class="album-detail-titles"><button type="button" class="detail-nav-hit artist-nav-hit" data-nav-detail="artist" data-nav-id="${esc(detail.link_artist_id || "")}" aria-label="View ${esc(detail.artist)} artist" ${detail.link_artist_id ? "" : "disabled"}><div id="artist-logo-slot" class="artist-logo-stage album-artist-logo-stage">${artistLogoHTML(detail, kind)}</div></button>${trackTitle}</div><div class="album-detail-actions artist-actions">${links}</div></div></div>`;
  }
  return `<div class="detail-entity-hero"><div class="detail-entity-title"><h2>${esc(detail.name)}</h2><p>${esc(detail.artist)}</p></div><div class="detail-heading detail-media-actions"><div id="detail-artwork-slot">${artworkHTML(detail, kind)}</div><div class="artist-actions">${links}</div></div></div>`;
}
function audioShelfLink(base, path, label) {
  // An external top-level navigation allows Chrome to dispatch verified Android
  // App Links or the installed PWA, rather than staying in Listening\'s window.
  return `<a class="button" href="${esc(base + '/' + path)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
}
function recordStoreLink(detail, kind) {
  const base = statusData.audioshelf_url;
  if (!base || statusData.demo) return '';
  const artist = kind === 'artist' ? detail.name : detail.artist;
  const album = kind === 'album' ? detail.name : detail.listening_albums?.[0];
  const searchKind = kind === 'artist' || !album ? 'artist' : 'album';
  const query = searchKind === 'artist' ? artist : album;
  return audioShelfLink(base, `#store/${searchKind}/${encodeURIComponent(query)}`, 'Find in record store');
}
async function loadShelfLinks(detail, kind, serial) {
  const base = statusData.audioshelf_url;
  if (!base || statusData.demo) return;
  const params = new URLSearchParams({kind, artist:kind === 'artist' ? detail.name : detail.artist, name:detail.name});
  (detail.listening_albums || []).forEach(album => params.append('album', album));
  try {
    const response = await fetch(base + '/api/listening-links?' + params, {credentials:'include', signal:AbortSignal.timeout(5000)});
    if (serial !== detailSerial || !$('#detail-dialog').open) return;
    const slot = $('#shelf-link-slot');
    if (!response.ok) {
      slot.innerHTML = '<small class="method-note">Sign in to AudioShelf to check your shelf.</small>';
      return;
    }
    const data = await response.json();
    slot.innerHTML = (data.matches || []).filter(m => /^#(?:shelf|album)\/[a-zA-Z0-9%-]+$/.test(m.path)).map(m => audioShelfLink(base, m.path,
      data.matches.length > 1 ? `On your shelf: ${m.label}` : 'On your shelf')).join(' ');
  } catch (_) {
    if (serial === detailSerial && $('#detail-dialog').open) $('#shelf-link-slot').innerHTML = '<small class="method-note">Shelf check unavailable.</small>';
  }
}
function bindArtworkError(detail, kind) {
  const logoStage = $("#artist-logo-slot");
  const logo = logoStage?.querySelector("img.artist-logo");
  if (logo) {
    const reveal = () => {
      if (logo.isConnected && logo.naturalWidth > 0) logoStage.classList.add("logo-ready");
    };
    logo.onload = reveal;
    // Cached images may finish before we install onload.
    if (logo.complete && logo.naturalWidth > 0) reveal();
  }
  document.querySelectorAll("#detail-hero .detail-artwork img, #detail-hero .artist-logo-stage img").forEach(img => {
    img.onerror = () => {
      const url = img.getAttribute("src");
      const fallback = img.dataset.fallbackSrc;
      if (fallback && fallback !== url) {
        img.removeAttribute("data-fallback-src");
        img.src = fallback;
        return;
      }
      if (detail.artist_logo === url) {
        detail.artist_logo = null;
        const slot = $("#artist-logo-slot");
        if (slot) {
          slot.classList.remove("logo-ready");
          slot.innerHTML = artistLogoHTML(detail, kind);
        }
        return;
      }
      if (detail.artist_photo === url) detail.artist_photo = null;
      if (detail.artwork?.url === url) detail.artwork = null;
      const figure = img.closest("figure");
      img.remove();
      if (figure && !figure.querySelector("img")) {
        $("#detail-artwork-slot").innerHTML = artworkHTML(detail, kind);
        bindArtworkError(detail, kind);
      }
    };
  });
}
function artistLiveHTML(info, error = null) {
  if (!info) return `<section class="panel artist-live-section" id="artist-live-section"><h2>Live performances</h2><p class="method-note">${error?"Live music details are temporarily unavailable.":"Loading concerts, festivals and live songs…"}</p></section>`;
  const gigs=(info.timeline?.gigs || []).slice().sort((a,b)=>(b.date||"").localeCompare(a.date||""));
  const songs=info.insights?.songs || {};
  const impact=info.insights?.impact || [];
  const listened=(songs.live_songs || []).slice(0,10);
  const gigCards=gigs.map(g=>{
    const concert=g.show_type==="festival"?"Festival":g.show_type==="concert"?"Concert":"Live performance";
    const place=g.festival || g.venue || "Venue unknown";
    const url=typeof g.setlist_url==="string" && g.setlist_url.startsWith("https://") ? g.setlist_url : null;
    const impactRow=impact.find(item=>item.id===g.id);
    const change=impactRow?.available && Number.isFinite(Number(impactRow.share_change_pp))
      ? `<small>Share of listening, 30 days before vs after: ${Number(impactRow.share_change_pp)>=0?"+":""}${esc(impactRow.share_change_pp)} percentage points</small>` : "";
    return `<article class="gig-performance" data-gig-date="${esc(g.date || "")}">
      <small>${esc(g.date)} · ${concert}</small>
      <strong>${esc(place)}</strong>
      ${g.venue && g.festival ? `<small>${esc(g.venue)}</small>` : ""}
      ${change}
      ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">View setlist.fm record ↗</a>` : ""}
    </article>`;
  }).join("");
  const songsHTML=listened.length
    ? `<details class="gig-live-songs"><summary>Songs you have listened to and heard live (${number(listened.length)} shown)</summary>
       <ul>${listened.map(song=>`<li>${esc(song.title)} <small>· ${number(song.listens)} scrobbles, recorded at ${number(song.performances)} of your gigs</small></li>`).join("")}</ul></details>`
    : "";
  return `<section class="panel artist-live-section" id="artist-live-section">
    <div class="panel-head"><div><h2>Live performances</h2><p>Gigs appear as markers on this artist's listening timeline above.</p></div>
    <strong>${number(gigs.length)} attended</strong></div>
    ${gigs.length ? `<div class="gig-performances">${gigCards}</div>` : '<p class="method-note">No gigs for this artist are recorded in your attendance collection yet.</p>'}
    ${songsHTML}
    ${songs.coverage_note ? `<p class="gig-data-coverage">${esc(songs.coverage_note)}</p>` : ""}
    ${impact.length ? '<p class="method-note">Before/after comparisons use 30 complete days each side of a gig, excluding the gig day; they show association, not causation.</p>' : ""}
  </section>`;
}
async function showDetail(kind, id, groupMode = false, restoring = false) {
  if (!restoring) {
    initiallyRestoredDetail = false;
    history.pushState({listening:true, nav:navigationState(), detail:{kind,id,groupMode}}, "", detailUrl({kind,id,groupMode}));
  }
  const serial = ++detailSerial;
  detailController?.abort();
  detailController = new AbortController();
  const signal = detailController.signal;
  clearTimeout(cacheTimers.detail);
  $("#detail-cache-status").hidden = true;
  const dialog = $("#detail-dialog");
  dialog.classList.toggle("artist-detail-open", kind === "artist");
  dialog.classList.toggle("album-detail-open", kind === "album" || kind === "song");
  const mode = groupMode ? "merged" : state.mode;
  // Release-year lists always provide canonical group IDs, but drill-down
  // should retain the user's selected listening period.
  const allTime = groupMode && state.view !== "release-years";
  const extra = {entity:kind,id,mode,period:allTime?"all":state.period};
  $("#detail-kind").textContent = kind.toUpperCase();
  $("#detail-content").innerHTML = '<div class="loading">Loading details…</div>';
  if (!dialog.open) dialog.showModal();
  // Begin analytics immediately, but do not delay the visible header for it.
  const analyticsTask = api("overview", extra, {signal, onPending: () => {
    const slot = $("#detail-analytics");
    if (serial === detailSerial && dialog.open && slot)
      slot.innerHTML = '<div class="loading">Preparing listening statistics… This will appear automatically when ready.</div>';
  }}).then(data => ({data}), error => ({error}));
  try {
    const artistEraTask = kind === "artist" ? api("musical-eras",{artist:id},{signal}).then(data=>({data}),error=>({error})) : null;
    const detail = await api("detail", extra, {signal});
    if (serial !== detailSerial || !dialog.open) return;
    $("#detail-content").innerHTML = `<div id="detail-hero">${detailHeaderHTML(detail, kind)}</div><div id="detail-analytics"><div class="loading">Loading listening analysis…</div></div>`;
    bindArtworkError(detail, kind);
    activateRowArtwork($("#detail-content"));
    loadShelfLinks(detail, kind, serial);
    // Artwork is independent of the heavy analytics calculation.
    if (detail.artwork_pending) {
      (async () => {
        // Space out background artwork checks rather than polling every second.
        for (const delay of [1000, 1800, 3000, 5000, 8000, 11000]) {
          await new Promise(resolve => setTimeout(resolve, delay));
          if (serial !== detailSerial || !dialog.open) return;
          let next;
          try { next = await api("artwork", extra); } catch (_) { continue; }
          if (serial !== detailSerial || !dialog.open) return;
          const oldArtwork = artworkHTML(detail, kind), oldLogo = artistLogoHTML(detail, kind);
          Object.assign(detail, next);
          if (artworkHTML(detail, kind) !== oldArtwork) {
            $("#detail-artwork-slot").innerHTML = kind === "song" && detail.link_album_id ? `<button type="button" class="detail-nav-hit cover-nav-hit" data-nav-detail="album" data-nav-id="${esc(detail.link_album_id)}" aria-label="View album">${artworkHTML(detail, kind)}</button>` : artworkHTML(detail, kind);
            bindArtworkError(detail, kind);
          }
          const logoSlot = $("#artist-logo-slot");
          if (logoSlot && oldLogo !== artistLogoHTML(detail, kind)) {
            logoSlot.classList.remove("logo-ready");
            logoSlot.innerHTML = artistLogoHTML(detail, kind);
            bindArtworkError(detail, kind);
          }
          if (!next.artwork_pending) return;
        }
      })().catch(() => {});
    }
    const result = await analyticsTask;
    if (serial !== detailSerial || !dialog.open) return;
    if (result.error) throw result.error;
    const data = result.data;
    let artistEraData = null;
    let artistGigInfo = null;
    let artistGigError = null;
    let currentArtistAnalytics = data;
    const renderDetail = next => {
      currentArtistAnalytics = next;
      replaceCachedView("#detail-analytics",
        `${metrics(next, mode, {kind,id,name:detail.name}, allTime)}<section class="panel">${panelHead("Listening history", "Select a bar to inspect individual scrobbles.")}${chart(next, {kind,id,name:detail.name}, mode, artistGigInfo?.timeline?.gigs)}</section>${kind === "artist" ? artistLiveHTML(artistGigInfo, artistGigError) : ""}${kind === "album" ? albumEstimateHTML(next.album_estimate) : ""}${kind === "artist" ? artistAlbumsHTML(next, id, detail.name) + `<div id="artist-era-section">${artistEraData ? artistEraHTML(artistEraData) : '<p class="method-note">Loading musical eras…</p>'}</div>` : ""}${detail.versions.length ? `<div class="panel-head detail-versions-heading"><div><h2>Versions</h2><p>All-time plays for the selected source, including versions outside the selected period.</p></div></div><div class="table-wrap"><table><thead><tr><th>Scrobbled name</th><th class="num">Plays</th><th>First / latest play</th><th></th></tr></thead><tbody>${detail.versions.map(v => `<tr><td class="name-cell"><strong>${esc(v.name)}</strong><small>${v.manual ? "Manual decision" : "Automatic grouping"}</small></td><td class="num">${number(v.plays)}</td><td><small>${formatDate(v.first_play)}<br>${formatDate(v.last_play)}</small></td><td>${detail.versions.length > 1 ? `<button class="button" data-separate="${v.id}" data-name="${esc(v.name)}">Separate</button>` : ""}</td></tr>`).join("")}</tbody></table></div>` : ""}<div class="dialog-actions detail-history-action"><button class="button primary" data-show-history="${kind}" data-id="${esc(id)}" data-name="${esc(detail.name)}" data-mode="${mode}" data-all="${allTime}">View scrobbles →</button></div>`);
    };
    renderDetail(data);
    if (kind === "artist") {
      Promise.all([
        api("gigs/timeline", {artist:detail.name, granularity:"month"}, {signal}),
        api("gigs/artist-insights", {artist:detail.name}, {signal})
      ]).then(([timeline,insights])=>{
        if (serial !== detailSerial || !dialog.open) return;
        artistGigInfo = {timeline,insights};
        renderDetail(currentArtistAnalytics);
      }).catch(error=>{
        if (serial !== detailSerial || !dialog.open || signal.aborted) return;
        artistGigError = error;
        renderDetail(currentArtistAnalytics);
      });
    }
    if (artistEraTask) artistEraTask.then(result=>{
      if (serial !== detailSerial || !dialog.open) return;
      artistEraData = result.data || null;
      const target = $("#artist-era-section");
      if (target) target.innerHTML = result.error ? `<p class="method-note">${esc(result.error.message)}</p>` : artistEraHTML(artistEraData);
    });
    watchCachedView("detail", "overview", extra, data, renderDetail, () => serial === detailSerial && dialog.open, "#detail-cache-status");
  } catch (error) {
    if (serial === detailSerial && dialog.open) {
      const target = $("#detail-analytics") || $("#detail-content");
      target.innerHTML = `<div class="empty">${esc(error.message)}</div>`;
    }
  }
}

function albumEstimateHTML(album) {
  if (!album) return "";
  const count = album.estimated_listens === null ? "—" : number(album.estimated_listens);
  const explanation = album.estimate_status === "ineligible"
    ? "Fewer than six tracks in the identified edition. No estimate is produced."
    : album.estimate_status !== "ready"
      ? "Identifying a complete tracklist in the background. No estimate is calculated from partial scrobbles."
      : `Third least played track of ${number(album.track_count)} canonical tracks · ${esc(album.tracklist_source || "tracklist metadata")}.`;
  const tracks = album.track_breakdown || [];
  return `<section class="panel detail-section-spacing"><div class="panel-head"><div><h2>Estimated album listens</h2><p>How often you listen through most of the album, rather than a count that favours longer records.</p></div><strong class="insight-number">${count}</strong></div><p class="method-note">${explanation}</p>${tracks.length ? `<div class="table-wrap"><table><thead><tr><th>Canonical track</th><th class="num">Scrobbles</th></tr></thead><tbody>${tracks.map(t => `<tr><td>${esc(t.title)}</td><td class="num">${number(t.plays)}</td></tr>`).join("")}</tbody></table></div>` : ""}</section>`;
}
function artistAlbumsHTML(data, id, name) {
  return `<div class="grid-two detail-section-spacing">${topList("Albums by scrobbles", "album", data.top_albums || [], "albums", "scrobbles", {kind:"artist", id, name})}${topList("Albums by estimated listens", "album", data.top_albums_estimated || [], "albums", "estimated", {kind:"artist", id, name})}</div>`;
}
function confirmAction(title, description, fn) {
  $("#confirm-title").textContent = title;
  $("#confirm-description").textContent = description;
  const dialog = $("#confirm-dialog");
  $("#confirm-ok").onclick = async () => {
    dialog.close();
    try {
      await fn();
    } catch (error) {
      report(error);
    }
  };
  dialog.showModal();
}
async function groupAction(action, ids = [], key = null, name = undefined) {
  await api(
    "grouping",
    {},
    { method: "POST", body: JSON.stringify({ action, ids, key, name }) },
  );
  state.selected.clear();
  $("#detail-dialog").close();
  await fetchStatus();
  await load();
  toast(
    action === "undo"
      ? "Latest grouping change undone."
      : "Grouping updated. Your original scrobbles are preserved.",
  );
}
document.addEventListener("click", (event) => {
  const row=event.target.closest("tr[data-row-detail]");
  if (row && !event.target.closest("button,input,select,a")) {
    showDetail(row.dataset.rowDetail,row.dataset.rowId);
    return;
  }
  const b = event.target.closest("button");
  if (!b || b.disabled) return;
  if (b.id === "nav-more") {
    const menu = $("#more-nav");
    menu.hidden = !menu.hidden;
    b.setAttribute("aria-expanded", String(!menu.hidden));
    return;
  }
  if (b.dataset.eraToggle) {
    const key = b.dataset.eraToggle;
    if (state.eraSelected.includes(key)) state.eraSelected = state.eraSelected.filter(id=>id!==key);
    else if (state.eraSelected.length < 5) state.eraSelected.push(key);
    else {toast("Compare up to five artists at a time.");return;}
    if (eraData) renderMusicalEras(eraData);
    return;
  }
  if (b.dataset.navDetail && b.dataset.navId) {
    showDetail(b.dataset.navDetail, b.dataset.navId, b.dataset.navGroup === "true");
    return;
  }
  if (b.dataset.releaseYear) {
    const year = Number(b.dataset.releaseYear);
    state.releaseYear = state.releaseYear === year ? null : year;
    load();
    return;
  }
  if (b.dataset.albumSort) {
    state.albumSort = b.dataset.albumSort;
    state.offset = 0;
    // Give immediate feedback even when the requested ranking has no
    // calculated estimates or its first uncached request takes a few seconds.
    document.querySelectorAll("[data-album-sort]").forEach(button => {
      button.setAttribute("aria-pressed", String(button.dataset.albumSort === state.albumSort));
    });
    let progress = $("#album-progress");
    if (state.albumSort === "estimated" && !progress) {
      progress = document.createElement("p");
      progress.id = "album-progress";
      progress.className = "method-note";
      progress.setAttribute("role", "status");
      progress.setAttribute("aria-live", "polite");
      b.closest(".segment").insertAdjacentElement("afterend", progress);
    }
    if (progress) progress.textContent = "Checking whether album estimates have been processed…";
    load();
    return;
  }
  if (b.dataset.groupKind) {
    state.groupKind=b.dataset.groupKind;
    state.groupTab="suggested";
    state.offset=0;state.q="";state.selected.clear();
    load();
    return;
  }
  if (b.dataset.groupTab) {
    state.groupTab = b.dataset.groupTab;
    state.offset = 0; state.q = ""; load(); return;
  }
  if (b.dataset.gigMarker) {
    const modal=b.closest(".detail-dialog");
    const rows=modal?.querySelectorAll("[data-gig-date]") || [];
    const match=[...rows].find(row=>row.dataset.gigDate===b.dataset.gigMarker);
    rows.forEach(row=>row.classList.toggle("selected",row===match));
    if (match) match.scrollIntoView({behavior:"smooth",block:"center"});
    else modal?.querySelector("#artist-live-section")?.scrollIntoView({behavior:"smooth",block:"center"});
    return;
  }
  if (b.dataset.chartZoom) {
    const scroller = b.closest(".panel").querySelector(".chart-scroll");
    const zoom = Number(scroller.dataset.zoom || 1);
    setChartZoom(scroller, b.dataset.chartZoom === "reset" ? 1 : zoom * (b.dataset.chartZoom === "in" ? 1.5 : 1 / 1.5));
    return;
  }
  if (b.dataset.candidateMerge || b.dataset.candidateLearn) {
    const learn = !!b.dataset.candidateLearn;
    const selected = [...b.closest(".review-card").querySelectorAll(".candidate-version:checked")];
    if (selected.length < 2) return;
    const name = b.closest(".review-card").querySelector(".candidate-name").value.trim();
    if (!name) { toast("Choose a combined name first."); return; }
    confirmAction(learn ? "Merge and remember this suffix?" : "Merge selected versions?",
      `${selected.map(v => `“${v.dataset.name}”`).join(", ")} will share a total under “${name}”. ` +
      (learn ? `Remember ${b.dataset.suffix} for ${b.dataset.artist} on future imports. Undo removes this rule.` : "Unselected versions keep their current grouping. You can undo this decision."),
      () => groupAction(learn ? "merge_learn" : "merge_versions", learn ? b.dataset.candidateLearn.split(",").map(Number) : selected.map(v => Number(v.value)), "", name));
    return;
  }
  if (b.dataset.candidateKey) {
    groupAction(b.dataset.candidateAction, [], b.dataset.candidateKey).catch(report); return;
  }
  if (b.dataset.view) {
    $("#more-nav").hidden = true;
    $("#nav-more").setAttribute("aria-expanded", "false");
    if (b.dataset.scopeKind) {
      state.view = b.dataset.view;
      state.filter = {kind:b.dataset.scopeKind, id:b.dataset.scopeId, name:b.dataset.scopeName};
      state.q = "";
      state.offset = 0;
      $("#detail-dialog").close();
      load();
    } else {
      changeView(b.dataset.view);
    }
    return;
  }
  if (b.dataset.browse) {
    state.view = b.dataset.browse;
    state.filter = b.dataset.entity ? {
      kind: b.dataset.entity, id: b.dataset.id, name: b.dataset.name,
    } : null;
    state.mode = b.dataset.mode;
    state.q = "";
    state.offset = 0;
    state.selected.clear();
    if (b.dataset.all === "true") state.period = "all";
    $("#detail-dialog").close();
    load();
    return;
  }
  if (b.dataset.showHistory) {
    state.view = "history";
    state.filter = {
      kind: b.dataset.showHistory,
      id: b.dataset.id,
      name: b.dataset.name,
    };
    state.mode = b.dataset.mode;
    state.q = "";
    state.offset = 0;
    if (b.dataset.all === "true") state.period = "all";
    $("#detail-dialog").close();
    load();
    return;
  }
  if (b.dataset.mode) {
    state.mode = b.dataset.mode;
    try { localStorage.setItem("listening-version-mode", state.mode); } catch (_) {}
    state.filter = null;
    state.offset = 0;
    load();
    return;
  }
  if (b.dataset.detail) {
    showDetail(
      b.dataset.detail,
      b.dataset.id,
      b.dataset.groupDetail === "true",
    );
    return;
  }
  if (b.dataset.chartStart) {
    state.view = "history";
    state.period = "custom";
    state.start = b.dataset.chartStart;
    state.end = b.dataset.chartEnd;
    state.q = "";
    state.offset = 0;
    if (b.dataset.historyMode) state.mode = b.dataset.historyMode;
    if (b.dataset.entity)
      state.filter = {
        kind: b.dataset.entity,
        id: b.dataset.id,
        name: b.dataset.name,
      };
    $("#detail-dialog").close();
    load();
    return;
  }
  if (b.dataset.page) {
    state.offset = Math.max(
      0,
      state.offset + (b.dataset.page === "next" ? 50 : -50),
    );
    load();
    return;
  }
  if (b.dataset.separate) {
    confirmAction(
      "Separate this version?",
      `“${b.dataset.name}” will get its own total. Future imports will respect this choice. You can undo the change in Settings.`,
      () => groupAction("separate", [Number(b.dataset.separate)]),
    );
    return;
  }
  if (b.id === "clear-filter") {
    state.filter = null;
    state.offset = 0;
    load();
  }
  if (b.id === "undo") groupAction("undo").catch(report);
  if (b.dataset.suggestArtistA && b.dataset.suggestArtistB) {
    const ids = [b.dataset.suggestArtistA, b.dataset.suggestArtistB];
    const name = b.dataset.suggestName;
    confirmAction("Merge these artist identities?",
      "This proposed match is not automatic. Only approve if they are the same artist. Matching songs and albums will combine; Undo restores the original identities.",
      () => groupAction("merge_artists", ids, null, name));
    return;
  }
  if (b.id === "merge-artists") {
    const entries = [...state.selected.entries()];
    const name = $("#artist-name").value.trim() || entries[0][1];
    confirmAction("Merge artist identities?",
      entries.map(e => "“" + e[1] + "”").join(", ") +
      " will be counted as one artist called “" + name + "”. Identical songs and albums will also combine. Undo restores the original grouping.",
      () => groupAction("merge_artists", entries.map(e => e[0]), null, name));
    return;
  }
  if (b.id === "merge") {
    const entries = [...state.selected.entries()];
    confirmAction(
      "Combine selected groups?",
      `${entries.map((e) => "“" + e[1] + "”").join(", ")} will be counted together under “${entries[0][1]}”. Future matching versions will join that group. Original scrobbles stay intact.`,
      () =>
        groupAction(
          "merge",
          entries.map((e) => Number(e[0])),
        ),
    );
  }
});
document.addEventListener("change", (event) => {
  if (event.target.id === "era-date") {
    state.eraAsOf = event.target.value;
    state.eraSelected = [];
    urlState("replace");
    loadMusicalEras(loadSerial);
    return;
  }
  if (event.target.classList.contains("candidate-name-choice")) {
    const select = event.target;
    const input = select.closest(".review-card").querySelector(".candidate-name");
    if (select.value === "custom") {
      input.dataset.edited = "true";
      input.focus(); input.select();
    } else {
      input.value = select.selectedOptions[0].dataset.name;
      delete input.dataset.edited;
      select.dataset.chosen = select.value;
    }
  }
  if (event.target.classList.contains("candidate-version")) {
    const card = event.target.closest(".review-card");
    const selected = card.querySelectorAll(".candidate-version:checked").length;
    const total = card.querySelectorAll(".candidate-version").length;
    const button = card.querySelector("[data-candidate-merge]");
    button.disabled = selected < 2;
    button.textContent = selected < 2 ? "Merge selected" : `Merge ${selected} selected`;
    updateCandidateName(card);
    const learn = card.querySelector("[data-candidate-learn]");
    if (learn) learn.disabled = selected !== total;
  }
  if (event.target.classList.contains("group-select")) {
    const el = event.target;
    if (el.checked) state.selected.set(el.dataset.id, el.dataset.name);
    else state.selected.delete(el.dataset.id);
    $("#selected-count").textContent = `${state.selected.size} selected`;
    const button = $("#merge") || $("#merge-artists");
    if (button) button.disabled = state.selected.size < 2;
  }
  if (event.target.id === "group-kind") {
    state.groupKind = event.target.value;
    state.offset = 0;
    state.q = "";
    state.selected.clear();
    load();
  }
});
function updateChartTooltip(target) {
  const bar=target?.closest?.(".bar-chart button[data-chart-start]");
  if(!bar)return;
  const tooltip=bar.closest(".panel")?.querySelector(".chart-tooltip");
  if(tooltip)tooltip.textContent=bar.dataset.periodLabel+", "+bar.dataset.periodPlays+" scrobbles. Select to explore plays.";
}
["pointerover","focusin","pointerdown"].forEach(eventName=>
  document.addEventListener(eventName,event=>updateChartTooltip(event.target)));
function closeMoreNavigation(restoreFocus = false) {
  const menu = $("#more-nav");
  if (menu.hidden) return;
  menu.hidden = true;
  $("#nav-more").setAttribute("aria-expanded","false");
  if (restoreFocus) $("#nav-more").focus();
}
document.addEventListener("keydown", event=>{
  if (event.key === "Escape" && !$("#more-nav").hidden) {
    event.preventDefault();
    closeMoreNavigation(true);
    return;
  }
  const row=event.target.closest("tr[data-row-detail]");
  if(row && (event.key==="Enter" || event.key===" ") && event.target===row){
    event.preventDefault(); showDetail(row.dataset.rowDetail,row.dataset.rowId);
  }
  const marker=event.target.closest("[data-gig-marker]");
  if(marker && (event.key==="Enter" || event.key===" ")){
    event.preventDefault(); marker.click();
  }
});
document.addEventListener("pointerdown", event => {
  if (!event.target.closest("#more-nav, #nav-more")) closeMoreNavigation();
});
document.addEventListener("input", (event) => {
  if (event.target.classList.contains("candidate-name")) {
    event.target.dataset.edited = "true";
    event.target.closest(".review-card").querySelector(".candidate-name-choice").value = "custom";
  }
  if (event.target.id !== "search") return;
  clearTimeout(searchTimer);
  const value = event.target.value;
  searchTimer = setTimeout(async () => {
    state.q = value;
    state.offset = 0;
    await load({historyMode:"replace"});
    const search = $("#search");
    if (search) {
      search.focus();
      search.setSelectionRange?.(value.length, value.length);
    }
  }, 300);
});
$("#source").onclick = () => {
  state.source = state.source === "vinyl" ? "all" : "vinyl";
  state.offset = 0;
  load();
};
$("#reset-filters").onclick = () => {
  state.period = "all";
  state.source = "all";
  state.start = state.end = state.q = "";
  state.filter = null;
  state.offset = 0;
  load();
};
$("#period").onchange = () => {
  state.period = $("#period").value;
  state.offset = 0;
  if (state.period === "custom") {
    $("#custom-dates").hidden = false;
    if (!state.start) {
      const today = new Date().toISOString().slice(0, 10);
      state.start = today;
      state.end = today;
      $("#start").value = today;
      $("#end").value = today;
    }
    return;
  }
  load();
};
$("#apply-dates").onclick = () => {
  state.start = $("#start").value;
  state.end = $("#end").value;
  state.offset = 0;
  load();
};
function closeDetail() {
  detailController?.abort();
  $("#detail-dialog").close();
  detailSerial++;
  if (history.state?.detail) {
    if (initiallyRestoredDetail) {
      initiallyRestoredDetail = false;
      history.replaceState({...history.state, detail:null}, "", detailUrl(null));
    } else history.back();
  }
}
$("#close-detail").onclick = closeDetail;
$("#detail-dialog").addEventListener("cancel", event => {event.preventDefault(); closeDetail();});
$("#detail-dialog").addEventListener("close", () => detailController?.abort());
$("#confirm-cancel").onclick = () => $("#confirm-dialog").close();
document.querySelectorAll("[data-theme-choice]").forEach(button=>{
  button.onclick=()=>{
    themeChoice=button.dataset.themeChoice;
    try {localStorage.setItem("listening-theme",themeChoice);}catch(_){}
    applyThemeChoice();
  };
});
matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change",()=>{
  if(themeChoice==="auto") applyThemeChoice();
});
$("#refresh").onclick = async () => {
  try {
    const response = await api("sync", {}, { method: "POST", body: "{}" });
    toast(response.message);
  } catch (e) {
    report(e);
  }
};
setInterval(async () => {
  if (document.hidden) return;
  try {
    const old = statusData;
    await fetchStatus();
    if (
      old &&
      (old.last_sync !== statusData.last_sync ||
        old.counts.plays !== statusData.counts.plays) &&
      !$("#detail-dialog").open &&
      document.activeElement?.id !== "search"
    )
      load();
  } catch (_) {}
}, 15000);
load().then(() => {
  if (!initialDetail) return;
  initiallyRestoredDetail = true;
  history.replaceState({listening:true, nav:navigationState(), detail:initialDetail}, "", detailUrl(initialDetail));
  showDetail(initialDetail.kind, initialDetail.id, initialDetail.groupMode, true);
});

if ($("#logout")) $("#logout").onclick = async () => {
  try {
    await api("logout", {}, { method: "POST", body: "{}" });
    location.assign(new URL("login", document.baseURI));
  } catch (error) { report(error); }
};

let modalScrollY = 0;
function lockModalBackground() {
  const open = !!document.querySelector("dialog[open]");
  if (open && !document.body.classList.contains("modal-open")) {
    modalScrollY = window.scrollY;
    document.body.style.top = `-${modalScrollY}px`;
    document.body.classList.add("modal-open");
  } else if (!open && document.body.classList.contains("modal-open")) {
    document.body.classList.remove("modal-open");
    document.body.style.top = "";
    window.scrollTo(0, modalScrollY);
  }
}
for (const dialog of document.querySelectorAll("dialog")) {
  new MutationObserver(lockModalBackground).observe(dialog, { attributes: true, attributeFilter: ["open"] });
  dialog.addEventListener("close", lockModalBackground);
}

const palettes=["violet","ocean","forest","rose","amber"];
try {
  const selected=localStorage.getItem("listening-palette");
  document.documentElement.dataset.palette=palettes.includes(selected)?selected:"violet";
} catch (_) { document.documentElement.dataset.palette="violet"; }
function selectPalette(palette) {
  if(!palettes.includes(palette))return;
  document.documentElement.dataset.palette=palette;
  try {localStorage.setItem("listening-palette",palette);}catch(_){}
  document.querySelectorAll("[data-palette-choice]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.paletteChoice===palette)));
  updateThemeColour();
}
document.querySelectorAll("[data-palette-choice]").forEach(b=>{
  b.onclick=()=>selectPalette(b.dataset.paletteChoice);
});
selectPalette(document.documentElement.dataset.palette);
if (window.top === window && "serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register(new URL("sw.js", document.baseURI)).catch(() => {});
}

function updateThemeColour() {
  $("meta[name=theme-color]").content = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
}
updateThemeColour();
let installPrompt;
window.addEventListener("beforeinstallprompt", event => {
  if (window.top !== window) return;
  event.preventDefault(); installPrompt = event;
  $("#install-app").hidden = false;
});
$("#install-app").onclick = async () => {
  if (!installPrompt) return;
  await installPrompt.prompt();
  const choice = await installPrompt.userChoice;
  $("#install-app").hidden = true;
  installPrompt = null;
};
window.addEventListener("appinstalled", () => { $("#install-app").hidden = true; installPrompt = null; });

// Zoom around the gesture's midpoint so the same part of the timeline stays
// under the fingers. One-finger scrolling remains native to the browser.
function setChartZoom(scroller, requested, anchor = scroller.clientWidth / 2, contentPoint = null) {
  const chart = scroller.querySelector(".bar-chart");
  const oldWidth = chart.getBoundingClientRect().width;
  const point = contentPoint ?? (scroller.scrollLeft + anchor) / oldWidth;
  const zoom = Math.max(1, Math.min(8, requested));
  scroller.dataset.zoom = zoom;
  chart.style.setProperty("--zoom", zoom);
  scroller.scrollLeft = point * chart.getBoundingClientRect().width - anchor;
  const tools = scroller.closest(".panel").querySelector(".chart-zoom-buttons");
  if (tools) {
    tools.querySelector('[data-chart-zoom="out"]').disabled = zoom <= 1;
    tools.querySelector('[data-chart-zoom="in"]').disabled = zoom >= 8;
  }
}
const chartGestures = new WeakMap();
function touchGeometry(event, scroller) {
  const [a, b] = event.touches;
  return {
    distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    anchor: (a.clientX + b.clientX) / 2 - scroller.getBoundingClientRect().left,
  };
}
document.addEventListener("touchstart", event => {
  const scroller = event.target.closest(".chart-scroll");
  if (!scroller || event.touches.length !== 2) return;
  const geometry = touchGeometry(event, scroller);
  const width = scroller.querySelector(".bar-chart").getBoundingClientRect().width;
  chartGestures.set(scroller, {
    distance: Math.max(1, geometry.distance),
    zoom: Number(scroller.dataset.zoom || 1),
    point: (scroller.scrollLeft + geometry.anchor) / width,
  });
  scroller.dataset.gestureUntil = "Infinity";
  if (event.cancelable) event.preventDefault();
}, { passive: false });
document.addEventListener("touchmove", event => {
  const scroller = event.target.closest(".chart-scroll");
  const gesture = scroller && chartGestures.get(scroller);
  if (!gesture || event.touches.length !== 2) return;
  const geometry = touchGeometry(event, scroller);
  setChartZoom(scroller, gesture.zoom * geometry.distance / gesture.distance, geometry.anchor, gesture.point);
  if (event.cancelable) event.preventDefault();
}, { passive: false });
function endChartGesture(event) {
  const scroller = event.target.closest(".chart-scroll");
  if (scroller && chartGestures.has(scroller) && event.touches.length < 2) {
    chartGestures.delete(scroller);
    scroller.dataset.gestureUntil = String(Date.now() + 400);
  }
}
document.addEventListener("touchend", endChartGesture);
document.addEventListener("touchcancel", endChartGesture);
// Touch scrolling/pinching must not open a bar as a synthetic tap afterwards.
document.addEventListener("click", event => {
  const scroller = event.target.closest(".chart-scroll");
  if (scroller && Number(scroller.dataset.gestureUntil || 0) > Date.now()) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);
