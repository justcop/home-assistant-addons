'use strict';
const content = document.querySelector('#content');
const modal = document.querySelector('#modal');
const modalContent = document.querySelector('#modal-content');
let offlineReadOnly=false, offlineSaving=false;
let statusInfo = {}, shelfView = 'artists', searchKind = 'all', currentAlbum = null, routeGeneration = 0, toastTimer, artworkRevision = 0, releasePicker = null, settingsDirty = false;
const loadedAssets = document.documentElement.dataset.assetVersion;
let workerRegistration, pendingChanges = 0, renderedHash = '';
const busyButtons=new WeakSet();
let lastfmRows=[], lastfmSelected=new Set(), lastfmPeriod='overall', lastfmFilter='', lastfmPollHandle=null;
function noticeUpdate(build){
  if(build?.asset_version && build.asset_version!==loadedAssets)document.querySelector('#app-update').hidden=false;
}
function accountChanged(info){return !!statusInfo.account && (!info.authenticated||info.account?.id!==statusInfo.account.id);}
async function checkForUpdates(){
  if(document.hidden)return;
  try{const response=await fetch(new URL('api/status',document.baseURI),{credentials:'same-origin',cache:'no-store'});if(response.ok){const info=await response.json();noticeUpdate(info.build);if(accountChanged(info)){await clearArtworkCaches();window.location.reload();}}}catch{}
  workerRegistration?.update().catch(()=>{});
}
function unsavedChanges(){
  return settingsDirty || modal.open || [...document.querySelectorAll('form input, form textarea, form select')].some(field=>{
    if(field.type==='checkbox'||field.type==='radio')return field.checked!==field.defaultChecked;
    if(field.tagName==='SELECT')return field.selectedIndex!==Math.max(0,[...field.options].findIndex(option=>option.defaultSelected));
    return field.value!==field.defaultValue;
  });
}
document.querySelector('#reload-update').addEventListener('click',()=>{
  if(pendingChanges){toast('Wait for the current action to finish before reloading.');return;}
  if(unsavedChanges()&&!window.confirm('Reloading will discard unsaved edits or close the open dialog. Reload now?'))return;
  window.location.reload();
});
window.addEventListener('focus',checkForUpdates);
document.addEventListener('visibilitychange',checkForUpdates);
setInterval(checkForUpdates,15000);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const id = value => encodeURIComponent(value);
const year = album => escapeHtml(album.release_date?.slice(0,4) || 'Date unknown');
const artistNames = album => escapeHtml((album.artists || []).map(a => a.name).join(', '));
const duration = ms => ms ? `${Math.floor(ms/60000)}:${String(Math.floor(ms%60000/1000)).padStart(2,'0')}` : '';
const loading = message => `<div class="loading">${escapeHtml(message)}</div>`;
function toast(message) {const el=document.querySelector('#toast');el.textContent=message;el.classList.add('visible');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('visible'),6500);}
function toastWithUndo(message, restore){
  toast(message);
  const node=document.querySelector('#toast');
  const button=document.createElement('button');
  button.type='button';button.className='toast-undo';button.textContent='Undo';
  node.append(' ',button);
  button.addEventListener('click',async()=>{
    button.disabled=true;
    try{await restore();await route();toast('Restored to your Listening Pile.');}
    catch(error){showError(error.message);}
  });
}
function showError(message){
  if(!modal.open){toast(message);return;}
  let alert=modalContent.querySelector('#modal-alert');
  if(!alert){
    alert=document.createElement('div');alert.id='modal-alert';alert.className='modal-alert';
    alert.setAttribute('role','alert');alert.setAttribute('aria-live','assertive');alert.tabIndex=-1;
    modalContent.prepend(alert);
  }
  alert.textContent=message;
  alert.focus({preventScroll:true});
}
async function api(path, method='GET', body={}) {
  const options = {method,credentials:'same-origin',cache:'no-store',headers:{}};
  if(statusInfo.account && !['login','status'].includes(path))options.headers['X-AudioShelf-Account']=statusInfo.account.id;
  if(method!=='GET'){Object.assign(options.headers,{'Content-Type':'application/json','X-AudioShelf-Request':'1'});options.body=JSON.stringify(body);}
  let response;
  if(method!=='GET')pendingChanges++;
  if(offlineReadOnly && method!=='GET'){pendingChanges--;throw new Error('Offline shelf is read-only. Reconnect to make changes or play music.');}
  try {
    try {response=await fetch(new URL('api/'+path,document.baseURI),options);}
    catch {
      response=method==='GET'?await offlineResponse(path):null;
      if(!response)throw new Error('AudioShelf is offline. Connect to the server or open a previously saved shelf page.');
    }
    if(response.status>=500&&method==='GET'){
      const saved=await offlineResponse(path);if(saved)response=saved;
    }
  }finally{if(method!=='GET')pendingChanges--;}
  if(!response.ok){const error=await response.json().catch(()=>({error:'The request failed.'}));const failure=new Error(error.error);failure.status=response.status;if(error.error?.startsWith('The active account changed.'))window.location.reload();throw failure;}
  if(response.headers.get('Content-Type')?.includes('application/json')) {
    const result=await response.json();
    if(path==='status'){
      offlineReadOnly=!!result.offline_snapshot;
      if(!offlineReadOnly){
        const previous=offlineAccount();
        if(previous&&previous!==result.account?.id)await clearOfflineShelf();
      }
      noticeUpdate(result.build);
    }
    return result;
  }
  return response;
}

/* Explicit, read-only offline shelf snapshot, shared by PWA and native WebView.
 * Store only the current account's shelf/album/artist details. Never cache
 * credentials, Spotify API responses, searches, diagnostics, or mutations. */
const OFFLINE_PREFIX='audioshelf-offline-shelf-v1-';
const OFFLINE_REVISION_PREFIX='audioshelf-offline-revision:';
function offlineEligible(path){return path==='status'||path==='shelf'||
  /^artists\/[0-9a-f-]{36}$/.test(path)||/^albums\/[0-9a-f-]{36}$/.test(path);}
function offlineAccount(){try{return localStorage.getItem('audioshelf-offline-account');}catch{return null;}}
function offlineRevisionKey(account){return OFFLINE_REVISION_PREFIX+account;}
function offlineCacheName(account){
  let revision;
  try{revision=localStorage.getItem(offlineRevisionKey(account));}catch{}
  return OFFLINE_PREFIX+account+(revision&&/^[a-f0-9]{32}$/.test(revision)?'-'+revision:'');
}
function offlineKey(path){return new URL('api/'+path,document.baseURI).href;}
async function offlineResponse(path){
  const account=offlineAccount();
  if(!account || !offlineEligible(path) || typeof caches==='undefined')return null;
  const response=await (await caches.open(offlineCacheName(account))).match(offlineKey(path));
  if(!response)return null;
  offlineReadOnly=true;
  return response;
}
async function clearOfflineShelf(keepCache=null){
  if(typeof caches!=='undefined')
    await Promise.all((await caches.keys()).filter(name=>name.startsWith(OFFLINE_PREFIX)&&
      name!==keepCache).map(name=>caches.delete(name)));
  if(!keepCache){
    try{
      const account=offlineAccount();
      if(account)localStorage.removeItem(offlineRevisionKey(account));
      localStorage.removeItem('audioshelf-offline-account');
    }catch{}
  }
}
async function saveOfflineShelf(){
  if(offlineSaving)return;
  if(offlineReadOnly||!statusInfo.authenticated)throw new Error('Connect to AudioShelf before saving your offline shelf.');
  if(typeof caches==='undefined'||!crypto?.randomUUID)throw new Error('Offline storage is not supported on this device.');
  offlineSaving=true;
  const account=statusInfo.account.id,revision=crypto.randomUUID().replace(/-/g,'');
  const staged=OFFLINE_PREFIX+account+'-'+revision,revisionKey=offlineRevisionKey(account);
  const oldAccount=offlineAccount(),oldRevision=localStorage.getItem(revisionKey);
  const line=document.querySelector('#offline-shelf-status');
  const setProgress=text=>{if(line?.isConnected)line.textContent=text;};
  let published=false;
  try{
    const shelf=await api('shelf'),cache=await caches.open(staged);
    // Store only display metadata: never persist future server/session fields.
    const status={authenticated:true,offline_snapshot:true,
      account:{id:account,username:statusInfo.account.username},
      role:statusInfo.role,interface:statusInfo.interface,shelf_style:statusInfo.shelf_style,
      theme:statusInfo.theme,themes:statusInfo.themes,release_filters:statusInfo.release_filters,
      show_skip_controls:false,spotify_connected:false,spotify_configured:false,
      preferred_device:null,build:statusInfo.build};
    const put=async(path,data)=>cache.put(offlineKey(path),
      new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}}));
    await put('shelf',shelf);
    const tasks=[...new Set(shelf.artists.map(a=>'artists/'+a.id)),
                 ...new Set(shelf.albums.map(a=>'albums/'+a.id))];
    let cursor=0,done=0,interrupted=false;
    const outcomes=await Promise.allSettled(Array.from({length:Math.min(4,tasks.length)},async()=>{
      while(cursor<tasks.length&&!interrupted){
        if(statusInfo.account?.id!==account){interrupted=true;throw new Error('Account changed while saving offline data.');}
        const path=tasks[cursor++];
        try{await put(path,await api(path));}
        catch(error){interrupted=true;throw new Error('Offline save interrupted at '+path+': '+error.message);}
        setProgress('Saving album details: '+(++done)+' of '+tasks.length+'…');
      }
    }));
    const failure=outcomes.find(result=>result.status==='rejected');
    if(failure)throw failure.reason;
    // Only activate a fully downloaded revision; failed saves leave old data untouched.
    await put('status',status);
    try{
      localStorage.setItem(revisionKey,revision);
      localStorage.setItem('audioshelf-offline-account',account);
      published=true;
    }catch{
      if(oldRevision)localStorage.setItem(revisionKey,oldRevision);
      else localStorage.removeItem(revisionKey);
      if(oldAccount)localStorage.setItem('audioshelf-offline-account',oldAccount);
      else localStorage.removeItem('audioshelf-offline-account');
      throw new Error('Browser storage could not activate the downloaded shelf.');
    }
    await clearOfflineShelf(staged);
    if(oldAccount&&oldAccount!==account){
      try{localStorage.removeItem(offlineRevisionKey(oldAccount));}catch{}
    }
    setProgress('Saved '+shelf.albums.length+' albums and '+shelf.artists.length+' artists for offline browsing.');
    if(navigator.serviceWorker?.controller){
      setProgress('Album details saved. Downloading cover thumbnails…');
      try{await preloadShelfArtwork();setProgress('Offline shelf and covers saved.');}
      catch{setProgress('Offline shelf saved; some covers were unavailable.');}
    }
    toast('Your shelf is saved for offline browsing on this device.');
  }catch(error){
    if(!published)await caches.delete(staged).catch(()=>{});
    throw error;
  }finally{offlineSaving=false;}
}
function offlineShelfSection(){
  return '<section class="settings-block"><h2>Offline shelf</h2>'+
    '<p>Save a read-only snapshot of your collected albums, artist pages and tracklists to browse without the server. Playback and record-store searches still need a connection. Album covers use the existing device artwork cache.</p>'+
    '<p id="offline-shelf-status" role="status">Offline data remains on this device until cleared or the account changes. Anyone with access to this unlocked device may see the saved collection.</p>'+
    '<div class="actions"><button class="secondary" data-action="offline-save">Save my shelf offline</button>'+
    '<button class="quiet" data-action="offline-clear">Clear offline shelf</button></div></section>';
}
function nativeAudioShelf(){return typeof window!=='undefined'&&
  !!window.AudioShelfAndroid?.postMessage;}
if(nativeAudioShelf())document.documentElement.classList.add('native-android');
function nativeWake(request){
  if(!nativeAudioShelf()||!request?.job||!request?.helperToken||
      !statusInfo.spotify_client_id||statusInfo.preferred_device?.type!=='Smartphone')return false;
  window.AudioShelfAndroid.postMessage(JSON.stringify({type:'wake',
    client_id:statusInfo.spotify_client_id,account_id:statusInfo.account.id,
    job_id:request.job,helper_token:request.helperToken}));
  return true;
}

/* Local, account-partitioned PWA cache. Separate from the server cache. */
const ARTWORK_CACHE_PREFIX='audioshelf-artwork-v1-';
let artworkCacheAccountSynced=undefined,artworkPreloadBusy=false;
function artworkCacheSupported(){
  return 'caches' in window && 'serviceWorker' in navigator && !document.baseURI.includes('/hassio_ingress/');
}
function artworkCacheName(account=statusInfo.account?.id){return ARTWORK_CACHE_PREFIX+(account||'owner');}
async function clearArtworkCaches(keepAccount=null){
  if(!('caches' in window))return;
  await Promise.all((await caches.keys()).filter(key=>key.startsWith(ARTWORK_CACHE_PREFIX)&&
    (!keepAccount||key!==artworkCacheName(keepAccount))).map(key=>caches.delete(key)));
}
async function syncArtworkCacheAccount(account){
  if(artworkCacheAccountSynced===account)return;
  artworkCacheAccountSynced=account;await clearArtworkCaches(account);
}
async function invalidateCachedCover(albumId){
  if(!artworkCacheSupported())return;
  const cache=await caches.open(artworkCacheName());
  for(const request of await cache.keys()){
    if(new URL(request.url).pathname.includes('/api/albums/'+encodeURIComponent(albumId)+'/artwork'))
      await cache.delete(request);
  }
}
const artworkSizeLabel=bytes=>bytes<1024?bytes+' B':bytes<1024*1024?(bytes/1024).toFixed(1)+' KB':(bytes/(1024*1024)).toFixed(1)+' MB';
async function artworkCacheStats(){
  const cache=await caches.open(artworkCacheName()),keys=await cache.keys();
  let bytes=0;const ids=new Set();
  for(const key of keys){
    const response=await cache.match(key);if(!response)continue;
    bytes+=(await response.blob()).size;
    const match=new URL(key.url).pathname.match(/\/api\/albums\/([0-9a-f-]{36})\/artwork$/i);
    if(match)ids.add(match[1]);
  }
  return {bytes,files:keys.length,albums:ids.size};
}
async function refreshArtworkCacheSettings(){
  const line=document.querySelector('#artwork-cache-stats');
  if(!line||!artworkCacheSupported())return;
  const account=statusInfo.account?.id;
  try{
    const stats=await artworkCacheStats();
    const persistent=await navigator.storage?.persisted?.().catch(()=>false);
    if(!line.isConnected||statusInfo.account?.id!==account)return;
    line.textContent=`${stats.albums} album${stats.albums===1?'':'s'} · ${stats.files} thumbnail${stats.files===1?'':'s'} · ${artworkSizeLabel(stats.bytes)} stored on this device${persistent?' · Persistent storage enabled':''}.`;
  }catch{if(line.isConnected)line.textContent='Browser cache storage is unavailable.';}
}
let artworkRefreshPolling=false, artworkRefreshSeenJob=null;
function serverArtworkSection(){
  return '<section class="settings-block"><h2>Rebuild album artwork</h2><p>Prefer digital fronts and find back covers from other pressings of the same album. Re-download both in the background without replacing uploaded or individually selected covers.</p><p id="server-artwork-status" role="status" aria-live="polite">Checking artwork status…</p><button class="secondary" data-action="artwork-server-refresh">Rebuild all album covers</button></section>';
}
async function pollServerArtworkRefresh(){
  const line=document.querySelector('#server-artwork-status');
  if(!line||artworkRefreshPolling)return;
  artworkRefreshPolling=true;
  const account=statusInfo.account?.id;
  let running=false;
  try{
    const {job}=await api('artwork/refresh');
    if(!line.isConnected||account!==statusInfo.account?.id)return;
    running=job?.state==='running';
    line.textContent=job?`Server: ${job.processed}/${job.total} albums · ${job.fronts} fronts · ${job.backs} backs saved · ${job.missing_backs} unavailable backs · ${job.failed} errors · ${job.state}`:'No rebuild started yet.';
    const button=document.querySelector('[data-action="artwork-server-refresh"]');
    if(button)button.disabled=running||statusInfo.role!=='owner';
    if(job && !running && job.state==='complete' && artworkRefreshSeenJob!==job.id){
      artworkRefreshSeenJob=job.id;
      artworkRevision=Date.now();
      if(artworkCacheSupported())await caches.delete(artworkCacheName());
      refreshArtworkCacheSettings();
    }
  }catch(error){if(line.isConnected)line.textContent='Could not check server artwork: '+error.message;}
  finally{
    artworkRefreshPolling=false;
    if(running&&line.isConnected&&location.hash==='#settings')
      setTimeout(pollServerArtworkRefresh,1500);
  }
}
async function beginServerArtworkRefresh(){
  if(!confirm('Re-download front and back artwork for every album on your shelf? This can take a while. Uploaded covers and manually selected editions will be preserved.'))return;
  await api('artwork/refresh','POST',{});
  artworkRefreshSeenJob=null;
  pollServerArtworkRefresh();
  toast('Artwork rebuild started. You can leave Settings while it continues.');
}
function artworkCacheSection(){
  if(!artworkCacheSupported())return '<section class="settings-block"><h2>Offline artwork</h2><p>Local artwork caching is available through the standalone HTTPS PWA. Home Assistant ingress uses the server-side artwork cache.</p></section>';
  return '<section class="settings-block"><h2>Offline artwork</h2><p>Your collected albums’ front and back covers are saved on this device while browsing and survive ordinary app updates. Covers changed on another device are rechecked periodically.</p><p id="artwork-cache-stats" role="status" aria-live="polite">Checking local artwork…</p><div class="actions"><button class="secondary" data-action="artwork-cache-preload">Save my shelf’s artwork</button><button class="secondary" data-action="artwork-cache-refresh">Refresh cache size</button><button class="quiet" data-action="artwork-cache-clear">Clear downloaded artwork</button></div><p class="muted">Preloading saves available front and back covers at 320px with limited parallel downloads. The browser may reclaim local storage. This does not download Spotify tracks or enable offline catalogue searches.</p></section>';
}
async function preloadShelfArtwork(){
  if(artworkPreloadBusy)return;
  if(!navigator.serviceWorker.controller)throw new Error('The artwork cache is starting. Reload AudioShelf and try again.');
  artworkPreloadBusy=true;
  const account=statusInfo.account?.id,origin=location.origin,line=document.querySelector('#artwork-cache-stats');
  try{
    const shelf=await api('shelf');
    const albumIds=shelf.albums.map(album=>album.id);
    await navigator.storage?.persist?.().catch(()=>false);
    let index=0,done=0,failed=0;
    async function next(){
      while(index<albumIds.length){
        if(statusInfo.account?.id!==account)throw new Error('Account changed; artwork download stopped.');
        const albumId=albumIds[index++];
        for(const candidate of [coverUrl(albumId,320),backCoverUrl(albumId,320)]){
          const url=new URL(candidate,document.baseURI);
          if(url.origin!==origin)throw new Error('Unexpected artwork address.');
          try{
            const response=await fetch(url,{credentials:'same-origin'});
            if(!response.ok && !(url.pathname.endsWith('/back')&&response.status===404))failed++;
            else if(response.ok)await response.blob();
          }catch{failed++;}
        }
        done++;
        if(line?.isConnected)line.textContent=`Caching artwork: ${done} of ${albumIds.length} albums${failed?' · '+failed+' unavailable':''}…`;
      }
    }
    await Promise.all(Array.from({length:Math.min(3,albumIds.length)},()=>next()));
    await refreshArtworkCacheSettings();
    toast(failed?`Cached available covers; ${failed} unavailable.`:`Shelf artwork ready on this device (${done} albums).`);
  }finally{artworkPreloadBusy=false;}
}

function coverUrl(albumId,size){return `api/albums/${id(albumId)}/artwork?size=${size}&v=${artworkRevision}&account=${id(statusInfo.account?.id||'owner')}`;}
function backCoverUrl(albumId,size){return `api/albums/${id(albumId)}/artwork/back?size=${size}&v=${artworkRevision}&account=${id(statusInfo.account?.id||'owner')}`;}

function albumArtwork(album){
  const title=escapeHtml(album.title);
  return `<button type="button" class="album-flip" data-action="flip-artwork" data-album="${id(album.id)}" data-side="front" aria-pressed="false" aria-label="Back cover of ${title}" title="Tap to turn over this sleeve"><span class="album-flip-inner"><span class="album-flip-face album-flip-front"><img class="cover" src="${coverUrl(album.id,640)}" alt="${title} front cover" fetchpriority="high">${album.on_loan?loanStickerArt(album,'album-face-sticker loan-face-sticker'):''}</span><span class="album-flip-face album-flip-back"><img class="cover" alt="${title} back cover"></span></span></button>`;
}
function loadAlbumBackCover(button){
  if(button.dataset.side==='back'){
    button.classList.remove('is-flipped');
    button.dataset.side='front';
    button.setAttribute('aria-pressed','false');
    button.setAttribute('aria-label','Back cover of '+(currentAlbum?.title||'album'));button.title='Tap to turn over this sleeve';
    return Promise.resolve();
  }
  const flip=()=>{
    if(!button.isConnected||currentAlbum?.id!==button.dataset.album)return;
    button.classList.add('is-flipped');
    button.dataset.side='back';
    button.setAttribute('aria-pressed','true');
    button.setAttribute('aria-label','Front cover of '+(currentAlbum?.title||'album'));button.title='Tap to turn back to the front cover';
  };
  if(button.dataset.loaded==='true'){flip();return Promise.resolve();}
  button.setAttribute('aria-label','Finding back cover…');
  const image=button.querySelector('.album-flip-back img');
  return new Promise(resolve=>{
    let settled=false;
    const finish=(success)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timeout);
      image.onload=null;
      image.onerror=null;
      if(success){
        button.dataset.loaded='true';
        flip();
      }else{
        image.removeAttribute('src');
        if(button.isConnected){
          button.setAttribute('aria-label','Back cover of '+(currentAlbum?.title||'album'));button.title='Tap to turn over this sleeve';
          toast('No back cover available for this edition, or it could not be loaded.');
        }
      }
      resolve();
    };
    const timeout=setTimeout(()=>finish(false),20000);
    image.onload=()=>finish(true);
    image.onerror=()=>finish(false);
    image.src=backCoverUrl(button.dataset.album,640);
  });
}
/* Browsers may request every cover in a large horizontally scrolling shelf
   at once. A bounded, visibility-driven queue keeps missing artwork fetches
   from exhausting Waitress while other requests (navigation/playback) run. */
const COVER_REQUEST_LIMIT=3;
let coverRequestsActive=0;
const coverRequestQueue=[];
function pumpCoverRequests(){
  while(coverRequestsActive<COVER_REQUEST_LIMIT&&coverRequestQueue.length){
    const image=coverRequestQueue.shift();
    if(!image.isConnected||!image.dataset.coverSrc)continue;
    coverRequestsActive++;
    const source=image.dataset.coverSrc;
    const sources=image.dataset.coverSrcset||'';
    delete image.dataset.coverSrc;
    delete image.dataset.coverSrcset;
    let finished=false;
    const settle=()=>{
      if(finished)return;
      finished=true;
      image.removeEventListener('load',settle);
      image.removeEventListener('error',failed);
      coverRequestsActive--;
      pumpCoverRequests();
    };
    const failed=()=>{
      // A brief 503 while all background artwork download slots are busy
      // should not permanently blank a sleeve. Requeue at most twice.
      const attempts=Number(image.dataset.coverRetries||0);
      settle();
      if(attempts>=2||!image.isConnected)return;
      image.dataset.coverRetries=String(attempts+1);
      setTimeout(()=>{
        if(!image.isConnected)return;
        image.removeAttribute('src');
        image.removeAttribute('srcset');
        image.dataset.coverSrc=source;
        image.dataset.coverSrcset=sources;
        watchCover(image);
      },5000*(attempts+1));
    };
    image.addEventListener('load',settle,{once:true});
    image.addEventListener('error',failed,{once:true});
    // Once our bounded queue admits an image it must actually fetch.
    // Leaving loading=lazy can strand a request slot indefinitely when a
    // horizontal record rack clips the image outside the browser's viewport.
    image.loading='eager';
    // Retain responsive srcset and service-worker caching.
    if(sources)image.srcset=sources;
    image.src=source;
  }
}
function enqueueCover(image){
  if(!image.dataset.coverSrc||image.dataset.coverQueued)return;
  image.dataset.coverQueued='1';
  coverRequestQueue.push(image);
  pumpCoverRequests();
}
const coverViewportObserver=typeof IntersectionObserver==='undefined'?null:
  new IntersectionObserver(entries=>{
    for(const entry of entries)if(entry.isIntersecting){
      coverViewportObserver.unobserve(entry.target);
      enqueueCover(entry.target);
    }
  },{rootMargin:'250px'});
function watchCover(image){
  delete image.dataset.coverQueued;
  if(coverViewportObserver)coverViewportObserver.observe(image);
  else enqueueCover(image);
}
function observeNewCovers(node){
  if(node.nodeType!==1)return;
  if(node.matches?.('img[data-cover-src]'))watchCover(node);
  node.querySelectorAll?.('img[data-cover-src]').forEach(watchCover);
}
new MutationObserver(records=>{
  for(const record of records)for(const node of record.addedNodes)observeNewCovers(node);
}).observe(content,{childList:true,subtree:true});

// The source photos are preserved as PNG masters. Four pre-sized PNG exports
// cover phone cards, record racks and album-detail sleeves at HiDPI density.
// CSS determines physical proportions; srcset selects an appropriate pixel count.
const STICKER_WIDTHS=[96,160,256,384];
function paperSticker(kind,classes,alt){
  if(kind!=='loan'&&kind!=='spotify_attention')return '';
  const detail=classes.includes('album-face-sticker');
  const sizes=detail?'(max-width:700px) 34vw, 180px':
    '(max-width:700px) 84px, (max-width:1100px) 112px, 140px';
  const base='static/stickers/'+kind+'-';
  return '<img class="paper-sticker '+classes+'" src="'+base+'256.png" '+
    'srcset="'+STICKER_WIDTHS.map(w=>base+w+'.png '+w+'w').join(', ')+'" '+
    'sizes="'+sizes+'" alt="'+escapeHtml(alt)+'" loading="'+(detail?'eager':'lazy')+'" '+
    'decoding="async" draggable="false">';
}
function loanStickerArt(album,classes='loan-sticker'){
  return paperSticker('loan',classes,'On loan');
}

function cover(album,large=false,loanSticker=false){return `<a class="cover-wrap" href="#album/${id(album.id)}" aria-label="Open ${escapeHtml(album.title)}"><img class="cover" data-cover-src="${coverUrl(album.id,large?640:320)}" data-cover-srcset="${[128,320,640].map(size=>`${coverUrl(album.id,size)} ${size}w`).join(', ')}" sizes="${large?'(max-width: 700px) 85vw, 480px':'(max-width: 700px) 44vw, 260px'}" decoding="async" alt="${escapeHtml(album.title)} album cover" ${large?'fetchpriority="high"':'loading="lazy"'}>${loanSticker?loanStickerArt(album):''}</a>`;}

function spotifyReviewMessage(status){
  const count=status?.failures||0, job=status?.job;
  if(count)return '<div class="matching-alert"><strong>'+count+' '+(count===1?'album needs':'albums need')+
    ' a Spotify match.</strong> <a href="#review">Fix unmatched albums ↗</a></div>';
  if(job?.state==='running')return 'Matching Spotify recordings in the background ('+
    (job.processed||0)+'/'+(job.total||0)+'). You can keep browsing.';
  return '';
}
async function refreshShelfReviewNotice(){
  const shelfNode=document.querySelector('#shelf-match-notice');
  const pileNode=document.querySelector('.pile-match-notice');
  const node=shelfNode||pileNode;
  if(!node||document.hidden||offlineReadOnly||statusInfo.role!=='owner')return;
  try{
    const data=await api(shelfNode?'shelf':'listening-pile');
    if(node.isConnected)node.innerHTML=spotifyReviewMessage(data.match_status);
  }catch{}
}
setInterval(refreshShelfReviewNotice,12000);
function sortArtistsByName(artists){
  return [...artists].sort((a,b)=>String(a.name||'').localeCompare(String(b.name||''),undefined,{sensitivity:'base'})||
                                  String(a.id||'').localeCompare(String(b.id||'')));
}
function cards(albums,room='store'){
  if(isVinyl())return vinylCards(albums,room);
  return `<div class="album-grid">${albums.map(a=>`<article class="album-card">${cover(a,false,a.on_loan&&(room==='listening'||room==='store'))}${a.match_state==='needs_attention'&&room!=='store'?'<a class="match-needed-label" href="#review" aria-label="Needs attention: fix Spotify match">'+paperSticker('spotify_attention','sticker-art','')+'</a>':''}<a class="album-title" href="#album/${id(a.id)}">${escapeHtml(a.title)}</a><div class="album-meta">${artistNames(a)}<br>${year(a)}</div>${a.on_shelf?'':a.on_loan?'<span class="record-status-text">On loan</span>':`<div class="album-choice-actions"><button class="card-action" data-action="add" data-id="${escapeHtml(a.id)}">+ Add to shelf</button><button class="card-action" data-action="borrow" data-id="${escapeHtml(a.id)}">Borrow</button></div>`}${room==='listening'?pileCardMenu(a):''}</article>`).join('')}</div>`;
}
function pileCardMenu(album){
  const key=escapeHtml(album.id);
  const buttons=album.on_loan?
    '<button data-action="pile-keep" data-id="'+key+'">Keep on my shelf</button><button data-action="pile-return" data-id="'+key+'">Return loan</button>':
    '<button data-action="pile-remove-card" data-id="'+key+'">Remove from Listening Pile</button>';
  return '<div class="pile-card-menu"><button class="quiet pile-menu-trigger" data-action="pile-menu" aria-expanded="false" aria-label="Options for '+escapeHtml(album.title)+'">⋯ Options</button><div class="pile-card-options" hidden>'+buttons+'</div></div>';
}
function classicSearchResults(results){
  const artists=results?.artists||[], albums=results?.albums||[];
  if(!artists.length&&!albums.length)return '<p class="muted">No artists or studio albums found. Try a different spelling.</p>';
  return (artists.length?'<h2>Artists</h2><div class="search-artists">'+artists.map(a=>'<a class="search-result" href="#artist/'+id(a.id)+'/store"><strong>'+escapeHtml(a.name)+'</strong><small>'+escapeHtml([a.disambiguation,a.country,a.type].filter(Boolean).join(' · '))+' ↗</small></a>').join('')+'</div>':'')+
    (albums.length?'<h2>Albums</h2>'+cards(albums,'store'):'');
}
function albumMembershipActions(album){
  if(album.on_loan)return '<button class="secondary" data-action="keep">Add to shelf</button><button class="quiet" data-action="return">Return loan</button>';
  if(album.on_shelf)return album.in_listening_pile?
    '<button class="secondary" data-action="pile-remove">Remove from Listening Pile</button>':
    '<button class="secondary" data-action="pile-add">Add to Listening Pile</button>';
  return `<button class="secondary" data-action="borrow" data-id="${escapeHtml(album.id)}">Borrow</button>`;
}
function empty(title,message){return `<div class="empty"><div class="vinyl" aria-hidden="true"></div><h2>${title}</h2><p>${message}</p><a class="primary" href="#store">Visit the record store ↗</a></div>`;}
function loginView(){return `<div class="eyebrow">Welcome back</div><h1>Open your shelf.</h1>${!statusInfo.password_configured?'<div class="note">Set the owner web password in Home Assistant configuration, or open AudioShelf through Home Assistant to create accounts.</div>':`<p class="intro">Sign in to your own library and Spotify connection.</p><form id="login-form"><label for="login-username">Username</label><input id="login-username" name="username" autocomplete="username" value="owner" maxlength="32" required><label for="login-password">Password</label><input id="login-password" type="password" name="password" autocomplete="current-password" required><label for="login-code">Authenticator or recovery code (if enabled)</label><input id="login-code" name="code" autocomplete="one-time-code" placeholder="Leave blank if not required"><label class="check-option"><input type="checkbox" name="remember"> Trust this browser for one year</label><p class="muted">Each account has its own shelf and Spotify connection. Trusted browsers still require your password if you sign out or your session expires.</p><button class="primary">Open AudioShelf</button></form>`}${statusInfo.ingress_available?'<p><button class="secondary" data-action="ingress-login">Use Home Assistant owner account</button></p>':''}`;}
function albumDiscs(album){return [...new Set(album.tracks.map(t=>t.disc_number||1))];}
function playbackSelectionTracks(album,disc){
  if(disc===null)return album.tracks;
  if(typeof disc==='string'&&disc.includes(':')){
    const [number,side]=disc.split(':');
    const matched=(album.playback_sides||[]).find(s=>s.disc_number===Number(number)&&s.side===side);
    const positions=new Set(matched?.positions||[]);
    return album.tracks.filter(t=>positions.has(t.position));
  }
  return album.tracks.filter(t=>(t.disc_number||1)===disc);
}
function trackRows(album,editable=false){
  const discs=albumDiscs(album);
  return '<div class="tracklist">'+discs.map(disc=>{
    const tracks=album.tracks.filter(t=>(t.disc_number||1)===disc);
    const sideControls=(album.on_shelf||album.in_listening_pile)?(album.playback_sides||[]).filter(side=>side.disc_number===disc).map(side=>'<button class="secondary" data-action="play" data-disc="'+disc+':'+side.side+'">▶ Side '+side.side+'</button>').join(''):'';
    const heading=discs.length>1?'<div class="actions"><h2>Disc '+disc+'</h2><span class="muted">'+tracks.length+' tracks · '+duration(tracks.reduce((sum,t)=>sum+(t.duration_ms||0),0))+'</span>'+((album.on_shelf||album.in_listening_pile)?'<button class="secondary" data-action="play" data-disc="'+disc+'">▶ Play disc '+disc+'</button>':'')+sideControls+'</div>':sideControls?'<div class="actions"><strong>Vinyl sides</strong>'+sideControls+'</div>':'';
    return heading+tracks.map(t=>'<div class="track-row"><span class="track-number">'+t.position+'</span><span>'+escapeHtml(t.title)+(editable?'<br><small class="'+(t.verified?'mapped':'unmapped')+'">'+(t.verified?(t.method==='manual'?'Manually mapped':'Matched to Spotify'):(t.spotify_id?'Check this recording':'Not matched yet'))+'</small>':'')+'</span><span class="duration">'+duration(t.duration_ms)+'</span>'+(editable?'<button class="quiet" data-action="track" data-position="'+t.position+'" aria-label="Edit Spotify mapping for '+escapeHtml(t.title)+'">Edit</button>':'')+'</div>').join('');
  }).join('')+'</div>';
}
function albumPage(album){
  currentAlbum=album;
  if(isVinyl())return vinylAlbum(album);
  const collected=album.on_shelf||album.in_listening_pile;
  const play=collected?'<button class="primary" data-action="play" '+(album.playable?'':'disabled')+'>▶ Play album</button>':'<button class="primary" data-action="add" data-id="'+escapeHtml(album.id)+'">+ Add to shelf</button>';
  const matching=album.match_state==='needs_attention'
    ?'<div class="matching-alert"><strong>Needs attention.</strong> A complete match could not be found. <button class="secondary" data-action="fix-match" data-id="'+escapeHtml(album.id)+'">Fix match</button></div>'
    :collected&&!album.playable?'<div class="matching-pending" role="status">'+(album.match_state==='not_connected'?'Connect Spotify in Settings to play this record.':'Preparing this record in the background. You can keep browsing.')+'</div>':'';
  return '<div class="album-hero">'+albumArtwork(album)+'<div class="album-identity"><div class="album-artist-heading">'+artistNames(album)+'</div><h1>'+escapeHtml(album.title)+'</h1><div class="album-year">'+year(album)+'</div><p class="muted">'+album.tracks.length+' tracks · Studio album</p>'+
    '<div class="actions">'+play+albumMembershipActions(album)+'</div></div></div>'+matching+
    trackRows(album)+
    '<details class="record-details"><summary>Record details & editions</summary><p>Original edition: '+escapeHtml(album.release_label||'Not yet selected')+'</p>'+
    (album.spotify_album_name?'<p>Playback edition: '+escapeHtml(album.spotify_album_name)+'</p>':'')+
    '<div class="actions"><button class="secondary" data-action="album-settings">Edit artwork, tracklist or edition</button><button class="secondary" data-action="devices">Change playback device</button></div>'+
    '<h3>Recording matches</h3>'+trackRows(album,true)+'</details>';
}
const themeIds=['record-store','midnight','paper','forest','ocean','sunset','plum','monochrome','amber','high-contrast'];
function applyTheme(value){
  const theme=themeIds.includes(value)?value:'record-store';
  document.documentElement.dataset.theme=theme;
  document.querySelector('meta[name="theme-color"]').content=getComputedStyle(document.documentElement).getPropertyValue('--paper').trim();
  try{localStorage.setItem('audioshelf-theme',theme);}catch{}
}
try{applyTheme(localStorage.getItem('audioshelf-theme'));}catch{applyTheme('record-store');}
function themeSettings(){return `<section class="settings-block"><h2>Appearance</h2>${interfaceSettings()}${shelfStyleSettings()}<h3>Colour palette</h3><p>Choose a theme. It is saved with your collection and used on your other devices.</p><div class="theme-grid">${(statusInfo.themes||[]).map(theme=>`<button class="theme-choice" data-theme="${escapeHtml(theme.id)}" data-action="theme" data-id="${escapeHtml(theme.id)}" aria-label="Use ${escapeHtml(theme.name)} theme" aria-pressed="${theme.id===statusInfo.theme}"><span class="theme-sample" aria-hidden="true"><span class="sample-record"></span><span class="sample-lines"><i></i><i></i><i></i></span></span><strong>${escapeHtml(theme.name)}</strong><small>${escapeHtml(theme.description)}</small></button>`).join('')}</div></section>`;}
function releaseFilterSettings(){
  const filters=statusInfo.release_filters || {countries:['GB','US','XW','XE'],formats:['vinyl','cd','digital'],strict_countries:false};
  const labels={vinyl:'Vinyl',cd:'CD',digital:'Digital',cassette:'Cassette',other:'Other audio formats'};
  const order=[...filters.formats,...Object.keys(labels).filter(f=>!filters.formats.includes(f))];
  return `<section class="settings-block"><h2>MusicBrainz releases</h2><p>Prefer original standard editions. Choose country and format priorities for tracklists and the edition picker.</p><form id="release-filters-form"><label for="release-countries">Country preference order</label><input id="release-countries" name="countries" value="${escapeHtml(filters.countries.join(', '))}" placeholder="GB, US, XW, XE" aria-describedby="country-help"><p id="country-help" class="muted">First choice first: GB is the UK, US is the USA, XW is worldwide and XE is Europe. Other countries are fallbacks unless restricted below. Leave blank for no country preference.</p><label class="check-option"><input type="checkbox" name="strict_countries" ${filters.strict_countries?'checked':''}> Only use these countries</label><fieldset class="format-options"><legend>Audio formats, in preference order</legend>${order.map(value=>`<div class="format-row" data-format-row><label class="check-option"><input type="checkbox" name="formats" value="${value}" ${filters.formats.includes(value)?'checked':''}> ${labels[value]}</label><button type="button" class="quiet" data-action="format-up" aria-label="Move ${labels[value]} earlier">↑</button><button type="button" class="quiet" data-action="format-down" aria-label="Move ${labels[value]} later">↓</button></div>`).join('')}</fieldset><p class="muted">Defaults: prefer GB, then US, worldwide and Europe; vinyl, CD and digital are enabled in that order. Earlier original-year editions beat later reissues within a country. Cassette is excluded. Saving keeps existing tracklists and Spotify mappings. To replace one, use Album settings.</p><button class="primary">Save release filters</button></form></section>`;
}
let spotifyDevices=[];
function browserPreferenceKey(name){return name+(statusInfo.account?.id && statusInfo.account.id!=='owner'?':'+statusInfo.account.id:'');}
function shouldOpenSpotify(){try{return localStorage.getItem(browserPreferenceKey('audioshelf-open-spotify'))==='true';}catch{return false;}}
function spotifyAppLink(){return 'spotify:';}
function sdkFullAlbumEnabled(){
  if(!nativeAudioShelf()||statusInfo.preferred_device?.type!=='Smartphone')return false;
  try{return localStorage.getItem(browserPreferenceKey('audioshelf-sdk-full-album'))!=='false';}
  catch{return true;}
}
function sdkSingleTrackTestEnabled(){
  if(!nativeAudioShelf()||statusInfo.preferred_device?.type!=='Smartphone')return false;
  try{return localStorage.getItem(browserPreferenceKey('audioshelf-sdk-single-track-test'))==='true';}
  catch{return false;}
}
function androidHelperEnabled(){if(nativeAudioShelf())return true;try{return /Android/i.test(navigator.userAgent)&&localStorage.getItem(browserPreferenceKey('audioshelf-android-helper'))==='true';}catch{return false;}}
function androidHelperLink(automatic=false,request=null){
  const active=request||pendingPlayback;
  if(nativeAudioShelf()||!androidHelperEnabled()||!statusInfo.spotify_client_id||statusInfo.preferred_device?.type!=='Smartphone'||location.protocol!=='https:'||!active?.job||!active.helperToken)return null;
  const query=new URLSearchParams({client_id:statusInfo.spotify_client_id,origin:location.origin,return_url:location.href,account_id:statusInfo.account.id,job_id:active.job,helper_token:active.helperToken});
  return `intent://wake?${query}#Intent;scheme=audioshelf-helper;package=uk.co.justcop.audioshelf.helper;${automatic?'':`S.browser_fallback_url=${encodeURIComponent(location.href)};`}end`;
}
function wakePlaybackHelper(request){
  // The album request remains authoritative even if a route change has
  // dismissed its progress dialog. Navigation is never a cancellation.
  if(pendingPlayback!==request||!request.job||request.helperLaunched)return false;
  if(nativeWake(request)){request.helperLaunched=true;return true;}
  const link=androidHelperLink(true,request);
  if(!link)return false;
  request.helperLaunched=true;
  // No browser fallback navigation: a blocked launch must preserve the live job
  // and its manual wake link rather than reload and lose the pending request.
  location.href=link;
  return true;
}
function playbackWakeLinks(request=null){
  const helper=androidHelperLink(false,request);
  const native=nativeAudioShelf()&&statusInfo.preferred_device?.type==='Smartphone';
  return `${native?'<button class="primary" data-action="native-wake">Wake Spotify here</button>':helper?`<a class="primary" data-action="open-playback-helper" href="${escapeHtml(helper)}">Wake Spotify and return</a>`:''}<a class="${helper||native?'secondary':'primary'}" data-action="open-playback-spotify" href="${spotifyAppLink()}">Open Spotify</a>`;
}
function androidHelperSettings(){
  if(nativeAudioShelf())return '<p class="muted">Integrated Android mode is active. Native playback permissions and notifications are available from ⋮.</p><label class="check-option"><input type="checkbox" id="sdk-single-track-test" '+(sdkSingleTrackTestEnabled()?'checked':'')+'> Experimental SDK single-track test (phone only)</label><p class="muted">Diagnostic only: pressing Play starts exactly the first canonical track through Spotify on this Android phone, without the Web API Play request or any album queue. Turn this off for normal full-album playback.</p><label class="check-option"><input type="checkbox" id="sdk-full-album" '+(sdkFullAlbumEnabled()?'checked':'')+'> Play full albums using Android Spotify SDK (recommended)</label><p class="muted">Start the first canonical track locally, then queue remaining songs in order. Disc/side selections are preserved. Requires the integrated app.</p><button class="secondary" data-action="native-settings">Android app options</button>';
  return /Android/i.test(navigator.userAgent)?`<label class="check-option"><input type="checkbox" id="android-helper" ${androidHelperEnabled()?'checked':''}> Use the installed Android Spotify helper on this phone</label><p class="muted">Press Play to start music normally. If the selected phone is unavailable, AudioShelf automatically opens the helper to wake Spotify and return. Install and configure the helper first. Available devices play normally. This setting is saved only in this browser.</p>`:'';
}
let pendingPlayback=null, checkingPlayback=false, lastPendingPollAt=0;

function handoffProgressText(job){
  if(job.play_accepted)return 'Spotify accepted Play. Confirming your phone and first track…';
  switch(job.phase){
    case 'preparing_playback': return 'Phone found on Spotify Connect. Preparing your album…';
    case 'sdk_waiting_for_local_play': return 'Phone found. Asking local Spotify SDK to play the canonical first track…';
    case 'sdk_queueing': return 'First track playing. Queueing remaining album tracks in order…';
    case 'sdk_verifying_queue': return 'Album queued. Verifying Spotify’s actual upcoming tracks…';
    case 'sending_play': return 'Phone ready. Sending your album to Spotify…';
    case 'confirming_playback': return 'Play sent. Confirming your phone and track…';
    case 'no_player_state': return 'Play sent. Waiting for Spotify to report playback…';
    case 'wrong_device': return 'Play sent. Waiting for Spotify to switch to your phone…';
    case 'wrong_track': return 'Play sent. Waiting for the requested first track…';
    case 'paused': return 'Play sent. Waiting for playback to begin…';
    default: return 'Waking Spotify and finding your selected phone…';
  }
}
function showHandoffProgress(job){
  const indicator=document.querySelector('#playback-handoff-status');
  if(!indicator)return;
  const text=handoffProgressText(job);
  if(indicator.textContent!==text)indicator.textContent=text;
}
function pendingPollInterval(request){
  const elapsed=Date.now()-(request.handoffStartedAt||Date.now());
  return elapsed<15000?500:elapsed<30000?1000:2000;
}
function cancelPendingPlayback(reason='user_cancelled'){
  const request=pendingPlayback;
  pendingPlayback=null;
  if(request?.job)api(`spotify/playback-handoff/${id(request.job)}`,'DELETE',{reason}).catch(()=>{});
  if(request&&!request.chooseOnly)failPlaybackStart();
}
function playbackSettings(){
  const preferred=statusInfo.preferred_device;
  return `<section class="settings-block"><h2>Playback device</h2><p>Preferred device: ${preferred?escapeHtml(preferred.name):'Choose a device before playback'}. This choice is saved for this account across your devices.</p><button class="secondary" data-action="devices">Choose Spotify device</button><p class="muted">Now Playing remains visible while browsing, even when Spotify is idle. Previous, pause/resume and next controls are available during playback.</p><label class="check-option"><input type="checkbox" id="open-spotify" ${shouldOpenSpotify()?'checked':''}> Open Spotify after pressing Play on this browser</label><p class="muted">Opening Spotify does not change your selected playback device. If your device is unavailable, open Spotify and stay there while AudioShelf waits for it. Your browser may ask permission to open the app.</p>${androidHelperSettings()}</section>`;
}
function devicePicker(){
  showModal(`<h2>Choose playback device</h2><p>Choose where your synced tracklist should play. Open Spotify if your device is missing.</p><button class="choice" data-action="device" data-index="-1">Clear preferred device</button>${spotifyDevices.map((d,index)=>`<button class="choice" data-action="device" data-index="${index}" ${d.is_restricted?'disabled':''}>${escapeHtml(d.name)}<small>${escapeHtml(d.type)}${d.is_active?' · Active':''}${d.is_restricted?' · Cannot be controlled':''}</small></button>`).join('')}${spotifyDevices.length?'':'<p>No devices are available yet.</p>'}<div class="actions"><a class="secondary" href="spotify:">Open Spotify</a><button class="secondary" data-action="devices">Refresh devices</button></div>`);
}
async function playbackDevicePicker(request){
  pendingPlayback=request;
  if(request.job){await api(`spotify/playback-handoff/${id(request.job)}`,'DELETE',{reason:'device_change'});request.job=null;failPlaybackStart();}
  request.until=null;
  const result=await api('spotify/devices');
  if(pendingPlayback!==request||request.generation!==routeGeneration)return;
  spotifyDevices=result.devices;
  showModal(`<h2>Choose playback device</h2><p>${statusInfo.preferred_device?`Chosen device: ${escapeHtml(statusInfo.preferred_device.name)}.`:'Choose where you want to listen. AudioShelf remembers your choice.'} If your phone is missing, open Spotify on this phone, then return here. Playback waits for your choice.</p>${spotifyDevices.map((d,index)=>`<button class="choice" data-action="playback-device" data-index="${index}" ${d.is_restricted?'disabled':''}>${escapeHtml(d.name)}<small>${escapeHtml(d.type)}${d.is_active?' · Active':''}</small></button>`).join('')||'<p>No devices are available yet.</p>'}<div class="actions"><a class="primary" data-action="open-playback-spotify" href="${spotifyAppLink()}">Open Spotify</a><button class="secondary" data-action="playback-devices">Refresh devices</button></div>`);
}
async function playbackHandoff(request,message){
  pendingPlayback=request;
  request.handoffStartedAt=Date.now();
  lastPendingPollAt=0;
  let job;
  try{job=await api(`albums/${id(request.album.id)}/playback-handoff`,'POST',{
    ...(request.disc===null?{}:{disc_number:request.disc}),
    ...(request.sdkSingleTrackTest?{sdk_single_track:true}:request.sdkFullAlbum?{sdk_full_album:true}:{})});}
  catch(error){if(pendingPlayback===request){pendingPlayback=null;failPlaybackStart();}throw error;}
  request.job=job.id;
  request.helperToken=job.helper_token;
  // Only a genuinely superseded/cancelled request may cancel a server job.
  // A hash change, dialog close or Android focus transition must not.
  if(pendingPlayback!==request){
    await api(`spotify/playback-handoff/${id(job.id)}`,'DELETE',{reason:'new_playback'});
    return;
  }
  if(request.generation!==routeGeneration)request.detached=true;
  if(!request.detached){
    showModal(`<h2>${request.sdkSingleTrackTest?'Testing Spotify SDK first-track playback':'Starting playback on '+escapeHtml(statusInfo.preferred_device.name)}</h2><p id="playback-handoff-status" aria-live="polite">Waking Spotify and finding your selected phone…</p><p class="muted">${escapeHtml(message)}</p><div class="actions">${playbackWakeLinks()}<button class="secondary" data-action="play" ${request.disc===null?'':`data-disc="${request.disc}"`}>Retry playback</button><button class="secondary" data-action="playback-devices">Change device</button><button class="quiet" data-action="cancel-playback">Cancel playback</button></div><p>${nativeAudioShelf()?'The Android app wakes Spotify here without switching screens.':androidHelperLink()?'The helper wakes Spotify and returns here automatically. If it did not open, tap “Wake Spotify and return”.':'You can stay in Spotify.'} ${request.sdkSingleTrackTest?'This test plays ONLY the first original track through the local Spotify SDK; it will not queue the rest of the album.':request.sdkFullAlbum?'AudioShelf plays the canonical first track locally and queues the rest in strict order, then verifies the queue. It allows up to two minutes.':'AudioShelf waits up to two minutes to start this synced '+(request.disc===null?'album':'disc')+' on your selected device.'} You can close this dialog or browse your shelf while it continues. Only “Cancel playback” or choosing different music cancels this request.</p>`);
  }
  wakePlaybackHelper(request);
  retryPendingPlayback();
}
async function startPlayback(request,openApp=true){
  cancelPendingPlayback('new_playback');
  if(sdkSingleTrackTestEnabled()){
    request.sdkSingleTrackTest=true;
    await playbackHandoff(request,'Testing local Spotify SDK playback of only the first canonical track. Web API Play is disabled for this test.');
    return;
  }
  if(sdkFullAlbumEnabled()){
    request.sdkFullAlbum=true;
    await playbackHandoff(request,'Starting the first canonical track via Spotify SDK and queuing the selected album, disc or side in order.');
    return;
  }
  const playbackRequest=++playbackCommand;
  const first=playbackSelectionTracks(request.album,request.disc)[0];
  beginPlayback(request.album,{first_track:{id:first.spotify_id,title:first.title,duration_ms:first.duration_ms},device:statusInfo.preferred_device?.name},true);
  let result;
  try{result=await api(`albums/${id(request.album.id)}/play`,'POST',request.disc===null?{}:{disc_number:request.disc});}
  catch(error){if(playbackRequest===playbackCommand&&error.status!==409&&error.status!==404)failPlaybackStart();throw error;}
  if(playbackRequest===playbackCommand)beginPlayback(request.album,result);
  if(request.generation!==routeGeneration)return;
  pendingPlayback=null;modal.close();toast(`Playing ${result.track_count} tracks on ${result.device}.`);
  if(openApp&&!nativeAudioShelf()&&shouldOpenSpotify()){
    showModal(`<h2>Playing on ${escapeHtml(result.device)}</h2><p>${result.track_count} synced tracks started.</p><a class="primary" href="${spotifyAppLink()}">Open Spotify</a><button class="secondary" data-action="playback-devices">Change device</button>`);
    location.href=spotifyAppLink();
  }
}
async function retryPendingPlayback(force=false){
  const request=pendingPlayback;
  if(!request||checkingPlayback||document.hidden)return;
  // Once the background job exists, it belongs to the server until explicit
  // cancellation, replacement or timeout. Closing a dialog, changing routes,
  // or Android returning focus must never send DELETE to the job.
  if(request.job && (request.generation!==routeGeneration||!modal.open))
    request.detached=true;
  if(!request.job && (request.generation!==routeGeneration||!modal.open)){
    if(request.chooseOnly)pendingPlayback=null;
    else request.detached=true;
  }
  const now=Date.now();
  if(!force&&now-lastPendingPollAt<pendingPollInterval(request))return;
  lastPendingPollAt=now;
  checkingPlayback=true;
  try{
    if(!request.job){
      if(request.until){request.until=null;await playbackDevicePicker(request);}
      return;
    }
    const job=await api(`spotify/playback-handoff/${id(request.job)}`);
    if(pendingPlayback!==request)return;
    if(job.state==='waiting'){
      if(job.play_accepted&&!request.confirmingInBackground){
        // A submitted Play is not confirmed playback. Close the blocking
        // wake dialog, but retain the job and STARTING state while the server
        // verifies the chosen phone and track. Never cancel just for browsing.
        request.confirmingInBackground=true;
        request.detached=true;
        if(modal.open&&modalContent.querySelector('#playback-handoff-status'))modal.close();
        toast('Play sent to Spotify. Confirming playback in the background…');
      }else if(!request.confirmingInBackground){
        showHandoffProgress(job);
      }
      return;
    }
    pendingPlayback=null;
    if(job.state==='started'){
      // The worker already verified the correct device and first track.
      // Do not wait for a second, possibly stale, Spotify player read.
      beginPlayback(request.album,job.result,false,true);
      if(!request.detached&&modal.open&&modalContent.querySelector('#playback-handoff-status'))modal.close();
      toast(job.result.sdk_single_track?`SDK test confirmed: first track playing on ${job.result.device}. No additional tracks queued.`:job.result.sdk_full_album?`${job.result.track_count} canonical tracks queued and verified on ${job.result.device}.`:`Playing ${job.result.track_count} tracks on ${job.result.device}.`);
    }else{
      failPlaybackStart();
      if(request.detached||request.confirmingInBackground){
        toast(`Spotify playback not confirmed: ${job.error||'Check Spotify and retry.'}`);
      }else{
        showModal(`<h2>${job.state==='unconfirmed'?'Spotify playback not confirmed':'Spotify did not start'}</h2><p>${escapeHtml(job.error||'Playback request cancelled.')}</p><div class="actions"><a class="secondary" href="${spotifyAppLink()}">Open Spotify</a><button class="primary" data-action="play" ${request.disc===null?'':`data-disc="${request.disc}"`}>Retry playback</button><button class="secondary" data-action="playback-devices">Change device</button></div>`);
      }
    }
  }catch(error){if(pendingPlayback===request){cancelPendingPlayback();toast(error.message);}}
  finally{checkingPlayback=false;}
}
window.addEventListener('focus',retryPendingPlayback);
document.addEventListener('visibilitychange',retryPendingPlayback);
setInterval(retryPendingPlayback,500);
modal.addEventListener('close',()=>{
  // A dialog is presentation, not playback authority. Explicit Cancel and
  // another Play may stop the server job; passive dismissal never does.
  if(pendingPlayback?.chooseOnly&&!pendingPlayback.job)pendingPlayback=null;
  else if(pendingPlayback)pendingPlayback.detached=true;
});
document.addEventListener('change',async event=>{
  if(event.target.id==='show-skip-controls'){
    const box=event.target,enabled=box.checked;box.disabled=true;
    statusInfo.show_skip_controls=enabled;renderTurntable();
    try{
      const updated=await api('settings','PUT',{show_skip_controls:enabled});
      statusInfo.show_skip_controls=updated.show_skip_controls;
      renderTurntable();toast('Playback controls updated.');
    }catch(error){box.checked=!enabled;statusInfo.show_skip_controls=!enabled;renderTurntable();toast(error.message);}
    finally{box.disabled=statusInfo.role==='view';}
  }
});
document.addEventListener('change',event=>{if(event.target.id==='sdk-full-album'){try{localStorage.setItem(browserPreferenceKey('audioshelf-sdk-full-album'),String(event.target.checked));}catch{event.target.checked=!event.target.checked;toast('Could not save Android playback preference.');}}});
document.addEventListener('change',event=>{if(event.target.id==='sdk-single-track-test'){try{localStorage.setItem(browserPreferenceKey('audioshelf-sdk-single-track-test'),String(event.target.checked));}catch{event.target.checked=false;toast('Unable to save the SDK test setting.');}}});
document.addEventListener('change',event=>{if(event.target.id==='android-helper'){try{localStorage.setItem(browserPreferenceKey('audioshelf-android-helper'),String(event.target.checked));}catch{event.target.checked=false;toast('This browser could not save the preference.');}}});
document.addEventListener('change',event=>{if(event.target.id==='open-spotify'){try{localStorage.setItem(browserPreferenceKey('audioshelf-open-spotify'),String(event.target.checked));}catch{event.target.checked=false;toast('This browser could not save the preference.');}}});
let securityInfo=null;
function reauthFields(){if(securityInfo?.auth_provider==='cloudflare')return '<p>Authorised by your Google login through Cloudflare.</p>';return securityInfo?.ingress?'<p>Authorised by your Home Assistant login.</p>':`<label>Confirm your password<input type="password" name="password" autocomplete="current-password" required></label>${securityInfo?.two_factor?'<label>Fresh authenticator or recovery code<input name="code" autocomplete="one-time-code" required></label>':''}`;}
async function securitySettings(){
  securityInfo=await api('security');
  const info=securityInfo;
  if(info.auth_provider==='cloudflare'){showModal('<h2>Security</h2><p>Sign-in is managed by Google through Cloudflare. Manage two-step verification in your Google account.</p><p>There is no separate AudioShelf password or authenticator.</p>');return;}
  showModal(`<h2>Security</h2><p>Standalone password: ${info.password_configured?'configured':'not configured, standalone access locked'}. Login sessions expire after one year. Trusted browsers: ${info.trusted_devices}.</p>${statusInfo.account?.id!=='owner'?`<h3>Change your password</h3><form data-security-form data-operation="password">${reauthFields()}<label>New password<input type="password" name="new_password" autocomplete="new-password" minlength="12" required></label><button class="secondary">Change password</button></form>`:''}<h3>Two-factor authentication</h3><p>${info.two_factor?'Enabled.':'Not enabled.'} The owner can also use Home Assistant authentication through ingress.</p><form data-security-form data-operation="${info.two_factor?'totp/disable':'totp/start'}">${reauthFields()}<button class="secondary">${info.two_factor?'Disable two-factor authentication':'Set up authenticator'}</button></form><h3>Trusted browsers and sessions</h3><form data-security-form data-operation="revoke-sessions">${reauthFields()}<button class="secondary">Revoke other sessions and trusted browsers</button></form><h3>Temporary support access</h3>${info.support_enabled?`<form data-security-form data-operation="support">${reauthFields()}<label>Permission<select name="role"><option value="view">View only</option><option value="control">Allow changes and playback</option></select></label><label>Expires after<select name="hours"><option value="1">1 hour</option><option value="2">2 hours</option><option value="4">4 hours</option><option value="8">8 hours</option></select></label><button class="secondary">Create temporary login</button></form>`:'<p>Enable “Allow temporary support access” in Home Assistant add-on configuration to create temporary logins.</p>'}${info.grants.map(grant=>`<div class="settings-block"><p>${escapeHtml(grant.id)} · ${grant.role==='view'?'View only':'Changes and playback'} · Expires ${escapeHtml(new Date(grant.expires*1000).toLocaleString())} · ${grant.revoked?'Revoked':grant.expires*1000<Date.now()?'Expired':'Active'}</p>${!grant.revoked&&grant.expires*1000>Date.now()?`<form data-security-form data-operation="support/${id(grant.id)}/revoke">${reauthFields()}<button class="quiet">Revoke this login</button></form>`:''}</div>`).join('')}<h3>Recent security activity</h3>${info.events.map(e=>`<p class="muted">${escapeHtml(new Date(e.created*1000).toLocaleString())} · ${escapeHtml(e.event)} ${escapeHtml(e.details)}</p>`).join('')}`);
}
async function accountSettings(){
  securityInfo=await api('security');
  const result=await api('accounts');
  if(securityInfo.auth_provider==='cloudflare'){
    showModal(`<h2>AudioShelf accounts</h2><p>Approve Google accounts in Cloudflare’s AudioShelf approved users policy. Each approved user gets a separate library on first sign-in.</p>${result.accounts.map(account=>`<section class="settings-block"><h3>${escapeHtml(account.username)}</h3>${account.id==='owner'?'<p>Your existing library and Spotify connection.</p>':`<p>${account.disabled?'Disabled':'Enabled'}</p><form data-account-form data-operation="status" data-id="${escapeHtml(account.id)}" data-disabled="${account.disabled?'false':'true'}"><button class="secondary">${account.disabled?'Enable':'Disable'} account</button></form>`}</section>`).join('')}`);return;
  }
  showModal(`<h2>AudioShelf accounts</h2><p>Every account has a separate library, Spotify connection, artwork and settings. Disabling an account revokes access and keeps its collection.</p><h3>Create account</h3><form data-account-form data-operation="create">${reauthFields()}<label>Username<input name="username" autocomplete="off" maxlength="32" pattern="[a-zA-Z0-9][a-zA-Z0-9_.\\-]{0,31}" required></label><label>New account password<input type="password" name="new_password" autocomplete="new-password" minlength="12" required></label><button class="primary">Create account</button></form>${result.accounts.map(account=>`<section class="settings-block"><h3>${escapeHtml(account.username)}</h3>${account.id==='owner'?'<p>The existing library and Spotify connection belong to owner. Its password is set in Home Assistant configuration.</p>':`<p>${account.disabled?'Disabled':'Enabled'}</p><form data-account-form data-operation="status" data-id="${escapeHtml(account.id)}" data-disabled="${account.disabled?'false':'true'}">${reauthFields()}<button class="secondary">${account.disabled?'Enable':'Disable'} account</button></form><form data-account-form data-operation="reset" data-id="${escapeHtml(account.id)}">${reauthFields()}<label>Replacement password<input type="password" name="new_password" autocomplete="new-password" minlength="12" required></label><label class="check-option"><input type="checkbox" name="reset_two_factor"> Also reset this account’s authenticator and recovery codes</label><p class="muted">Changing the password signs this account out on every device.</p><button class="secondary">Reset password</button></form>`}</section>`).join('')}`);
}

/* Opt-in ListenBrainz album import. The server verifies every MusicBrainz identity
   and keeps the import running independently of this page or Android WebView. */
let spotifyMatchingPolling=false, spotifyMatchingPollTimer=null;
function spotifyMatchingSettings(){
  return '<section class="settings-block"><h2>Background Spotify matching</h2>'+
    '<p>Unmatched shelf albums are checked on the server, including those imported from ListenBrainz. Only completely verified tracks are automatically saved; you still review the original tracklist before playback. Manual choices remain untouched.</p>'+
    '<p id="spotify-matching-status" role="status" aria-live="polite">Checking Spotify matching…</p>'+
    '<div class="actions"><button class="secondary" data-action="spotify-matching-retry">Retry all unmatched albums</button>'+
    '<button class="secondary" data-action="spotify-matching-copy">Copy full failure report</button></div>'+
    '<div id="spotify-matching-issues"></div></section>';
}
async function pollSpotifyMatching(){
  const line=document.querySelector('#spotify-matching-status');
  if(!line||spotifyMatchingPolling)return;
  spotifyMatchingPolling=true;
  const account=statusInfo.account?.id;
  let running=false;
  try{
    const data=await api('spotify/matching');
    if(!line.isConnected||account!==statusInfo.account?.id)return;
    const j=data.job;
    running=j?.state==='running';
    line.textContent=j?
      (j.processed+'/'+j.total+' albums checked · '+j.matched+' fully matched · '+
       j.unmatched+' still unmatched · '+j.errors+' errors · '+j.skipped+' skipped · '+
       j.state+(j.reason?' · '+j.reason:'')+'. '+data.failures+' albums in full failure report.'):
      ('No match scan has run yet. '+data.failures+' albums in the failure report.');
    const button=document.querySelector('[data-action="spotify-matching-retry"]');
    if(button)button.disabled=running||!statusInfo.spotify_connected||statusInfo.role!=='owner';
    const issues=document.querySelector('#spotify-matching-issues');
    if(issues)issues.textContent=running?'You can leave Settings; matching continues on the server. Unmatched albums are recorded for later investigation.':
      'The report records album titles, the best Spotify candidate, and individual unverified tracks with matching reasons.';
  }catch(error){if(line.isConnected)line.textContent='Could not check Spotify matching: '+error.message;}
  finally{
    spotifyMatchingPolling=false;
    if(spotifyMatchingPollTimer)clearTimeout(spotifyMatchingPollTimer);
    if(running&&line.isConnected&&location.hash==='#settings')
      spotifyMatchingPollTimer=setTimeout(pollSpotifyMatching,2500);
  }
}
async function retrySpotifyMatching(){
  const result=await api('spotify/matching','POST',{});
  toast('Spotify matching started for '+result.job.total+' albums. You can leave Settings.');
  pollSpotifyMatching();
}
async function copySpotifyMatchingReport(){
  const result=await api('spotify/matching/report');
  if(navigator.clipboard?.writeText){
    try{await navigator.clipboard.writeText(result.text);toast('Full Spotify matching report copied.');return;}
    catch{}
  }
  showModal('<h2>Spotify matching report</h2><p>Select and copy the text below.</p>'+
    '<textarea readonly rows="16" style="width:100%;max-height:65vh">'+escapeHtml(result.text)+'</textarea>');
}
let editionAuditBusy=false, editionAuditTimer=null;
function editionAuditSettings(){
  if(statusInfo.role!=='owner')return '';
  return '<section class="settings-block"><h2>Original album integrity audit</h2>'+
    '<p>Audit every saved album for likely bonus tracks or deluxe editions selected as the original. Read-only: never changes saved tracks, mappings, artwork, or review state. Ambiguous editions are flagged, not changed.</p>'+
    '<p id="edition-audit-status" role="status" aria-live="polite">Checking previous audit…</p>'+
    '<div class="actions"><button class="secondary" data-action="edition-audit-start">Audit entire shelf</button>'+
    '<button class="secondary" data-action="edition-audit-copy">Copy full audit report</button></div></section>';
}
async function pollEditionAudit(){
  const line=document.querySelector('#edition-audit-status');
  if(!line||editionAuditBusy)return;
  editionAuditBusy=true;
  let running=false;
  try{
    const result=await api('shelf/edition-audit');
    if(!line.isConnected)return;
    const job=result.job;
    running=job?.state==='running';
    line.textContent=job?
      (job.processed+'/'+job.total+' checked · '+job.likely_extras+' likely extra-track editions · '+
       job.review_edition+' other expanded editions · '+job.inconclusive+' inconclusive · '+
       job.errors+' errors · '+job.state+'.'):
      'No audit completed. Start a read-only scan to check your collection.';
  }catch(error){if(line.isConnected)line.textContent='Could not check album audit: '+error.message;}
  finally{
    editionAuditBusy=false;
    if(editionAuditTimer)clearTimeout(editionAuditTimer);
    if(running&&line.isConnected&&location.hash==='#settings')
      editionAuditTimer=setTimeout(pollEditionAudit,3000);
  }
}
async function startEditionAudit(){
  const result=await api('shelf/edition-audit','POST',{});
  toast('Read-only album audit started for '+result.job.total+' albums.');
  pollEditionAudit();
}
async function copyEditionAudit(){
  const result=await api('shelf/edition-audit/report');
  if(navigator.clipboard?.writeText){
    try{await navigator.clipboard.writeText(result.text);toast('Album integrity report copied.');return;}
    catch{}
  }
  showModal('<h2>Original album integrity report</h2><p>Select and copy the results.</p>'+
    '<textarea readonly rows="16" style="width:100%;max-height:65vh">'+escapeHtml(result.text)+'</textarea>');
}
function lastfmSettings(){return '<section class="settings-block"><h2>ListenBrainz import</h2><p>Fill your shelf from albums you already listen to, ranked by ListenBrainz plays. Review hundreds at once; existing records are skipped.</p><div id="lastfm-settings" aria-live="polite">Checking ListenBrainz connection…</div></section>';}
function lastfmJobSummary(job){
  if(!job)return '';
  const done=Number(job.processed||0),total=Number(job.total||0);
  const issues=(job.issues||[]).map(issue=>'<li><strong>'+escapeHtml(issue.artist)+' — '+escapeHtml(issue.title)+'</strong>: '+escapeHtml(issue.reason)+'</li>').join('');
  return '<p><strong>'+escapeHtml(job.state==='running'?'Import running':job.state==='complete'?'Import complete':'Import interrupted')+'</strong>: '+done+' / '+total+' processed · '+(job.added||0)+' added · '+(job.skipped||0)+' already owned · '+(job.failed||0)+' needing review.</p>'+
    '<progress max="'+Math.max(1,total)+'" value="'+done+'" style="width:100%"></progress>'+
    (issues?'<details><summary>Albums requiring manual review ('+job.issues.length+')</summary><ul>'+issues+'</ul></details>':'')+
    (job.state==='running'?'<p class="muted">This continues on the server when you leave AudioShelf. You can return here to check progress.</p>':'');
}
async function loadLastfmSettings(){
  const element=document.querySelector('#lastfm-settings');if(!element)return;
  try{
    const result=await api('lastfm/status');
    if(!element.isConnected)return;
    element.innerHTML=result.connected?
      '<p>Connected to <strong>'+escapeHtml(result.username)+'</strong>. ListenBrainz will not change your scrobbles.</p>'+
      '<div class="actions"><button class="primary" data-action="lastfm-browse">Choose albums to add</button><button class="secondary" data-action="lastfm-reconnect">Change connection</button><button class="quiet" data-action="lastfm-disconnect">Disconnect</button></div>':
      '<form id="lastfm-connect-form"><label>ListenBrainz username<input name="username" autocomplete="username" maxlength="128" required></label>'+
      ''+
      '<p class="muted">Enter your public ListenBrainz username. No API key is needed to browse album statistics.</p>'+
      '<button class="primary">Connect ListenBrainz</button></form>';
    if(result.job)element.insertAdjacentHTML('beforeend','<div class="lastfm-progress">'+lastfmJobSummary(result.job)+'</div>');
    if(result.job?.state==='running')pollLastfm();
  }catch(error){element.textContent='Could not load ListenBrainz settings: '+error.message;}
}
function lastfmVisible(){return lastfmRows.filter(row=>!lastfmFilter||(row.artist+' '+row.title).toLowerCase().includes(lastfmFilter.toLowerCase()));}
function updateLastfmList(){
  const list=document.querySelector('#lastfm-results');if(!list)return;
  const visible=lastfmVisible();
  list.innerHTML=visible.map(a=>'<label class="lastfm-row"><input type="checkbox" data-lastfm-id="'+escapeHtml(a.id)+'" '+
    (lastfmSelected.has(a.id)?'checked ':'')+(a.on_shelf?'disabled ':'')+'><span><strong>'+escapeHtml(a.title)+'</strong><small>'+escapeHtml(a.artist)+' · '+a.plays+' plays'+(a.on_shelf?' · Already on shelf':'')+'</small></span></label>').join('')||'<p class="muted">No albums match this filter.</p>';
  const counter=document.querySelector('#lastfm-count');
  if(counter)counter.textContent=lastfmSelected.size+' selected · '+lastfmRows.filter(a=>a.on_shelf).length+' already collected · up to 250 per batch';
  const add=document.querySelector('[data-action="lastfm-import"]');
  if(add)add.disabled=lastfmSelected.size===0||lastfmSelected.size>250;
}
async function openLastfmBrowse(period='overall'){
  lastfmPeriod=period;lastfmFilter='';
  showModal('<h2>Import your ListenBrainz albums</h2><p>Loading listening history…</p>');
  const response=await api('lastfm/albums?period='+encodeURIComponent(period));
  lastfmRows=response.albums;
  lastfmSelected=new Set(lastfmRows.filter(a=>!a.on_shelf).slice(0,100).map(a=>a.id));
  if(!modal.open)return;
  modalContent.innerHTML='<h2>Your familiar albums</h2><p>Select up to 250 at a time. Only exact, unambiguous MusicBrainz studio albums will be imported; editions still require review before first playback.</p>'+
    '<label>Listening period <select id="lastfm-period"><option value="overall">All time</option><option value="12month">Last 12 months</option><option value="6month">Last 6 months</option><option value="3month">Last 3 months</option></select></label>'+
    '<label>Filter albums<input type="search" id="lastfm-filter" placeholder="Artist or album" autocomplete="off"></label>'+
    '<div class="actions"><button class="secondary" data-action="lastfm-pick" data-count="50">Top 50</button><button class="secondary" data-action="lastfm-pick" data-count="100">Top 100</button><button class="secondary" data-action="lastfm-pick" data-count="250">Top 250</button><button class="quiet" data-action="lastfm-pick" data-count="0">Clear</button></div>'+
    '<p id="lastfm-count" aria-live="polite"></p><div class="lastfm-list" id="lastfm-results"></div>'+
    '<div class="actions"><button class="primary" data-action="lastfm-import">Import selected albums</button></div>';
  document.querySelector('#lastfm-period').value=period;
  updateLastfmList();
}
function pollLastfm(){
  if(lastfmPollHandle)return;
  async function tick(){
    lastfmPollHandle=null;
    try{
      const response=await api('lastfm/status');
      const progress=document.querySelector('#lastfm-progress');
      if(progress)progress.innerHTML=lastfmJobSummary(response.job);
      const settings=document.querySelector('#lastfm-settings .lastfm-progress');
      if(settings)settings.innerHTML=lastfmJobSummary(response.job);
      if(response.job?.state==='running'){lastfmPollHandle=setTimeout(tick,2500);return;}
      if(document.querySelector('#lastfm-settings'))loadLastfmSettings();
    }catch{lastfmPollHandle=setTimeout(tick,5000);}
  }
  lastfmPollHandle=setTimeout(tick,1200);
}

function accountSection(){return `<section class="settings-block"><h2>Your account</h2><p>Signed in as <strong>${escapeHtml(statusInfo.account?.username||'owner')}</strong>. Your shelf, Spotify connection and preferences belong to this account.</p><div class="actions"><button class="secondary" data-action="logout">Switch account / Sign out</button>${statusInfo.account?.admin?'<button class="secondary" data-action="accounts">Manage accounts</button>':''}</div></section>`;}
function settingsPage(){return `<div class="eyebrow">Make yourself at home</div><h1>Settings.</h1><p class="intro">Choose an area to make changes. Everyday options are kept separate from maintenance tools.</p><nav class="settings-index" aria-label="Settings categories">${[['account','Account'],['playback','Playback'],['appearance','Appearance'],['library','Library'],['advanced','Advanced']].map(([key,label])=>`<button type="button" class="secondary" data-action="settings-section" data-target="${key}" aria-controls="settings-${key}">${label}</button>`).join('')}</nav><details class="settings-group" id="settings-account"><summary>Account</summary>${accountSection()}${nativeAudioShelf()?'<section class="settings-block"><h2>Android app</h2><p>Refresh AudioShelf, check for updates, playback diagnostics and Android permissions.</p><button class="secondary" data-action="native-settings">Android app options</button></section>':''}</details><details class="settings-group" id="settings-playback"><summary>Playback</summary><section class="settings-block"><h2>Spotify</h2><p>${statusInfo.spotify_connected?'Your Spotify account is connected. Playback uses your chosen device. Unavailable devices are never replaced automatically.':'Connect your Spotify Premium account to match and play albums.'}</p>${!statusInfo.spotify_configured?'<div class="note">In Home Assistant, open AudioShelf configuration and set <code>spotify_client_id</code> and <code>spotify_redirect_uri</code>. Use your HTTPS address followed by <code>/auth/spotify/callback</code>, and add the exact same redirect URL to your Spotify developer app. No client secret is needed.</div>':''}<div class="actions">${statusInfo.role==='owner'?`<button class="primary" data-action="connect">${statusInfo.spotify_connected?'Reconnect Spotify':'Connect Spotify'}</button>${statusInfo.spotify_connected?'<button class="quiet" data-action="disconnect">Disconnect</button>':''}`:''}<button class="quiet" data-action="refresh-status">Refresh connection status</button></div><p class="muted">Catalogue market: ${escapeHtml(statusInfo.market || 'GB')}. Turn Autoplay off in Spotify if you want silence when the album finishes. AudioShelf switches Shuffle and Repeat off before starting an album.</p></section>${playbackSettings()}</details><details class="settings-group" id="settings-appearance"><summary>Appearance</summary>${themeSettings()}</details><details class="settings-group" id="settings-library"><summary>Library</summary>${lastfmSettings()}${releaseFilterSettings()}<section class="settings-block"><h2>Your collection</h2><p>Your shelf belongs to AudioShelf. Adding or removing a record here does not change your saved Spotify albums.</p>${statusInfo.role==='owner'?'<div class="actions"><a class="secondary" href="api/export" download>Export collection</a><button class="secondary" data-action="backup">Download database backup</button></div>':''}<p class="muted">Library: <code>${escapeHtml(statusInfo.data_directory)}</code>. Back up this folder as well as your add-on data.</p><p class="muted">Replaceable artwork and metadata cache: <code>${escapeHtml(statusInfo.cache_directory)}</code>. You can exclude this separate folder from backups. It rebuilds automatically.</p></section></details><details class="settings-group" id="settings-advanced"><summary>Advanced &amp; diagnostics</summary>${spotifyMatchingSettings()}${editionAuditSettings()}${serverArtworkSection()}${artworkCacheSection()}${offlineShelfSection()}<section class="settings-block"><h2>About AudioShelf</h2><p>Albums, in their original order. No singles, compilation appearances or anniversary clutter.</p><p class="muted">Version ${escapeHtml(statusInfo.build?.version)} · ${escapeHtml(statusInfo.build?.channel)} · ${escapeHtml(statusInfo.build?.revision)}</p><p class="footer-note">Install AudioShelf from your phone browser using Add to Home Screen at your standalone HTTPS address.</p></section></details>`;}
async function route(){
  // Routing and WebView focus must not cancel a Spotify wake in progress.
  // The active job is preserved and polled even while browsing another page.
  if(pendingPlayback?.chooseOnly&&!pendingPlayback.job)pendingPlayback=null;
  else if(pendingPlayback)pendingPlayback.detached=true;
  const generation=++routeGeneration;
  const parts=(location.hash.slice(1)||'shelf').split('/');
  const [view,key,mode]=parts;
  const isStore=view==='store'||(view==='artist'&&mode==='store');
  document.documentElement.dataset.room=isStore?'store':view==='listening'||view==='album'&&albumOrigin.includes('listening')?'listening':view==='album'&&albumOrigin.includes('store')?'store':'shelf';
  document.querySelectorAll('[data-nav]').forEach(el=>{
    const active=el.dataset.nav===document.documentElement.dataset.room;
    el.classList.toggle('active',active);
    if(active)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');
  });
  content.innerHTML=loading(view==='album'?'Finding the original album tracklist…':'Opening your collection…');
  try {
    const latest=await api('status');if(accountChanged(latest)){await clearArtworkCaches();await clearOfflineShelf();window.location.reload();return;}statusInfo=latest;document.querySelector('#offline-status').hidden=!offlineReadOnly;await syncArtworkCacheAccount(latest.authenticated?latest.account?.id:null);if(statusInfo.authenticated){applyTheme(statusInfo.theme);applyInterface(statusInfo.interface);}renderTurntable();
    if(generation!==routeGeneration)return;
    collectionSearch.hidden=!statusInfo.authenticated;
    document.querySelector('#account-name').textContent=statusInfo.authenticated?statusInfo.account?.username||'owner':'';
    if(!statusInfo.authenticated){content.innerHTML=loginView();return;}
    let html;
    if(view==='shelf'){
      if(key)shelfFilter='';
      if(key&&!isVinyl())shelfView='artists';
      const shelf=await api('shelf');
      html=`<div class="eyebrow">The collection</div><div class="shelf-heading"><h1>My shelf.</h1><span class="collection-mark">A little less noise.</span></div><p class="intro">The records you love, all in one place.</p><div id="shelf-match-notice" role="status">${spotifyReviewMessage(shelf.match_status)}</div><div class="toolbar"><div class="segmented"><button class="${shelfView==='artists'?'active':''}" data-action="shelf-view" data-view="artists" aria-pressed="${shelfView==='artists'}">Artists</button><button class="${shelfView==='albums'?'active':''}" data-action="shelf-view" data-view="albums" aria-pressed="${shelfView==='albums'}">Albums</button></div><span class="count">${shelf.albums.length} ${shelf.albums.length===1?'record':'records'} · ${shelf.artists.length} ${shelf.artists.length===1?'artist':'artists'}</span></div>`;
      if(!shelf.albums.length)html+=empty('Your first record awaits.','Find an artist, choose an album, make it yours.');
      else if(shelfView==='albums')html+=cards(shelf.albums);
      else html+=`<input class="filter" id="artist-filter" placeholder="Find an artist on your shelf" aria-label="Filter shelf artists"><div class="artist-list">${shelf.artists.map(a=>`<a class="artist-row" data-shelf-id="${escapeHtml(a.id)}" data-filter="${escapeHtml(a.name.toLowerCase())}" href="#artist/${id(a.id)}"><span class="artist-initial">${escapeHtml(a.name[0])}</span><span><span class="artist-name">${escapeHtml(a.name)}</span><span class="artist-note">${a.album_count} ${a.album_count===1?'record':'records'} on your shelf</span></span><span class="row-arrow" aria-hidden="true">↗</span></a>`).join('')}</div>`;
      if(isVinyl())html=vinylShelf(shelf);
    }else if(view==='review'){
      const review=await api('spotify/matching/issues');
      const issues=review.issues||[];
      html='<a class="back" href="#shelf">← My shelf</a><div class="eyebrow">Your collection</div>'+
        '<h1>Albums to review.</h1><p class="intro">AudioShelf matches albums automatically. If an album needs help, retry it, choose a complete edition, or supply a Spotify album link.</p>'+
        (review.pending?'<p class="note">'+review.pending+' '+(review.pending===1?'album is':'albums are')+' awaiting background matching.</p>':'')+
        (issues.length?'<p class="matching-alert" role="status"><strong>'+issues.length+' unmatched '+(issues.length===1?'album':'albums')+'</strong> need attention.</p>'+
          issues.map(issue=>'<section class="matching-issue" aria-label="'+escapeHtml(issue.title)+' needs Spotify matching">'+
            '<div class="matching-issue-label">Needs Spotify match</div><h2>'+escapeHtml(issue.title)+'</h2>'+
            '<p class="muted">'+escapeHtml(issue.artist)+'</p><p>'+escapeHtml(issue.reason)+'</p>'+
            (issue.total_tracks?'<p class="muted">'+issue.verified_tracks+'/'+issue.total_tracks+' tracks in the closest match</p>':'<p class="muted">No verified tracklist yet</p>')+
            '<div class="actions"><button class="primary" data-action="fix-match" data-id="'+escapeHtml(issue.album_id)+'">Fix match</button>'+
            '<button class="secondary" data-action="retry-match" data-id="'+escapeHtml(issue.album_id)+'">Retry automatic matching</button>'+
            '<a class="quiet" href="#album/'+id(issue.album_id)+'">Open album ↗</a></div></section>').join(''):
          '<p class="note">No unmatched albums need attention. Newly added albums are checked in the background.</p>')+
        '<p><a class="quiet" href="#settings">Matching history and diagnostics ↗</a></p>';
    }else if(view==='listening'){
      const pile=await api('listening-pile');
      html=`<div class="eyebrow">The Listening Room</div><h1>Listening Pile.</h1><p class="intro">A little more time with records, whether they're yours or on loan.</p><div class="toolbar"><span class="count">${pile.albums.length} ${pile.albums.length===1?'record':'records'}</span><a class="secondary" href="#store">Find another record ↗</a></div>${pile.albums.length?cards(pile.albums,'listening'):empty('Your listening pile is empty.','Borrow a record from the store, or pull one from your shelf.')}`;
      if(isVinyl())html=vinylListeningPile(pile);
    }else if(view==='store'){
      if(['artist','album'].includes(key)&&mode){
        const query=decodeURIComponent(mode);
        const [artists,albums]=await Promise.all([
          api('search?q='+id(query)+'&kind=artist'),
          api('search?q='+id(query)+'&kind=album')]);
        if(generation!==routeGeneration)return;
        storeSearch={kind:'all',query,results:{artists:sortArtistsByName(artists.results),albums:albums.results}};
      }
      const shelf=await api('shelf');
      const pile=await api('listening-pile');
      if(storeSearch.results?.albums){
        const owned=new Set(shelf.albums.map(a=>a.id));
        const inPile=new Set(pile.albums.map(a=>a.id));
        for(const album of storeSearch.results.albums){
          album.on_shelf=owned.has(album.id);
          album.in_listening_pile=inPile.has(album.id);
          album.on_loan=inPile.has(album.id)&&!album.on_shelf;
        }
      }
      html=`<div class="eyebrow">A proper record store</div><h1>Find your next record.</h1><p class="intro">Explore the studio albums. Collect what you love.</p><form id="search-form" class="search-form"><input name="q" type="search" placeholder="Search artists or albums" aria-label="Search record store" required><button class="primary">Search</button></form><p class="search-hint">Original releases, in chronological order. Singles, live albums and compilations stay outside.</p><div id="search-results">${shelf.artists.length?`<h2>More from your artists</h2>${shelf.artists.map(a=>`<a class="search-result" href="#artist/${id(a.id)}/store"><strong>${escapeHtml(a.name)}</strong><small>Browse their studio albums ↗</small></a>`).join('')}`:'<p class="muted">Start with an artist you love.</p>'}</div>`;
      if(isVinyl())html=vinylStore(shelf);
    }else if(view==='artist'){
      const result=await api(`artists/${id(key)}${mode==='store'?'?store=1':''}`);
      html=`<a class="back" href="#${mode==='store'?'store':'shelf'}">← ${mode==='store'?'Record store':'My shelf'}</a><div class="eyebrow">${mode==='store'?'Studio discography':'On your shelf'}</div><h1>${escapeHtml(result.artist.name)}</h1><div class="toolbar"><span class="count">${result.albums.length} records · oldest first</span><a class="secondary" href="#artist/${id(key)}${mode==='store'?'':'/store'}">${mode==='store'?'View my shelf':'Visit record store ↗'}</a>${mode==='store'?`<button class="quiet" data-action="catalogue" data-id="${escapeHtml(key)}">Manage catalogue</button>`:''}</div>${result.albums.length?cards(result.albums):empty('There’s room for more.','Browse this artist’s record store to add their studio albums.')}`;
      if(isVinyl())html=vinylArtist(result,key,mode);
    }else if(view==='album'){
      const album=await api('albums/'+id(key));
      if(generation!==routeGeneration)return;
      html=albumPage(album);
    }
    else if(view==='settings')html=settingsPage();
    else {location.hash='shelf';return;}
    if(generation!==routeGeneration)return;
    content.innerHTML=(statusInfo.role==='view'?'<div class="note">View-only temporary access. Changes and playback are disabled.</div>':'')+html;applyPermissions(content);settingsDirty=false;
    document.title=(content.querySelector('h1')?.textContent.trim()||'AudioShelf')+' · AudioShelf';
    const navigated=renderedHash!==location.hash;
    renderedHash=location.hash;
    restoreBrowsing(generation);
    if(navigated)content.focus({preventScroll:true});if(view==='settings'){refreshArtworkCacheSettings();pollServerArtworkRefresh();pollSpotifyMatching();pollEditionAudit();loadLastfmSettings();}refreshPlayback();
    if(view==='store'&&['artist','album'].includes(key)&&mode&&!isVinyl()){
      const results=document.querySelector('#search-results');
      results.innerHTML=classicSearchResults(storeSearch.results);
      document.querySelector('#search-form input').value=storeSearch.query;
    }
  }catch(error){if(generation===routeGeneration)content.innerHTML=`<div class="error-panel"><h2>Couldn’t open this page.</h2><p>${escapeHtml(error.message)}</p><button class="secondary" data-action="retry">Try again</button> <a class="quiet" href="#settings">Settings</a>${view==='album'?` <a class="secondary" href="api/albums/${id(key)}/diagnostics" download>Download diagnostic report</a>`:''}</div>`;}
}
function applyPermissions(root){
  if(statusInfo.role!=='view'&&!offlineReadOnly)return;
  const allowed=new Set(['flip-artwork','retry','refresh-status','search-kind','shelf-view','shelf-expand-all','shelf-artist','artwork-cache-refresh','artwork-server-refresh','offline-save','offline-clear']);
  root.querySelectorAll('button[data-action]').forEach(button=>{if(!allowed.has(button.dataset.action))button.disabled=true;});
  root.querySelectorAll('form').forEach(form=>{if(form.id!=='search-form')form.querySelectorAll('input,select,button').forEach(control=>control.disabled=true);});
}
function showModal(html){
  modalContent.innerHTML=html;applyPermissions(modalContent);
  modal.setAttribute('aria-label',modalContent.querySelector('h2,h3')?.textContent||'AudioShelf dialogue');
  if(!modal.open)modal.showModal();
}
const collectionSearch=document.querySelector('#collection-search');
function searchKey(text){
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu,'').replace(/&/g,' and ').replace(/[^\p{L}\p{N}]/gu,'');
}
async function openCollectionSearch(){
  showModal(`<h2>Search my shelf</h2>
    <input type="search" id="collection-query" aria-label="Artist or album" placeholder="Artist or album" autocomplete="off">
    <div id="collection-results" aria-live="polite">Opening your shelf…</div>`);
  const input=modalContent.querySelector('#collection-query');
  const results=modalContent.querySelector('#collection-results');
  input.focus();
  results.onclick=event=>{if(event.target.closest('a'))modal.close();};
  input.onkeydown=event=>{
    if(event.key==='Enter'&&!event.isComposing)results.querySelector('a')?.click();
  };
  let shelf;
  try{shelf=await api('shelf');}
  catch(error){results.textContent=error.message;return;}
  if(!modal.open||!input.isConnected)return;
  const artists=shelf.artists.map(a=>({key:searchKey(a.name),name:a.name,url:'#artist/'+id(a.id)}));
  const albums=shelf.albums.map(a=>{
    const by=a.artists.map(artist=>artist.name).join(', ');
    return {key:searchKey(a.title),credit:searchKey(by),name:a.title,by,url:'#album/'+id(a.id)};
  });
  function render(){
    const query=searchKey(input.value);
    if(!query){results.textContent='Type an artist or album name to search your collection.';return;}
    const words=input.value.split(/\s+/).map(searchKey).filter(Boolean);
    function group(title,items){
      const matches=[];
      for(const item of items){
        const rank=item.key===query?0:item.key.startsWith(query)?1:item.key.includes(query)?2:
          words.every(word=>item.key.includes(word))?3:
          item.credit&&words.every(word=>item.key.includes(word)||item.credit.includes(word))?4:-1;
        if(rank>=0)matches.push({item,rank});
      }
      if(!matches.length)return '';
      matches.sort((a,b)=>a.rank-b.rank||a.item.name.localeCompare(b.item.name));
      return '<h3>'+title+' · '+matches.length+'</h3>'+matches.slice(0,12).map(({item})=>
        '<a class="search-result" href="'+item.url+'"><strong>'+escapeHtml(item.name)+'</strong>'+
        (item.by?'<small>'+escapeHtml(item.by)+'</small>':'')+'</a>').join('')+
        (matches.length>12?'<p>Showing the first 12. Keep typing to narrow the results.</p>':'');
    }
    results.scrollTop=0;
    results.innerHTML=(group('Artists',artists)+group('Albums',albums))||'No matches on your shelf.';
  }
  input.oninput=render;
  render();
}
collectionSearch.addEventListener('click',openCollectionSearch);
document.addEventListener('keydown',event=>{
  if(event.key!=='/'||event.ctrlKey||event.altKey||event.metaKey||event.defaultPrevented||
     collectionSearch.hidden||modal.open||event.target.closest('input,textarea,select,[contenteditable]'))return;
  event.preventDefault();
  openCollectionSearch();
});
async function albumSettings(){
  const a=currentAlbum;
  showModal('<h2>Record details</h2><p><strong>'+escapeHtml(a.title)+'</strong> · '+artistNames(a)+'</p>'+
    '<p class="muted">The best available standard edition is chosen automatically. Change any detail only if you want a different version.</p>'+
    '<details class="record-setting"><summary>Original tracklist</summary><p>'+escapeHtml(a.release_label||'Not yet selected')+'</p><button class="secondary" data-action="releases">Choose another tracklist</button></details>'+
    '<details class="record-setting"><summary>Cover artwork</summary><p>Use the automatic cover or choose another official sleeve.</p><button class="secondary" data-action="cover-editions">Choose another cover</button>'+
    '<form id="artwork-form"><label>Upload your own cover<input type="file" name="image" accept="image/jpeg,image/png,image/webp" required></label><button class="secondary">Save cover</button></form>'+
    '<button class="quiet" data-action="reset-artwork">Restore automatic cover</button></details>'+
    '<details class="record-setting"><summary>Spotify playback edition</summary><p>AudioShelf chooses a fully matched edition whenever possible.</p>'+
    '<button class="secondary" data-action="resolve">'+(a.playable?'Choose another edition':'Find matching recordings')+'</button>'+
    '<form id="mapping-form"><label>Spotify album link<input name="album" placeholder="https://open.spotify.com/album/…" required></label><button class="secondary">Use this Spotify edition</button></form></details>'+
    '<details class="record-setting"><summary>Advanced preferences & diagnostics</summary>'+
    '<form id="album-countries-form"><label>Country preference for this album<input name="countries" value="'+escapeHtml((a.release_countries||[]).join(', '))+'" placeholder="GB, US, XW, XE"></label>'+
    '<label class="check-option"><input type="checkbox" name="inherit" '+(a.release_countries===null?'checked':'')+'> Use global preferences</label><button class="secondary">Save album preferences</button></form>'+
    '<a class="secondary" href="api/albums/'+id(a.id)+'/diagnostics" download>Download diagnostic report</a></details>'+
    (a.on_shelf?'<div class="record-delete"><button class="quiet" data-action="remove">Remove from my shelf</button></div>':''));
}
document.addEventListener('error',event=>{if(event.target instanceof HTMLImageElement)event.target.classList.add('failed');},true);
document.querySelector('.close-modal').addEventListener('click',()=>modal.close());
document.querySelector('.modal-close-top').addEventListener('click',()=>modal.close());
modal.addEventListener('click',event=>{
  if(event.target!==modal)return;
  const bounds=modal.getBoundingClientRect();
  if(event.clientX<bounds.left||event.clientX>bounds.right||
     event.clientY<bounds.top||event.clientY>bounds.bottom)modal.close();
});
function releasePickerHtml(state,error=''){
  const coverMode=state.mode==='cover',adding=state.mode==='add';
  const description=coverMode
    ?'Choose a front cover without changing your tracklist or Spotify mappings.'
    :adding?'Only editions whose entire MusicBrainz tracklist can be verified on your Spotify account appear here. Choose one to add to your shelf with the matching already complete.'
    :'Only editions with every track verified on Spotify appear here. Choosing one replaces the original tracklist and its mappings.';
  return `<h2>${coverMode?'Choose album cover':adding?'Add a playable edition':'Choose a Spotify-playable tracklist'}</h2><p>${description}</p><p class="muted">Using the preferred MusicBrainz countries and formats. Each batch checks up to four editions against Spotify in your market; more may be available on later pages. <a href="#settings">Settings ↗</a></p>${state.items.map(r=>`<button class="choice ${coverMode?'cover-choice':''}" data-action="${coverMode?'choose-cover':'choose-release'}" data-id="${escapeHtml(r.id)}" ${coverMode?'':`data-spotify-id="${escapeHtml(r.spotify_album_id)}"`}>${coverMode?`<img src="api/albums/${id(state.album)}/artwork-preview/${id(r.id)}" alt="Front cover preview" loading="lazy">`:''}<span>${escapeHtml(r.title)}<small>${escapeHtml([r.country,r.date,...(r.media||[]).map(m=>`${m.format||'Audio'}: ${m['track-count']||'?'} tracks`),r.disambiguation].filter(Boolean).join(' · '))}${!coverMode?` · ✓ ${r.matched_tracks} verified Spotify tracks · ${escapeHtml(r.spotify_album_name)}`:''}</small></span></button>`).join('')}${!state.items.length&&!error?`<div class="note">${state.next!==null?'No fully matched editions in this batch. Check more MusicBrainz editions.':coverMode?'No editions match your release filters. Change the filters in Settings.':'No fully Spotify-matched editions found under your current release preferences. Try changing country/format preferences or choose a different album.'}</div>`:''}${error?`<div class="note">${escapeHtml(error)}</div>`:''}${state.next!==null||error?`<button class="secondary" data-action="load-releases">${error?'Retry checks':'Check more editions'}</button>`:''}`;
}
async function openPlayableReleasePicker(albumId,mode){
  if(mode==='cover'){
    releasePicker={album:albumId,mode,items:[],offset:0,next:0};
    showModal('<h2>Choose a front cover</h2>'+loading('Finding MusicBrainz editions…'));
    await loadReleasePage();
    return;
  }
  const previous=restoreVariantScan(albumId);
  releasePicker=previous?{...previous,mode}:{album:albumId,mode,variants:[],rejected:[],next:0,checked:0,total:0,allTotal:0,stage:'variants',running:false,paused:false,error:''};
  showModal('<h2>Choose a tracklist</h2>'+loading('Grouping MusicBrainz releases and verifying complete Spotify matches…'));
  if(releasePicker.next===null)renderVariantPicker(releasePicker);
  else await loadVariantPage();
}

// A page unload or a temporary proxy failure must not discard the albums
// already checked. The cache is short-lived, private to this browser tab and
// partitioned by AudioShelf account, market and album.
function variantScanKey(albumId){
  return 'audioshelf-tracklist-scan-v2:'+String(statusInfo.account?.id||'owner')+':'+
    String(statusInfo.spotify_market||'GB')+':'+albumId;
}
function restoreVariantScan(albumId){
  try{
    const stored=JSON.parse(sessionStorage.getItem(variantScanKey(albumId))||'null');
    if(!stored||Date.now()-stored.saved>30*60*1000)return null;
    const state=stored.state;
    if(state?.album!==albumId||!Array.isArray(state.variants)||!Array.isArray(state.rejected)||
       !Number.isSafeInteger(state.checked)||state.checked<0||
       !(state.next===null||(Number.isSafeInteger(state.next)&&state.next>=0)))return null;
    return {...state,mode:'tracks',stage:'variants',running:false,paused:false,error:''};
  }catch{return null;}
}
function saveVariantScan(state){
  try{
    sessionStorage.setItem(variantScanKey(state.album),JSON.stringify({
      saved:Date.now(),state:{album:state.album,mode:state.mode,variants:state.variants,
      rejected:state.rejected,next:state.next,checked:state.checked,total:state.total,
      allTotal:state.allTotal,stage:'variants'}
    }));
  }catch{} // Storage may be disabled or full: the live scan still works.
}
function variantRecordingKeys(variant){
  return new Set(variant.layouts.flatMap(layout=>(layout.spotify_matches||[])
    .map(match=>match.recording_signature).filter(Boolean)));
}
function combineVerifiedVariant(state,variant){
  const nextKeys=variantRecordingKeys(variant);
  const existing=state.variants.find(item=>(item.signatures||[item.signature]).includes(variant.signature)||
    [...variantRecordingKeys(item)].some(key=>nextKeys.has(key)));
  if(!existing){
    state.variants.push({...variant,signatures:[variant.signature]});
    return;
  }
  const sameTitles=(existing.signatures||[existing.signature]).includes(variant.signature);
  existing.signatures=[...new Set([...(existing.signatures||[existing.signature]),variant.signature])];
  existing.pressings+=variant.pressings;
  for(const layout of variant.layouts){
    const old=existing.layouts.find(candidate=>candidate.key===layout.key);
    // A differently printed title is the same playable recording ONLY when
    // the verified ordered Spotify IDs agree. Keep a separate physical layout
    // when no equivalent representative is available.
    if(old&&(sameTitles||(old.spotify_matches||[]).some(a=>
       (layout.spotify_matches||[]).some(b=>a.recording_signature===b.recording_signature)))){
      old.pressings+=layout.pressings;
    }else existing.layouts.push(layout);
  }
}
// Find the major musical changes, ignoring remaster suffixes, not alternate takes.
function variantTitle(title){return String(title||'').normalize('NFKC').toLocaleLowerCase().replace(/\s*[\[(]\s*(?:\d{4}\s+)?re-?master(?:ed)?(?:\s+(?:version|edition))?(?:\s+\d{4})?\s*[\])]\s*$/i,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();}
function variantDifference(a,b){
  const count=arr=>arr.reduce((m,t)=>(m.set(variantTitle(t.title),(m.get(variantTitle(t.title))||0)+1),m),new Map());
  const before=count(a),after=count(b),added=[],removed=[];
  for(const t of b){const key=variantTitle(t.title);if((after.get(key)||0)>(before.get(key)||0)){added.push(t.title);after.set(key,after.get(key)-1);}}
  for(const t of a){const key=variantTitle(t.title);if((before.get(key)||0)>(count(b).get(key)||0)){removed.push(t.title);before.set(key,before.get(key)-1);}}
  const reordered=!added.length&&!removed.length&&a.map(t=>variantTitle(t.title)).join('|')!==b.map(t=>variantTitle(t.title)).join('|');
  return {added,removed,reordered};
}
function variantSummary(reference,variant){
  if(reference===variant)return 'Preferred standard tracklist';
  const diff=variantDifference(reference.tracks,variant.tracks);
  const brief=(array,symbol,kind)=>array.length
    ?'<span class="variant-'+kind+'">'+symbol+array.length+' '+(array.length===1?'track':'tracks')+
      ': '+array.slice(0,4).map(escapeHtml).join(', ')+(array.length>4?'…':'')+'</span>'
    :'';
  return [brief(diff.added,'+','added'),brief(diff.removed,'−','removed'),
    diff.reordered?'Same songs, different running order':''].filter(Boolean).join(' · ')||'Same musical content';
}
function variantTrackPreview(variant){
  let previous=null;
  return '<ol class="variant-track-list">'+variant.tracks.map(track=>{
    const heading=previous!==track.disc_number?'<li class="variant-disc-heading">Disc '+escapeHtml(track.disc_number)+'</li>':'';
    previous=track.disc_number;
    return heading+'<li>'+escapeHtml(track.title)+'</li>';
  }).join('')+'</ol>';
}
function variantPickerHtml(state,error=''){
  const reference=state.variants[0];
  const rejected=state.rejected||[];
  const unavailable=rejected.length?'<details class="variant-unavailable"><summary>'+rejected.length+' unplayable tracklist '+(rejected.length===1?'variation':'variations')+' excluded</summary>'+rejected.map(v=>
    '<p><strong>'+v.track_count+' tracks, '+v.missing+' unverified</strong>. '+escapeHtml(v.reason||'No complete Spotify match')+
    (v.tracks?.length?'<ul>'+v.tracks.map(t=>'<li>'+escapeHtml(t.title)+' ('+escapeHtml(String(t.reason||'unknown').replaceAll('_',' '))+')</li>').join('')+'</ul>':'')+'</p>').join('')+'</details>':'';
  const finished=state.next===null;
  const progress=state.checked+' of '+(state.total||'?')+' GB, Worldwide and US releases inspected'+
    (state.allTotal>state.total?' ('+state.allTotal+' total MusicBrainz releases)':'')+
    '; '+state.variants.length+' verified tracklists. ';
  const message=finished?'Scan complete.':state.paused?'Scan paused.':state.running?'Scanning remaining eligible pressings automatically…':'Ready to scan remaining pressings.';
  const controls=finished?'':state.running&&!state.paused?
    '<button class="quiet" data-action="pause-variant-scan">Pause scan</button>':
    '<button class="secondary" data-action="load-releases">'+(error?'Retry scan':'Continue scan')+'</button>';
  return `<h2>Choose the album tracklist</h2><p>MusicBrainz pressings with the same songs in the same order are combined. <strong>Only tracklists with a complete Spotify match are selectable.</strong> See bonus tracks, omissions and changed running orders before choosing.</p><p class="muted" role="status" aria-live="polite">${progress}${message}</p>${state.variants.map((variant,index)=>`<section class="variant-option"><h3>${index===0?'Preferred verified': 'Tracklist '+(index+1)} · ${variant.track_count} tracks</h3><p class="variant-difference">${variantSummary(reference,variant)}</p><p class="muted">${variant.pressings} verified MusicBrainz ${variant.pressings===1?'release':'releases'} · ${variant.layouts.length} ${variant.layouts.length===1?'disc/side layout':'disc/side layouts'}</p><button class="secondary" data-action="select-variant" data-signature="${variant.signature}">Choose this tracklist</button><details><summary>Show the complete tracklist</summary>${variantTrackPreview(variant)}</details></section>`).join('')}${!state.variants.length&&!error?'<div class="note">No fully verified Spotify tracklists in the releases checked so far. AudioShelf '+(finished?'has finished the regional scan.':'is still scanning.')+'</div>':''}${unavailable}${error?`<div class="note">${escapeHtml(error)}</div>`:''}${controls}`;
}
function renderVariantPicker(state,error=''){
  // Preserve scroll and an expanded diagnostics panel while results arrive.
  const position=modal.scrollTop;
  const expanded=!!modalContent.querySelector('.variant-unavailable[open]');
  const expandedTracks=new Set([...modalContent.querySelectorAll('.variant-option')]
    .flatMap((section,index)=>section.querySelector('details[open]')?[index]:[]));
  modalContent.innerHTML=variantPickerHtml(state,error);
  if(expanded){const details=modalContent.querySelector('.variant-unavailable');if(details)details.open=true;}
  [...modalContent.querySelectorAll('.variant-option')].forEach((section,index)=>{
    if(expandedTracks.has(index))section.querySelector('details').open=true;
  });
  modal.scrollTop=position;
}
async function loadVariantPage(){
  const state=releasePicker,generation=routeGeneration;
  if(!state||state.mode==='cover'||state.running||state.next===null)return;
  state.running=true;state.paused=false;state.error='';
  let failures=0;
  try{
    while(state.next!==null&&!state.paused&&state.stage==='variants'&&releasePicker===state&&modal.open&&generation===routeGeneration){
      renderVariantPicker(state);
      let result;
      try{
        result=await api(`albums/${id(state.album)}/tracklist-variants?offset=${state.next}`);
        failures=0;
      }catch(error){
        // The proxy may drop a slow cold-cache request while MusicBrainz is
        // rate limiting. Retry the SAME cursor, never recounting earlier pages.
        const transient=!error.status||error.status===429||error.status>=500;
        if(transient&&failures<3&&!state.paused){
          failures++;
          state.error='Temporary interruption. Retrying the current batch ('+failures+'/3)…';
          renderVariantPicker(state,state.error);
          await new Promise(resolve=>setTimeout(resolve,Math.min(4000,600*2**(failures-1))));
          continue;
        }
        throw new Error(transient?
          'The scan was interrupted at '+state.checked+' releases. Your results are saved. Choose Retry scan to continue. '+error.message:
          error.message);
      }
      if(generation!==routeGeneration||releasePicker!==state||!modal.open||state.stage!=='variants')return;
      state.next=result.next_offset;state.total=result.total;state.allTotal=result.all_total||result.total;
      state.checked+=result.checked;
      for(const variant of result.variants)combineVerifiedVariant(state,variant);
      for(const issue of result.rejected||[]){
        const found=state.rejected.find(v=>v.signature===issue.signature);
        if(!found)state.rejected.push(issue);
        else if(issue.missing<found.missing)Object.assign(found,issue);
      }
      const playableSignatures=new Set(state.variants.flatMap(v=>v.signatures||[v.signature]));
      state.rejected=state.rejected.filter(v=>!playableSignatures.has(v.signature));
      state.error='';
      saveVariantScan(state);
      renderVariantPicker(state);
    }
  }catch(error){
    if(generation===routeGeneration&&releasePicker===state&&modal.open&&state.stage==='variants'){
      state.paused=true;state.error=error.message;
      saveVariantScan(state);
    }
  }finally{
    state.running=false;
    if(generation===routeGeneration&&releasePicker===state&&modal.open&&state.stage==='variants'){
      renderVariantPicker(state,state.error);
    }
  }
}
function variantLayoutHtml(state){
  const v=state.variants.find(item=>item.signature===state.selectedSignature);
  return `<h2>Disc and side layout</h2><p><strong>${v.track_count} tracks</strong>. Discs always remain separate. Vinyl sides are optional, and only offered when MusicBrainz has their actual A/B/C/D track numbering.</p>${v.layouts.map((layout,index)=>`<label class="variant-layout"><input type="radio" name="variant-layout" value="${index}" ${index===0?'checked':''}><span><strong>${layout.discs.length} ${layout.discs.length===1?'disc':'discs'} · ${layout.discs.map(d=>d[1]).join(' + ')} tracks</strong><small>${escapeHtml(layout.formats.join(', '))} · ${escapeHtml(layout.country||'Unknown country')}${layout.sides.length?' · Vinyl sides '+escapeHtml(layout.sides.map(s=>s.side).join('/')):''} · ${layout.pressings} ${layout.pressings===1?'pressing':'pressings'}</small></span></label>`).join('')}<label class="check-option"><input type="checkbox" id="variant-split-sides" ${v.layouts[0].sides.length?'':'disabled'}> Also allow playback by individual vinyl side</label><p class="muted" id="variant-side-note">${v.layouts[0].sides.length?'Each disc can still be played as a whole.':'Side numbers unavailable for this layout. Separate discs remain individually playable.'}</p><div class="actions"><button class="primary" data-action="match-variant">Choose verified Spotify edition</button><button class="quiet" data-action="variant-back">Back to tracklists</button></div>`;
}
function spotifyDuplicateHint(choices, choice, idField){
  const same=choices.filter(other=>other.name===choice.name&&other.track_count===choice.track_count);
  return same.length>1?' · Spotify ID '+escapeHtml(String(choice[idField]||'').slice(0,8)):'';
}
function variantMatchesHtml(state){
  return `<h2>Choose Spotify recordings</h2><p>The MusicBrainz tracklist is now fixed. Only Spotify editions matching <strong>every one of its ${state.matches[0]?.matched_tracks||''} songs</strong> are shown. Extra Spotify bonus tracks will not be queued.</p>${state.matches.map(m=>`<button class="choice" data-action="choose-release" data-id="${escapeHtml(state.selectedRelease)}" data-spotify-id="${escapeHtml(m.spotify_album_id)}"><span>${escapeHtml(m.name)}<small>✓ ${m.matched_tracks} songs verified${spotifyDuplicateHint(state.matches,m,'spotify_album_id')}</small></span></button>`).join('')}${!state.matches.length?'<div class="note">No complete Spotify match for this tracklist. Choose another version, or adjust release preferences in Settings.</div>':''}<button class="quiet" data-action="variant-back-layout">Change disc/side layout</button>`;
}

async function loadReleasePage(){
  const state=releasePicker,generation=routeGeneration;
  try{
    const result=await api(`albums/${id(state.album)}/releases?offset=${state.next??state.offset}${state.mode==='cover'?'':'&playable=1'}`);
    if(generation!==routeGeneration||releasePicker!==state||!modal.open)return;
    state.offset=state.next??state.offset;state.next=result.next_offset;
    const seen=new Set(state.items.map(r=>r.id));state.items.push(...result.releases.filter(r=>!seen.has(r.id)));
    state.items.sort((a,b)=>{for(let n=0;n<(a.preference_rank||[]).length;n++){if(a.preference_rank[n]<b.preference_rank[n])return -1;if(a.preference_rank[n]>b.preference_rank[n])return 1;}return 0;});
    modalContent.innerHTML=releasePickerHtml(state);
  }catch(error){if(generation===routeGeneration&&releasePicker===state&&modal.open)modalContent.innerHTML=releasePickerHtml(state,error.message);}
}
document.addEventListener('change',async event=>{
  const select=event.target;if(!select.matches('[data-catalogue-choice]'))return;
  select.disabled=true;
  try{await api(`albums/${id(select.dataset.id)}/catalogue`,'POST',{choice:select.value});await route();toast('Catalogue rule saved.');}
  catch(error){toast(error.message);}finally{select.disabled=false;}
});
window.addEventListener('hashchange',event=>{saveBrowsing(new URL(event.oldURL).hash);modal.close();route();});
window.addEventListener('focus',async()=>{if(statusInfo.authenticated){try{const previousInterface=statusInfo.interface;const latest=await api('status');if(accountChanged(latest)){await clearArtworkCaches();window.location.reload();return;}statusInfo=latest;applyTheme(statusInfo.theme);applyInterface(statusInfo.interface);renderTurntable();refreshPlayback(true);if(previousInterface!==statusInfo.interface&&!unsavedChanges()){await route();return;}if(location.hash==='#settings'&&!unsavedChanges()){content.innerHTML=settingsPage();applyPermissions(content);refreshArtworkCacheSettings();loadLastfmSettings();}}catch{}}});
document.addEventListener('change',event=>{
  if(!event.target.matches('input[name="variant-layout"]'))return;
  const state=releasePicker;
  const variant=state?.variants?.find(v=>v.signature===state.selectedSignature);
  const layout=variant?.layouts[Number(event.target.value)];
  const checkbox=document.querySelector('#variant-split-sides');
  const note=document.querySelector('#variant-side-note');
  if(!layout||!checkbox||!note)return;
  checkbox.checked=false;checkbox.disabled=!layout.sides.length;
  note.textContent=layout.sides.length
    ?'Split using MusicBrainz’s printed sides '+layout.sides.map(s=>s.side).join('/')+
      '. Playing full discs remains available.'
    :'No reliable A/B side numbering for this release. Discs remain individually playable.';
});
document.addEventListener('input',event=>{if(event.target.closest('#release-filters-form'))settingsDirty=true;});
document.addEventListener('input',event=>{if(event.target.id==='lastfm-filter'){lastfmFilter=event.target.value;updateLastfmList();}});
document.addEventListener('change',event=>{
  const element=event.target;
  if(element.id==='lastfm-period'){openLastfmBrowse(element.value).catch(error=>toast(error.message));return;}
  if(element.matches('[data-lastfm-id]')){if(element.checked)lastfmSelected.add(element.dataset.lastfmId);else lastfmSelected.delete(element.dataset.lastfmId);updateLastfmList();}
});
document.addEventListener('input',event=>{if(event.target.id==='artist-filter')document.querySelectorAll('.artist-row').forEach(el=>el.hidden=!el.dataset.filter.includes(event.target.value.toLowerCase()));});
document.addEventListener('submit',async event=>{
  const form=event.target;if(!['search-form','login-form','mapping-form','track-form','artwork-form','release-filters-form','album-countries-form','catalogue-series-form','catalogue-search-form','security-form','lastfm-connect-form'].includes(form.id)&&!form.matches('[data-security-form], [data-account-form]'))return;
  event.preventDefault();const button=form.querySelector('button');
  if(busyButtons.has(button))return;
  busyButtons.add(button);form.setAttribute('aria-busy','true');
  const generation=routeGeneration;
  try {
    const data=new FormData(form);
    if(form.id==='lastfm-connect-form'){
      await api('lastfm/connect','POST',{username:String(data.get('username')).trim()});
      await loadLastfmSettings();toast('ListenBrainz connected.');return;
    }
    if(form.matches('[data-account-form]')){
      const body={password:data.get('password')||'',code:data.get('code')||''};
      if(form.dataset.operation==='create')Object.assign(body,{username:data.get('username'),new_password:data.get('new_password')});
      if(form.dataset.operation==='status'){if(securityInfo?.auth_provider==='cloudflare'){delete body.password;delete body.code;}body.disabled=form.dataset.disabled==='true';}
      if(form.dataset.operation==='reset')Object.assign(body,{new_password:data.get('new_password'),reset_two_factor:data.has('reset_two_factor')});
      await api('accounts'+(form.dataset.id?'/'+id(form.dataset.id):''),form.dataset.id?'PUT':'POST',body);
      await accountSettings();toast('Account saved.');return;
    }
    if(form.matches('[data-security-form]')){
      const operation=form.dataset.operation;
      const body={password:data.get('password')||'',code:data.get('code')||'',setup_code:data.get('setup_code')||'',new_password:data.get('new_password')||undefined,role:data.get('role')||'view',hours:Number(data.get('hours')||1)};
      const result=await api('security/'+operation,'POST',body);
      if(operation==='totp/start'){
        showModal(`<h2>Set up authenticator</h2><p>Scan this QR code in your authenticator app, or enter the setup key manually. Both are secret and generated locally.</p><img class="totp-qr" src="${escapeHtml(result.qr)}" alt="Scan to add AudioShelf to your authenticator app"><code>${escapeHtml(result.secret)}</code><p><a class="secondary" href="${escapeHtml(result.uri)}">Open compatible authenticator</a></p><form data-security-form data-operation="totp/confirm">${reauthFields()}<label>Six-digit setup code<input name="setup_code" inputmode="numeric" autocomplete="one-time-code" required></label><button class="primary">Enable two-factor authentication</button></form><p>Setup expires in ten minutes. Two-factor authentication stays off until confirmed.</p>`);
      }else if(operation==='totp/confirm'){
        showModal(`<h2>Save your recovery codes</h2><p>Two-factor authentication is enabled. Store these codes in your password manager. Each works once, alongside your password. They are shown once.</p><textarea readonly aria-label="Recovery codes" rows="10">${result.recovery_codes.join('\n')}</textarea><button class="secondary" data-action="security">I have saved the codes</button>`);
        statusInfo.two_factor_enabled=true;
      }else if(operation==='support'){
        showModal(`<h2>Temporary login created</h2><p>Username: <strong>${escapeHtml(statusInfo.account.username)}</strong></p><p>Permission: ${result.role==='view'?'View only':'Changes and playback'}. Expires ${escapeHtml(new Date(result.expires*1000).toLocaleString())}.</p><label>Password, shown once<textarea readonly aria-label="Temporary support password">${escapeHtml(result.password)}</textarea></label><p>Share only this temporary password. Use the normal AudioShelf login screen over HTTPS. Access can be revoked in Security settings.</p><button class="secondary" data-action="security">Back to Security</button>`);
      }else{await securitySettings();toast('Security settings updated.');}
    }

    if(form.id==='login-form'){await api('login','POST',{username:data.get('username'),password:data.get('password'),code:data.get('code')||'',remember:data.has('remember')});location.hash='shelf';window.location.reload();}
    if(form.id==='release-filters-form'){
      const countries=String(data.get('countries')).split(',').map(c=>c.trim()).filter(Boolean);
      const result=await api('settings','PUT',{release_filters:{countries,formats:data.getAll('formats'),strict_countries:data.has('strict_countries')}});
      statusInfo.release_filters=result.release_filters;
      if(generation!==routeGeneration)return;
      content.innerHTML=settingsPage();settingsDirty=false;toast('Release filters saved.');
    }
    if(form.id==='album-countries-form'){
      const countries=data.has('inherit')?null:String(data.get('countries')).split(',').map(c=>c.trim()).filter(Boolean);
      if(countries&&!countries.length)throw new Error('Enter a country preference or use the global preferences.');
      currentAlbum=await api(`albums/${id(currentAlbum.id)}/release-countries`,'PUT',{countries});
      if(generation!==routeGeneration)return;
      await albumSettings();toast('Album preferences saved.');
    }
    if(form.id==='catalogue-series-form'){
      const text=String(data.get('series')).trim();
      const series_id=text?text.replace(/\/$/,'').split('/').pop():null;
      await api(`artists/${id(form.dataset.artist)}/series`,'PUT',{series_id});
      modal.close();await route();toast('Curated catalogue saved.');
    }
    if(form.id==='catalogue-search-form'){
      const results=document.querySelector('#catalogue-search-results');
      results.innerHTML=loading('Looking for curated catalogues…');
      try{
        const result=await api(`artists/${id(form.dataset.artist)}/catalogue-series?q=${id(String(data.get('query')).trim())}`);
        if(generation!==routeGeneration||!modal.open)return;
        results.innerHTML=result.series.length?result.series.map(s=>`<div class="catalogue-row"><span><strong>${escapeHtml(s.name)}</strong><small>${escapeHtml(s.disambiguation||'Release-group series')}</small></span><button type="button" class="secondary" data-action="pick-catalogue" data-id="${escapeHtml(s.id)}">Choose ${escapeHtml(s.name)}</button></div>`).join(''):'<p class="muted">No release-group series found. Try another name, paste a series link, or use individual album rules.</p>';
      }catch(error){results.textContent=error.message;}
    }
    if(form.id==='search-form'){
      const query=String(data.get('q')).trim();
      storeSearch={kind:'all',query,results:null};
      const resultEl=document.querySelector('#search-results');
      resultEl.innerHTML=loading('Looking through the record store…');
      const [artistData,albumData,shelfData,pileData]=await Promise.all([
        api('search?q='+id(query)+'&kind=artist'),
        api('search?q='+id(query)+'&kind=album'),api('shelf'),api('listening-pile')]);
      if(generation!==routeGeneration)return;
      const owned=new Set(shelfData.albums.map(a=>a.id));
      const inPile=new Set(pileData.albums.map(a=>a.id));
      for(const album of albumData.results){
        album.on_shelf=owned.has(album.id);
        album.in_listening_pile=inPile.has(album.id);
        album.on_loan=inPile.has(album.id)&&!album.on_shelf;
      }
      storeSearch.results={artists:sortArtistsByName(artistData.results),albums:albumData.results};
      resultEl.innerHTML=isVinyl()?vinylSearchResults():classicSearchResults(storeSearch.results);
      applyPermissions(resultEl);
    }
    if(form.id==='artwork-form'){
      const file=data.get('image');
      if(!file || file.size>5*1024*1024)throw new Error('Choose an image smaller than 5 MB.');
      const encoded=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=()=>reject(new Error('Could not read the image.'));reader.readAsDataURL(file);});
      await api(`albums/${id(currentAlbum.id)}/artwork`,'POST',{image:encoded});
      if(generation!==routeGeneration)return;
      await invalidateCachedCover(currentAlbum.id);artworkRevision=Date.now();modal.close();content.innerHTML=albumPage(currentAlbum);toast('Album cover saved.');
    }
    if(form.id==='mapping-form'){
      const result=await api(`albums/${id(currentAlbum.id)}/mapping`,'POST',{spotify_album_id:data.get('album')});
      if(generation!==routeGeneration)return;
      currentAlbum=result.album;modal.close();
      if(location.hash==='#review')await route();else content.innerHTML=albumPage(currentAlbum);
      toast(`${result.candidate.verified} of ${currentAlbum.tracks.length} tracks verified. Review any remaining tracks using Edit.`);
    }
    if(form.id==='track-form'){
      const track=await api('spotify/track?id='+id(data.get('track')));
      if(generation!==routeGeneration)return;
      const position=form.dataset.position;
      if(!confirm(`Use “${track.name}” by ${track.artists.map(a=>a.name).join(', ')} (${duration(track.duration_ms)}) for canonical track ${position}?`))return;
      const album=await api(`albums/${id(currentAlbum.id)}/tracks/${position}`,'POST',{spotify_track_id:track.id,confirmed:true});
      if(generation!==routeGeneration)return;
      currentAlbum=album;
      modal.close();content.innerHTML=albumPage(currentAlbum);toast('Track mapping saved.');
    }
  }catch(error){showError(error.message);if(form.id==='search-form'){const target=document.querySelector('#search-results');if(target)target.innerHTML=`<p class="muted">${escapeHtml(error.message)}</p>`;}}
  finally{
    busyButtons.delete(button);form.removeAttribute('aria-busy');
    if(button.isConnected&&document.activeElement===document.body&&!modal.open)button.focus({preventScroll:true});
  }
});
document.addEventListener('click',async event=>{
  const button=event.target.closest('[data-action]');
  if(!button||button.disabled||busyButtons.has(button))return;
  const action=button.dataset.action;busyButtons.add(button);button.setAttribute('aria-busy','true');
  const generation=routeGeneration;
  try {
    if(action==='retry'||action==='refresh-status')await route();
    if(action==='fix-match'){
      currentAlbum=await api('albums/'+id(button.dataset.id));
      if(generation!==routeGeneration)return;
      const a=currentAlbum;
      showModal('<h2>Fix Spotify match</h2><p><strong>'+escapeHtml(a.title)+'</strong> by '+artistNames(a)+'</p>'+
        '<p>Choose a complete playable tracklist or supply a Spotify album link. Your album stays on your shelf.</p>'+
        '<div class="actions"><button class="primary" data-action="find-playable-edition">Find matching album edition</button>'+
        (a.tracks.length?'<button class="secondary" data-action="resolve">Find Spotify recordings for these tracks</button>':'')+'</div>'+
        (a.tracks.length?'<form id="mapping-form"><label for="review-spotify-album">Or paste a Spotify album link</label>'+
          '<input id="review-spotify-album" name="album" required placeholder="https://open.spotify.com/album/…" />'+
          '<button class="secondary">Try this Spotify album</button></form>':'<p class="note">No tracklist is saved yet. Start by finding a matching album edition.</p>')+
        '<p><a href="#album/'+id(a.id)+'">Open this album to edit individual tracks ↗</a></p>');
    }
    if(action==='retry-match'){
      await api('spotify/matching/issues/'+id(button.dataset.id)+'/retry','POST');
      if(generation!==routeGeneration)return;
      await route();toast('Album queued for another automatic Spotify check.');
    }
    if(action==='interface'){const result=await api('settings','PUT',{interface:button.dataset.id});statusInfo.interface=result.interface;applyInterface(result.interface);await route();toast(`${result.interface==='vinyl'?'Vinyl':'Classic'} interface saved.`);}
    if(action==='flip-artwork')await loadAlbumBackCover(button);
    if(action==='shelf-expand-all')toggleAllShelves();
    if(action==='shelf-recent'){showRecentRecords=!showRecentRecords;await route();}
    if(action==='settings-section'){
      const section=document.getElementById('settings-'+button.dataset.target);
      if(section){section.open=true;section.scrollIntoView({behavior:'smooth',block:'start'});}
    }
    if(action==='shelf-style'){const result=await api('settings','PUT',{shelf_style:button.dataset.id});statusInfo.shelf_style=result.shelf_style;applyInterface(statusInfo.interface);await route();toast('Shelf style saved.');}
    if(action==='shelf-artist')toggleShelfArtist(button);
    if(action==='shelf-view'){shelfView=button.dataset.view;await route();}
    if(action==='now-playing-album'){
      const destination=await api('spotify/album-destination');
      if(destination.view==='album'&&destination.album_id){
        albumOrigin=destination.on_shelf?'#shelf':'#store';
        location.hash='#album/'+id(destination.album_id);
      }else if(destination.view==='store-search'){
        location.hash='#store/album/'+id(destination.query);
      }
    }
    if(action==='spotify-control')await controlSpotify(button.dataset.command);
    if(action==='native-settings'&&nativeAudioShelf())window.AudioShelfAndroid.postMessage(JSON.stringify({type:'settings'}));
    if(action==='native-wake'&&pendingPlayback){nativeWake(pendingPlayback);pendingPlayback.helperLaunched=true;}
    if(action==='offline-save')await saveOfflineShelf();
    if(action==='offline-clear'){await clearOfflineShelf();toast('Offline shelf cleared.');}
    if(action==='artwork-server-refresh')await beginServerArtworkRefresh();
    if(action==='spotify-matching-retry')await retrySpotifyMatching();
    if(action==='spotify-matching-copy')await copySpotifyMatchingReport();
    if(action==='edition-audit-start')await startEditionAudit();
    if(action==='edition-audit-copy')await copyEditionAudit();
    if(action==='artwork-cache-refresh')await refreshArtworkCacheSettings();
    if(action==='artwork-cache-preload')await preloadShelfArtwork();
    if(action==='artwork-cache-clear'){await caches.delete(artworkCacheName());await refreshArtworkCacheSettings();toast('Downloaded artwork cleared on this device.');}
    if(action==='search-kind'){searchKind=button.dataset.kind;storeSearch={kind:searchKind,query:'',results:null};await route();}
    if(action==='add'){
      const added=await api(`albums/${id(button.dataset.id)}/shelf`,'POST');
      markCollected(added.id);
      if(generation!==routeGeneration)return;
      if(location.hash.startsWith('#album/')&&currentAlbum?.id===added.id){
        currentAlbum=added;
        content.innerHTML=albumPage(added);
      }else{
        // Replace just this record's card; do not redirect or block browsing.
        const card=button.closest('.album-card');
        if(card){
          const box=document.createElement('div');
          box.innerHTML=isVinyl()?vinylCards([added],'store'):cards([added],'store');
          const replacement=box.querySelector('.album-card');
          if(replacement)card.replaceWith(replacement);
        }
      }
      toast(added.playable?'Added to your shelf.':'Added to your shelf. Spotify matching continues in the background.');
    }
    if(action==='borrow'){
      const album=await api('albums/'+id(button.dataset.id)+'/borrow','POST');
      if(generation!==routeGeneration)return;
      if(location.hash.startsWith('#album/')&&currentAlbum?.id===album.id){
        currentAlbum=album;content.innerHTML=albumPage(album);
      }else{
        const card=button.closest('.album-card');
        if(card){
          const box=document.createElement('div');
          box.innerHTML=isVinyl()?vinylCards([album],'store'):cards([album],'store');
          const next=box.querySelector('.album-card');
          if(next)card.replaceWith(next);
        }
      }
      toast(album.playable?'Borrowed to your Listening Pile.':'Borrowed to your Listening Pile. Matching in the background.');
    }
    if(action==='pile-menu'){
      const menu=button.closest('.pile-card-menu'),panel=menu?.querySelector('.pile-card-options');
      if(panel){
        panel.hidden=!panel.hidden;
        button.setAttribute('aria-expanded',String(!panel.hidden));
      }
    }
    if(action==='pile-keep'||action==='pile-return'||action==='pile-remove-card'){
      const albumId=button.dataset.id;
      if(action==='pile-keep'){
        await api('albums/'+id(albumId)+'/shelf','POST');
        await route();toast('Kept permanently on your shelf. Still in the Listening Pile.');
      }else{
        await api('albums/'+id(albumId)+'/listening-pile','DELETE');
        await route();
        toastWithUndo(action==='pile-return'?'Loan returned.':'Removed from Listening Pile.',
          ()=>api('albums/'+id(albumId)+(action==='pile-return'?'/borrow':'/listening-pile'),'POST'));
      }
    }
    if(action==='pile-add'||action==='pile-remove'||action==='return'){
      const album=await api(`albums/${id(currentAlbum.id)}/listening-pile`,
        action==='pile-add'?'POST':'DELETE');
      if(generation!==routeGeneration)return;
      currentAlbum=album;
      if(action==='return'){
        location.hash='#listening';
        toastWithUndo('Loan returned.',()=>api('albums/'+id(album.id)+'/borrow','POST'));
      }else{
        content.innerHTML=albumPage(album);
        if(action==='pile-remove')toastWithUndo('Removed from Listening Pile.',()=>api('albums/'+id(album.id)+'/listening-pile','POST'));
        else toast('Added to Listening Pile.');
      }
    }
    if(action==='keep'){
      const album=await api(`albums/${id(currentAlbum.id)}/shelf`,'POST');
      if(generation!==routeGeneration)return;
      currentAlbum=album;markCollected(album.id);content.innerHTML=albumPage(album);toast('Added to your shelf. Still in your Listening Pile.');
    }
    if(action==='lastfm-reconnect'){
      const panel=document.querySelector('#lastfm-settings');if(panel)panel.innerHTML=
      '<form id="lastfm-connect-form"><label>ListenBrainz username<input name="username" maxlength="128" required></label><button class="primary">Connect ListenBrainz</button></form>';
    }
    if(action==='lastfm-disconnect'){if(confirm('Disconnect ListenBrainz? Albums already on your shelf will stay.')){await api('lastfm/disconnect','POST');await loadLastfmSettings();}}
    if(action==='lastfm-browse')await openLastfmBrowse(lastfmPeriod);
    if(action==='lastfm-pick'){lastfmSelected=new Set(lastfmVisible().filter(a=>!a.on_shelf).slice(0,Number(button.dataset.count)).map(a=>a.id));updateLastfmList();}
    if(action==='lastfm-import'){
      const chosen=[...lastfmSelected];
      if(!chosen.length||chosen.length>250)throw new Error('Choose 1 to 250 albums per batch.');
      const result=await api('lastfm/import','POST',{ids:chosen,period:lastfmPeriod});
      modalContent.innerHTML='<h2>Adding familiar albums</h2><div id="lastfm-progress">'+lastfmJobSummary(result.job)+'</div><p>Unambiguous albums will appear on your shelf as they are processed. Background Spotify matching follows automatically once the import finishes. Review the original tracklist before first playback.</p>';
      pollLastfm();
    }
    if(action==='security')await securitySettings();
    if(action==='accounts')await accountSettings();
    if(action==='ingress-login'){await api('login/ingress','POST');location.hash='shelf';window.location.reload();}
    if(action==='devices'){
      const result=await api('spotify/devices');spotifyDevices=result.devices;devicePicker();
    }
    if(action==='open-playback-helper'||action==='open-playback-spotify'){if(pendingPlayback){pendingPlayback.until=Date.now()+60000;setTimeout(retryPendingPlayback,1500);}}
    if(action==='cancel-playback'){
      if(pendingPlayback){cancelPendingPlayback('user_cancelled');toast('Playback request cancelled.');}
      if(modal.open&&modalContent.querySelector('#playback-handoff-status'))modal.close();
    }
    if(action==='playback-devices'){const request=pendingPlayback||{album:currentAlbum,disc:null,generation:routeGeneration,chooseOnly:true};await playbackDevicePicker(request);}
    if(action==='playback-device'){
      const request=pendingPlayback,selected=spotifyDevices[Number(button.dataset.index)];
      if(!request||!selected)return;
      const result=await api('settings','PUT',{preferred_device:{id:selected.id,name:selected.name,type:selected.type}});statusInfo.preferred_device=result.preferred_device;
      if(request.chooseOnly){pendingPlayback=null;modal.close();toast('Playback device saved.');return;}
      try{await startPlayback(request,false);}catch(error){if(error.status===409||error.status===404)await playbackHandoff(request,error.message);else throw error;}
    }
    if(action==='device'){
      const selected=spotifyDevices[Number(button.dataset.index)];
      const preferred=selected?{id:selected.id,name:selected.name,type:selected.type}:null;
      const result=await api('settings','PUT',{preferred_device:preferred});
      statusInfo.preferred_device=result.preferred_device;modal.close();await route();toast('Playback device saved.');
    }
    if(action==='play'){
      // A status poll must not discard an explicit new Play. startPlayback
      // supersedes the old request, and polling checks request ownership.
      if(!statusInfo.spotify_connected)throw new Error('Connect Spotify in Settings first.');
      const disc=button.dataset.disc?(button.dataset.disc.includes(':')?button.dataset.disc:Number(button.dataset.disc)):null;
      const selectedTracks=playbackSelectionTracks(currentAlbum,disc);
      if(!selectedTracks.length)throw new Error('That disc or side has no playable tracks.');
      if(!selectedTracks.every(t=>t.verified&&t.spotify_id))throw new Error('This record is still being matched. Please try again when it is ready.');
      const request={album:currentAlbum,disc,generation};
      cancelPendingPlayback('new_playback');
      if(!statusInfo.preferred_device){await playbackDevicePicker(request);return;}
      try{await startPlayback(request);}
      catch(error){if(generation!==routeGeneration){toast(error.message);return;}if(error.status===409||error.status===404)await playbackHandoff(request,error.message);else throw error;}
    }
    if(action==='resolve'){
      if(!statusInfo.spotify_connected)throw new Error('Connect Spotify in Settings first.');
      toast('Finding the best Spotify recordings. This may take a moment…');
      const result=await api(`albums/${id(currentAlbum.id)}/resolve`,'POST');if(generation!==routeGeneration)return;currentAlbum=result.album;content.innerHTML=albumPage(currentAlbum);
      showModal(`<h2>Spotify editions</h2><p>Fully verified editions are offered first. Your existing playable selection is not changed just by opening this list. Releases with the same title are kept separate if their recordings cannot be proven identical. Bonus tracks are excluded from playback.</p>${result.candidates.map(c=>`<button class="choice" data-action="choose-mapping" data-id="${escapeHtml(c.id)}">${escapeHtml(c.name)}<small>${escapeHtml(c.release_date)}${c.edition_year?` · ${c.edition_year} remaster/mix`:""} · ${c.track_count} Spotify tracks · ${c.verified}/${currentAlbum.tracks.length} verified${spotifyDuplicateHint(result.candidates,c,'id')}</small></button>`).join('')}`);
    }
    if(action==='choose-mapping'){const result=await api(`albums/${id(currentAlbum.id)}/mapping`,'POST',{spotify_album_id:button.dataset.id});if(generation!==routeGeneration)return;modal.close();if(location.hash==='#review')await route();else content.innerHTML=albumPage(result.album);toast('Spotify edition saved.');}
    if(action==='reset-artwork'){
      await api(`albums/${id(currentAlbum.id)}/artwork`,'DELETE');
      if(generation!==routeGeneration)return;
      await invalidateCachedCover(currentAlbum.id);artworkRevision=Date.now();modal.close();content.innerHTML=albumPage(currentAlbum);toast('Automatic artwork restored.');
    }
    if(action==='album-settings')await albumSettings();
    if(action==='review'){await api(`albums/${id(currentAlbum.id)}/review`,'POST');if(generation!==routeGeneration)return;currentAlbum.canonical_reviewed=1;content.innerHTML=albumPage(currentAlbum);toast('Original tracklist confirmed.');}
    if(action==='theme'){
      const result=await api('settings','PUT',{theme:button.dataset.id});
      statusInfo.theme=result.theme;applyTheme(result.theme);
      if(generation!==routeGeneration)return;
      document.querySelectorAll('.theme-choice').forEach(choice=>choice.setAttribute('aria-pressed',String(choice.dataset.id===result.theme)));toast('Theme saved.');
    }
    if(action==='format-up'||action==='format-down'){
      settingsDirty=true;const row=button.closest('[data-format-row]');
      if(action==='format-up'&&row.previousElementSibling?.matches('[data-format-row]'))row.parentNode.insertBefore(row,row.previousElementSibling);
      if(action==='format-down'&&row.nextElementSibling)row.parentNode.insertBefore(row.nextElementSibling,row);
    }
    if(action==='catalogue'){
      showModal('<h2>Manage catalogue</h2>'+loading('Loading album classifications…'));
      const result=await api(`artists/${id(button.dataset.id)}/catalogue`);
      if(generation!==routeGeneration)return;
      modalContent.innerHTML=`<h2>Manage catalogue</h2><p>Use a curated MusicBrainz release-group series when available, or the normal studio-album rules. Individual overrides take precedence. Your shelf is kept.</p>${result.series_snapshot?`<p>Selected catalogue: <strong>${escapeHtml(result.series_snapshot.name)}</strong>. Its last successful membership snapshot is retained for temporary MusicBrainz outages.</p>`:''}<form id="catalogue-search-form" data-artist="${escapeHtml(button.dataset.id)}"><label for="catalogue-query">Find a curated catalogue</label><input id="catalogue-query" name="query" placeholder="Artist or catalogue name"><button class="secondary">Find catalogues</button></form><div id="catalogue-search-results"></div><p>Search starts with this artist’s name. A series can describe a core catalogue, regional releases, reissues or another collection. Review its purpose before saving it.</p><form id="catalogue-series-form" data-artist="${escapeHtml(button.dataset.id)}"><label for="catalogue-series">MusicBrainz series link or ID</label><input id="catalogue-series" name="series" value="${escapeHtml(result.series_id||'')}" placeholder="https://musicbrainz.org/series/…"><button class="secondary">Save curated series</button></form><p>Leave blank for the normal rules. Series members marked live, compilation or other excluded types stay outside; original soundtrack albums can be included. You can override an individual album below.</p>${result.albums.map(a=>`<div class="catalogue-row"><span><strong>${escapeHtml(a.title)}</strong><small>${year(a)} · ${escapeHtml(a.secondary_types.join(', ')||'Album')} · ${a.catalogue_included?'Included':'Excluded'}</small></span><select data-catalogue-choice data-id="${escapeHtml(a.id)}" aria-label="Catalogue rule for ${escapeHtml(a.title)}">${[['auto','Auto'],['include','Include'],['exclude','Exclude']].map(([value,label])=>`<option value="${value}" ${value===(a.catalogue_override||'auto')?'selected':''}>${label}</option>`).join('')}</select></div>`).join('')}`;
    }
    if(action==='pick-catalogue')document.querySelector('#catalogue-series').value=button.dataset.id;
    if(action==='releases'||action==='cover-editions'||action==='find-playable-edition'){
      await openPlayableReleasePicker(currentAlbum.id,action==='cover-editions'?'cover':'tracks');
    }
    if(action==='load-releases'){
      if(releasePicker?.mode==='cover')await loadReleasePage();
      else if(releasePicker){releasePicker.paused=false;releasePicker.error='';await loadVariantPage();}
    }
    if(action==='pause-variant-scan'&&releasePicker){
      releasePicker.paused=true;
      renderVariantPicker(releasePicker);
    }
    if(action==='select-variant'){
      if(!releasePicker)return;
      releasePicker.selectedSignature=button.dataset.signature;
      releasePicker.stage='layout';modalContent.innerHTML=variantLayoutHtml(releasePicker);
    }
    if(action==='variant-back'){
      if(releasePicker){
        releasePicker.stage='variants';renderVariantPicker(releasePicker);
        if(!releasePicker.paused&&!releasePicker.running&&releasePicker.next!==null)void loadVariantPage();
      }
    }
    if(action==='variant-back-layout'){
      if(releasePicker){releasePicker.stage='layout';modalContent.innerHTML=variantLayoutHtml(releasePicker);}
    }
    if(action==='match-variant'){
      const state=releasePicker;
      if(!state)throw new Error('Choose a tracklist first.');
      const variant=state.variants.find(v=>v.signature===state.selectedSignature);
      const selected=document.querySelector('input[name="variant-layout"]:checked');
      const layout=variant?.layouts[Number(selected?.value)];
      if(!layout)throw new Error('Choose a disc layout.');
      state.selectedRelease=layout.release_id;
      state.splitSides=layout.sides.length>0&&!!document.querySelector('#variant-split-sides')?.checked;
      // Already verified when shown. Final selection also rechecks before saving.
      state.matches=layout.spotify_matches||[];
      if(!state.matches.length)throw new Error('This layout has no verified Spotify edition. Inspect more pressings.');
      state.stage='matches';modalContent.innerHTML=variantMatchesHtml(state);
    }
    if(action==='choose-cover'){
      await api(`albums/${id(currentAlbum.id)}/artwork-release`,'POST',{release_id:button.dataset.id});
      if(generation!==routeGeneration)return;
      await invalidateCachedCover(currentAlbum.id);artworkRevision=Date.now();modal.close();content.innerHTML=albumPage(currentAlbum);toast('Edition cover saved.');
    }
    if(action==='choose-release'){
      const state=releasePicker;
      if(!state||!button.dataset.spotifyId)return;
      if(state.mode==='tracks'&&!confirm('Replace the original tracklist and its Spotify mappings with this fully matched edition?'))return;
      const album=await api(`albums/${id(state.album)}/${state.mode==='add'?'shelf':state.mode==='borrow'?'borrow':'release'}`,'POST',
        {release_id:button.dataset.id,spotify_album_id:button.dataset.spotifyId,confirmed:true,
          split_sides:!!state.splitSides});
      if(generation!==routeGeneration)return;
      modal.close();if(state.mode==='add')markCollected(album.id);
      if(state.mode==='add'||state.mode==='borrow'){
        toast(state.mode==='borrow'?`${album.title} is now on loan in your Listening Pile.`:`${album.title} added to your shelf, with every track matched on Spotify.`);
        if(location.hash.startsWith('#album/')){currentAlbum=album;content.innerHTML=albumPage(album);}
        else await route();
      }else{
        currentAlbum=album;
        if(location.hash==='#review')await route();else content.innerHTML=albumPage(album);
        toast('Original tracklist and all Spotify mappings updated.');
      }
    }
    if(action==='track'){
      const track=currentAlbum.tracks.find(t=>t.position===Number(button.dataset.position));
      showModal(`<h2>Choose the recording</h2><p>Canonical track ${track.position}: <strong>${escapeHtml(track.title)}</strong> (${duration(track.duration_ms) || 'duration unknown'}).<br>Paste its Spotify track link. Check the recording in the confirmation before saving.</p><form id="track-form" data-position="${track.position}"><input name="track" placeholder="https://open.spotify.com/track/…" aria-label="Spotify track link" required><button class="primary">Preview and confirm</button></form>`);
    }
    if(action==='remove'){
      await api(`albums/${id(currentAlbum.id)}/shelf`,'DELETE');await invalidateCachedCover(currentAlbum.id);if(generation!==routeGeneration)return;currentAlbum.on_shelf=0;markCollected(currentAlbum.id,false);modal.close();content.innerHTML=albumPage(currentAlbum);toast('Removed from your shelf. The mapping is kept if you add it again.');
    }
    if(action==='connect'){
      const popup=nativeAudioShelf()?null:window.open('about:blank','_blank');
      try{const result=await api('spotify/connect','POST');if(nativeAudioShelf())location.href=result.url;else if(popup)popup.location.replace(result.url);else showModal(`<h2>Connect Spotify</h2><a class="primary" href="${escapeHtml(result.url)}" target="_blank" rel="noopener">Continue to Spotify</a>`);}catch(error){if(popup)popup.close();throw error;}
    }
    if(action==='disconnect'){await api('spotify/disconnect','POST');await route();toast('Spotify disconnected. Your shelf is unchanged.');}
    if(action==='logout'){const result=await api('logout','POST');await clearArtworkCaches();await clearOfflineShelf();if(result.logout_url){location.assign(result.logout_url);return;}location.hash='shelf';window.location.reload();}
    if(action==='backup'){
      const response=await api('backup','POST');const blob=await response.blob();const url=URL.createObjectURL(blob);
      const link=document.createElement('a');link.href=url;link.download='audioshelf-backup.db';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);toast('Database backup downloaded.');
    }
  }catch(error){showError(error.message);}
  finally{
    busyButtons.delete(button);button.removeAttribute('aria-busy');
    if(button.isConnected&&document.activeElement===document.body&&!modal.open)button.focus({preventScroll:true});
  }
});
let lastNativeMediaAt=0;
if(typeof window!=='undefined')window.addEventListener('audioshelf-native-playback',()=>{
  const now=Date.now();if(now-lastNativeMediaAt<300)return;
  lastNativeMediaAt=now;if(!offlineReadOnly)refreshPlayback(true);
});
route().finally(()=>checkForUpdates());
if('serviceWorker' in navigator && !document.baseURI.includes('/hassio_ingress/')) {
  const workerURL=new URL('sw.js',document.baseURI);workerURL.searchParams.set('v',loadedAssets);
  navigator.serviceWorker.register(workerURL,{updateViaCache:'none'}).then(registration=>{workerRegistration=registration;registration.update().catch(()=>{});}).catch(()=>{});
  navigator.serviceWorker.addEventListener('message',event=>{if(event.data?.type==='audioshelf-update')checkForUpdates();});
}
