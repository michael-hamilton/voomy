import React, { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { Icon, Logo, Spin, fmt, FRAMES, whenSprite, spriteStyle, useMedia } from './ui.jsx';
import Controls from './player.jsx';
import { parseVr, joinVr, guessVr, vrLabel, PROJ_LABEL, LAYOUT_LABEL, DEFAULT_VR } from './vrformat.js';

const VrStage = lazy(() => import('./vr.jsx')); // three.js is only fetched when a VR video is opened

// Server reachability, shared by the whole app: any request that can't reach the server flips it, any success clears it.
let netDown = false;
const netSubs = new Set();
const setNet = (down) => { if (down !== netDown) { netDown = down; netSubs.forEach((f) => f(down)); } };
const useNetDown = () => {
  const [d, setD] = useState(netDown);
  useEffect(() => { netSubs.add(setD); return () => netSubs.delete(setD); }, []);
  return d;
};
const gone = (r) => r.status === 502 || r.status === 503 || r.status === 504; // a proxy in front of a stopped server

const api = (p, method = 'GET', body) =>
  fetch('/api' + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
    .then((r) => {
      if (gone(r)) { setNet(true); throw new Error('server unreachable'); }
      setNet(false);
      if (r.status === 401) { window.dispatchEvent(new Event('voomy-signed-out')); return new Promise(() => {}); } // Root shows the sign-in screen; no page reload
      return r.json().then((j) => { remember(j); return j; });
    }, (e) => { setNet(true); throw e; });

// Videos the app has already seen (lists, related, details): the watch page opens with these instantly, then refreshes in the background
const videoCache = new Map(), relatedCache = new Map(), listCache = new Map();
const isVideo = (x) => x && typeof x === 'object' && typeof x.id === 'number' && typeof x.title === 'string' && 'duration' in x;
function remember(j) {
  if (Array.isArray(j)) j.forEach((x) => isVideo(x) && videoCache.set(x.id, x));
  else if (j && Array.isArray(j.items)) j.items.forEach((x) => isVideo(x) && videoCache.set(x.id, x));
  else if (isVideo(j)) videoCache.set(j.id, j);
  if (videoCache.size > 3000) videoCache.delete(videoCache.keys().next().value);
}
const cacheSet = (m, k, val, max = 60) => { m.delete(k); m.set(k, val); if (m.size > max) m.delete(m.keys().next().value); };

// The default library order is shuffled but fixed for the whole day (changes at local midnight).
const daySeed = () => { const d = new Date(); return d.getFullYear() * 372 + (d.getMonth() + 1) * 31 + d.getDate(); };

const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
// Resolution label from pixel size; 4K and up get a star
const resInfo = (v) => {
  const w = v.width || 0, h = v.height || 0;
  if (!w || !h) return null;
  const L = Math.max(w, h), S = Math.min(w, h);
  if (L >= 7000 || S >= 4000) return { text: '8K', star: true };
  if (L >= 3600 || S >= 2000) return { text: '4K', star: true };
  if (S >= 1400) return { text: '1440p' };
  if (S >= 1000 || L >= 1800) return { text: '1080p' };
  if (S >= 700 || L >= 1200) return { text: '720p' };
  if (S >= 460) return { text: '480p' };
  return { text: `${S}p` };
};
const Res = ({ v, inline }) => {
  const r = resInfo(v);
  return r ? <span className={(inline ? 'res inline' : 'res') + (r.star ? ' top' : '')}>{r.star && <Icon name="star" size={11} />}{r.text}</span> : null;
};
const WIDE = '(min-width: 900px)';
// Per-device choices (theme, thumbnail size)
const getPref = (k, d) => { try { return localStorage.getItem(k) || d; } catch { return d; } };
const setPref = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };
const THEMES = [['velvet', 'Velvet', '#160d12'], ['violet', 'Violet', '#0f0d17']];
const applyTheme = (t) => {
  document.documentElement.dataset.theme = t; setPref('voomy-theme', t);
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', (THEMES.find((x) => x[0] === t) || THEMES[0])[2]);
};
const PER = 30;
// "Today 5:12 AM", "Yesterday 9:40 PM", "Dec 3, 8:15 PM", or with the year for older ones
const fmtWhen = (ms) => {
  const d = new Date(ms), now = new Date(), t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return `today ${t}`;
  if (diff === 1) return `yesterday ${t}`;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' }) + ', ' + t;
};
const thumbAt = new Map(); // id -> thumbnail version, so the watch page can show the same (cached) image instantly
const thumb = (v) => { thumbAt.set(v.id, v.thumb_at || 0); return `/thumbs/${v.id}.jpg?v=${v.thumb_at || 0}`; };
// a performer's picture: the photo saved for them, otherwise the thumbnail of one of their videos
const pphoto = (p) => (p.photo_at ? `/api/performers/${p.id}/photo?v=${p.photo_at}` : thumb({ id: p.vid, thumb_at: p.thumb_at }));
const parseHash = () => { const m = location.hash.match(/^#\/watch\/(\d+)/); return m ? Number(m[1]) : null; };
// Where you were in the library (tab, tag/performer/search, page, scroll) survives a page reload, so closing a video
// always returns to the same place even if the phone's browser reloaded the app while the video was open.
const NAV = 'voomy-nav';
const readNav = () => { try { return JSON.parse(sessionStorage.getItem(NAV)) || {}; } catch { return {}; } };

function Library({ onLogout, justIn }) {
  const drive = useDrive();
  const [saved] = useState(readNav);
  const [watchId, setWatchId] = useState(parseHash);
  const navigated = useRef(false);
  const scrollY = useRef(saved.y || 0);
  useEffect(() => {
    const h = () => setWatchId(parseHash());
    window.addEventListener('hashchange', h);
    return () => window.removeEventListener('hashchange', h);
  }, []);
  useEffect(() => { if (watchId == null) { const y = scrollY.current; requestAnimationFrame(() => window.scrollTo(0, y)); } }, [watchId]);
  // From the library a video is pushed onto history; moving between videos (related list) replaces the entry,
  // so closing (or the browser's back) always returns to the library no matter how many videos you chained.
  const openVideo = (id, fromWatch) => {
    if (fromWatch && watchId != null) { location.replace(`#/watch/${id}`); return; }
    scrollY.current = window.scrollY; navigated.current = true; location.hash = `/watch/${id}`;
  };
  const closeVideo = () => { if (navigated.current) { navigated.current = false; history.back(); } else { history.replaceState(null, '', location.pathname); setWatchId(null); } };
  const pickTag = (t) => { scrollY.current = 0; setSel([t]); setPerformer(''); setView('all'); setQ(''); setDq(''); closeVideo(); };
  const pickPerformer = (n) => { scrollY.current = 0; setPerformer(n); setSel([]); setView('people'); setQ(''); setDq(''); if (watchId != null) closeVideo(); else window.scrollTo(0, 0); };
  const wide = useMedia(WIDE);
  const [filters, setFilters] = useState(false); // phone: the tag sheet
  const [big, setBig] = useState(() => getPref('voomy-size', 'small') === 'big'); // larger thumbnails, fewer per row
  const goHome = () => { setFilters(false); setView('all'); setQ(''); setDq(''); setSel([]); setPerformer(''); setPl(null); setShuffleKey((k) => k + 1); setSeed(daySeed()); setPageState({ key: '', n: 1 }); window.scrollTo(0, 0); };
  // per-device preference (phone and desktop can differ)
  const [autoplay, setAutoplay] = useState(() => { try { return localStorage.getItem('voomy-autoplay') === '1'; } catch { return false; } });
  const setAuto = (on) => { setAutoplay(on); try { localStorage.setItem('voomy-autoplay', on ? '1' : '0'); } catch { /* ignore */ } };
  const [view, setView] = useState(saved.view || 'all'); // all | fav | pl | people | settings
  const [startTab, setStartTab] = useState(''); // settings tab to open first
  const [q, setQ] = useState(saved.q || '');
  const [dq, setDq] = useState(saved.q || '');
  const [sel, setSel] = useState(saved.sel || []); // selected tags (all must match)
  const [performer, setPerformer] = useState(saved.performer || ''); // selected performer (one at a time)
  const [performers, setPerformers] = useState([]);
  const [pageState, setPageState] = useState(saved.pageState || { key: '', n: 1 });
  const [featured, setFeatured] = useState([]);
  const [shuffleKey, setShuffleKey] = useState(0);
  const [seed, setSeed] = useState(daySeed);
  const [editMode, setEditMode] = useState(false); // playlist edit: multi-select + remove
  const [picked, setPicked] = useState([]);
  const [bulk, setBulk] = useState(null); // which bulk dialog is open: 'tags' | 'performers' | 'collection' | 'delete'
  const [bulkMsg, setBulkMsg] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [plModal, setPlModal] = useState(null); // 'new' | 'delete' | null
  const [sort, setSort] = useState(saved.sort || 'random');
  const [res, setRes] = useState({ key: null, items: [], total: 0 }); // the results, tagged with the query they answer
  const latestKey = useRef(null);
  const [tags, setTags] = useState([]);
  const [tagVer, setTagVer] = useState(0);
  const [playlists, setPlaylists] = useState([]);
  const [playlistsLoaded, setPlLoaded] = useState(false);
  const [pl, setPl] = useState(saved.pl || null);
  const [scan, setScan] = useState(null);

  useEffect(() => { const t = setTimeout(() => setDq(q), 250); return () => clearTimeout(t); }, [q]);

  const loadMeta = useCallback(() => { setTagVer((v) => v + 1); api('/performers').then(setPerformers); api('/playlists').then((l) => { setPlaylists(l); setPlLoaded(true); }); }, []);
  // plain library (no search, tags or performer): always the day's shuffle, and the sort control is hidden
  const plain = view === 'all' && !dq && !sel.length && !performer;
  const eSort = plain ? 'random' : sort;
  const filterKey = JSON.stringify([dq, sel, performer, eSort, view, pl?.id]);
  const page = pageState.key === filterKey ? pageState.n : 1; // any filter change returns to page 1
  const setPage = (n) => { setPageState({ key: filterKey, n }); window.scrollTo(0, 0); };
  const listParams = (view === 'pl' && !pl) || (view === 'people' && !performer) ? null : (() => {
    const p = new URLSearchParams({ q: dq, tags: view === 'pl' || view === 'people' ? '' : sel.join(','), sort: eSort, seed, limit: PER, offset: (page - 1) * PER });
    if (view === 'fav') p.set('fav', '1');
    if (view === 'people' && performer) p.set('performer', performer);
    if (view === 'pl') p.set('playlist', pl.id);
    return p.toString();
  })();
  const listKey = listParams === null ? 'none' : listParams;
  const load = useCallback(() => {
    latestKey.current = listKey;
    if (listParams === null) { setRes({ key: 'none', items: [], total: 0 }); return; }
    const hit = listCache.get(listKey); // seen before: show it at once, refresh underneath
    if (hit) setRes({ key: listKey, ...hit });
    api('/videos?' + listParams).then((r) => {
      if (!r || !r.items) return;
      cacheSet(listCache, listKey, { items: r.items, total: r.total });
      if (latestKey.current === listKey) setRes({ key: listKey, items: r.items, total: r.total }); // ignore answers to an older question
    }).catch(() => {});
  }, [listKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = res.key === listKey; // are these results the ones for what's on screen?
  const videos = current ? res.items : [];
  const total = current ? res.total : 0;
  const loaded = current;

  const showFeatured = view === 'all' && !sel.length && !performer && !dq && page === 1;
  useEffect(() => {
    if (!showFeatured) return;
    api(`/videos?sort=random&limit=6&seed=${Math.floor(Math.random() * 1e6)}`).then((r) => setFeatured(r.items));
  }, [showFeatured, shuffleKey]);

  useEffect(() => { // remember where we are
    try { sessionStorage.setItem(NAV, JSON.stringify({ view: view === 'settings' ? 'all' : view, q: dq, sel, performer, sort, pl, pageState, y: scrollY.current })); } catch { /* ignore */ }
  }, [view, dq, sel, performer, sort, pl, pageState, watchId]);
  useEffect(load, [load]);
  useEffect(() => { // a collection that no longer exists goes back to the grid of collections
    if (view === 'pl' && pl && playlistsLoaded && !playlists.some((p) => p.id === pl.id)) setPl(null);
  }, [view, pl, playlists]); // eslint-disable-line
  useEffect(() => { setEditMode(false); setPicked([]); setBulkMsg(''); }, [view, pl?.id, performer]);
  useEffect(loadMeta, [loadMeta]);
  useEffect(() => { // tag counts follow the selection (and the Favorites tab)
    let alive = true;
    const p = new URLSearchParams({ selected: sel.join(',') }); if (view === 'fav') p.set('fav', '1');
    api('/tags?' + p).then((t) => alive && Array.isArray(t) && setTags(t)).catch(() => {});
    return () => { alive = false; };
  }, [sel, view, tagVer]); // eslint-disable-line

  // poll scan status while running
  useEffect(() => {
    const busy = !!scan?.running, fixing = !!scan?.repair;
    if (!busy && !fixing) return;
    let n = 0;
    const t = setInterval(() => api('/scan').then((s) => {
      setScan(s); n++;
      if (!s.running && busy) { load(); loadMeta(); } // the import part is done: show what came in
      else if (!s.running && (!s.repair || n % 8 === 0)) { load(); if (!s.repair) loadMeta(); } // thumbnails keep arriving: refresh now and then
    }), 1000);
    return () => clearInterval(t);
  }, [scan?.running, !!scan?.repair, load, loadMeta]);
  useEffect(() => { api('/scan').then(setScan); }, []);

  const startScan = () => api('/scan', 'POST').then(() => setScan({ running: true, found: 0, done: 0 }));
  const refresh = () => { load(); loadMeta(); };
  const createPlaylist = async (name) => {
    const p = await api('/playlists', 'POST', { name });
    setPlaylists(await api('/playlists')); setPl(p); setPlModal(null); window.scrollTo(0, 0);
  };
  const deletePlaylist = async () => {
    await api('/playlists/' + pl.id, 'DELETE');
    const list = await api('/playlists');
    setPlaylists(list); setPl(null); setPlModal(null);
  };
  const togglePick = (id) => setPicked((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const allFav = picked.length > 0 && videos.filter((v) => picked.includes(v.id)).every((v) => v.favorite);
  const applyBulk = async (body, done) => {
    setBulkBusy(true); setBulk(null);
    try { await api('/videos/bulk', 'POST', { ids: picked, ...body }); setBulkMsg(`${done} (${picked.length} video${picked.length === 1 ? '' : 's'})`); loadMeta(); load(); }
    catch { setBulkMsg('Couldn’t save the changes. Try again.'); }
    setBulkBusy(false);
  };
  const bulkFav = () => applyBulk({ favorite: !allFav }, allFav ? 'Removed from favorites' : 'Added to favorites');
  const removePicked = async () => {
    if (!pl || !picked.length) return;
    await api(`/playlists/${pl.id}/videos/remove`, 'POST', { videoIds: picked });
    const emptied = videos.every((v) => picked.includes(v.id));
    setPicked([]); loadMeta();
    if (emptied && page > 1) setPage(page - 1); else load();
  };

  if (watchId != null)
    return <Watch id={watchId} playlists={playlists} pl={view === 'pl' ? pl : null} autoplay={autoplay}
      onBack={closeVideo} onOpen={(id) => openVideo(id, true)} onTag={pickTag} onPerformer={pickPerformer} onChange={refresh} />;

  const switchTo = (k) => {
    if (k === view && !performer && !pl) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; } // tapping the tab you're on goes back to the top
    setView(k); setStartTab(''); setPerformer(''); if (k === 'pl') setPl(null);
    if (k === 'people') setSel([]);
    if (!(k === 'all' && view === 'fav') && !(k === 'fav' && view === 'all')) { setQ(''); setDq(''); } // a search carries over between Library and Favorites only
    window.scrollTo(0, 0);
  };
  const toggleTag = (t) => setSel((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]));
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const tagTitle = sel.map(cap).join(' & ');
  const heading = view === 'pl' ? (pl ? pl.name : 'Collections')
    : view === 'people' ? (performer || 'Performers')
    : view === 'fav' ? (sel.length ? `Favorite ${tagTitle} videos` : 'Favorites')
    : sel.length ? `${tagTitle} videos` : 'All videos';
  const collPicking = view === 'pl' && !pl; // the grid of collections
  const picking = (view === 'people' && !performer) || collPicking; // a grid of tiles instead of videos
  const colls = playlists.filter((p) => p.name.toLowerCase().includes(dq.trim().toLowerCase()));
  const person = performers.find((p) => p.name === performer);
  const people = performers.filter((p) => p.name.toLowerCase().includes(dq.trim().toLowerCase()));
  const pages = Math.max(1, Math.ceil(total / PER));

  const tagged = view === 'all' || view === 'fav'; // the pages that can be filtered by tag
  const selecting = editMode && !picking && view !== 'settings' && view !== 'history';
  const TABS = [['all', 'library', 'Library'], ['fav', 'heart', 'Favorites'], ['pl', 'stack', 'Collections'], ['history', 'clock', 'History'], ['people', 'user', 'Performers']];
  const tabs = (wide ? [...TABS, ['settings', 'gear', 'Settings']] : TABS).map(([k, icon, label]) => (
    <button key={k} className={view === k ? 'on' : ''} aria-current={view === k ? 'page' : undefined} onClick={() => switchTo(k)}><Icon name={icon} size={wide ? 20 : 23} /><span>{label}</span></button>
  ));
  const brand = <button className="brand" onClick={goHome} aria-label="Home"><Logo size={30} /><span>voomy</span></button>;
  // phone: the tags in use first, then the most common ones; the button opens the full list
  const rail = [...sel.map((n) => tags.find((t) => t.name === n) || { name: n }), ...tags.filter((t) => !sel.includes(t.name)).sort((x, y) => y.n - x.n)].slice(0, 16);

  return (
    <div className={'app' + (wide ? ' wide' : '') + (selecting ? ' selecting' : '')}>
      {wide && (
        <aside className="side">
          {brand}
          <nav>{tabs}</nav>
          {tagged && <div className="sidetags"><h2>Tags</h2><TagList tags={tags} selected={sel} onToggle={toggleTag} onClear={() => setSel([])} /></div>}
          <button className="logout" onClick={onLogout}><Icon name="logout" size={18} />Log out</button>
        </aside>
      )}
      <div className="page">
      <TopBar>
        {!wide && brand}
        {view !== 'settings' && view !== 'history' ? (
          <label className="searchbox">
            <Icon name="search" size={18} />
            <input type="search" placeholder={collPicking ? 'Search collections' : picking ? 'Search performers' : wide ? 'Search titles, tags and performers' : 'Search'} aria-label="Search" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} enterKeyHint="search" autoCapitalize="none" autoCorrect="off" />
            {q && <button type="button" className="clearq" aria-label="Clear search" onMouseDown={(e) => e.preventDefault()} onClick={(e) => { setQ(''); e.currentTarget.parentElement.querySelector('input')?.focus(); }}><Icon name="x" size={16} /></button>}
          </label>
        ) : <span className="grow" />}
        {!wide && <button className={view === 'settings' ? 'iconbtn on' : 'iconbtn'} onClick={() => switchTo('settings')} aria-label="Settings"><Icon name="gear" size={23} /></button>}
      </TopBar>
      <HttpsNotice onOpen={() => { setStartTab('playback'); setView('settings'); }} />
      {scan?.running ? <ScanBar scan={scan} /> : scan?.repair && <RepairBar r={scan.repair} />}
      <DriveNote drive={drive} />
      {res.key === null && drive.state === 'awake' && !drive.ready && <LoadingNote justIn={justIn} />}

      {view === 'settings' ? (
        <Settings startTab={startTab} autoplay={autoplay} onAutoplay={setAuto} scan={scan} onScan={startScan} onDirsChanged={() => setScan({ running: true, found: 0, done: 0 })} onLogout={onLogout} />
      ) : view === 'history' ? (
        <div className="content"><History onOpen={openVideo} /></div>
      ) : (
          <div className={big ? 'content large' : 'content'}>
            {!wide && tagged && tags.length > 0 && (
              <div className="rail" role="group" aria-label="Filter by tag">
                <button className={sel.length ? 'chip filterbtn on' : 'chip filterbtn'} onClick={() => setFilters(true)} aria-label="All tags"><Icon name="sliders" size={18} />{sel.length ? sel.length : 'Tags'}</button>
                {rail.map((t) => <button key={t.name} className={sel.includes(t.name) ? 'chip on' : 'chip'} aria-pressed={sel.includes(t.name)} onClick={() => toggleTag(t.name)}>{t.name}{sel.includes(t.name) && <Icon name="x" size={14} />}</button>)}
              </div>
            )}
            {showFeatured && featured.length === 0 && (
              <section className="featured"><div className="shead"><h2>Random picks</h2></div><div className="hrow">{Array.from({ length: 6 }, (_, i) => <div key={i} className="skel pan" />)}</div></section>
            )}
            {showFeatured && featured.length > 0 && (
              <section className="featured">
                <div className="shead">
                  <h2>Random picks</h2>
                  <button className="chip" onClick={() => setShuffleKey((k) => k + 1)}><Icon name="shuffle" size={16} />Shuffle</button>
                </div>
                <div className="hrow">
                  {featured.map((v) => <Card key={v.id} v={v} onOpen={openVideo} pan />)}
                </div>
              </section>
            )}

            {(() => {
              const sortSel = !plain && !picking && (
                <select value={sort} onChange={(e) => { if (e.target.value === 'random') setSeed(Math.floor(Math.random() * 1e6)); setSort(e.target.value); }} aria-label="Sort">
                  <option value="random">Shuffle</option>
                  <option value="new">{view === 'pl' ? 'Collection order' : 'Newest'}</option>
                  <option value="name">Name</option>
                  <option value="long">Longest</option>
                  <option value="recent">Recently played</option>
                </select>
              );
              const sizeBtn = !picking && total > 0 && !editMode && <button className="iconbtn sizebtn" aria-label={big ? 'Smaller thumbnails' : 'Larger thumbnails'} title={big ? 'Smaller thumbnails' : 'Larger thumbnails'} onClick={() => { setBig(!big); setPref('voomy-size', big ? 'small' : 'big'); }}><Icon name={big ? 'small' : 'big'} size={20} /></button>;
              const editBtn = !picking && (editMode ? wide : total > 0) && <button className={editMode ? 'chip on editbtn' : 'chip editbtn'} onClick={() => { setEditMode(!editMode); setPicked([]); setBulkMsg(''); }}>{editMode ? 'Done' : 'Select'}</button>;
              const inPerformer = view === 'people' && performer, inPlaylist = view === 'pl' && pl;
              if (inPerformer || inPlaylist) return (
                <div className="collhead">
                  <div className="collmain">
                    {inPerformer ? (person ? <img className="collimg" src={pphoto(person)} alt="" /> : <span className="collimg ph"><Icon name="user" size={30} /></span>)
                      : <span className="collimg sq"><Collage covers={playlists.find((p) => p.id === pl.id)?.covers} /></span>}
                    <div className="colltext">
                      <h2 className="heading big">{heading}</h2>
                      <span className="dim">{loaded ? `${total} video${total === 1 ? '' : 's'}` : '\u00a0'}</span>
                    </div>
                  </div>
                  {(inPerformer || inPlaylist || editBtn || sortSel) && (
                    <div className="collrow">
    {inPerformer && <button className="chip backchip" onClick={() => setPerformer('')} aria-label="All performers"><Icon name="back" size={16} />Performers</button>}
    {inPlaylist && <button className="chip backchip" onClick={() => { setPl(null); window.scrollTo(0, 0); }} aria-label="All collections"><Icon name="back" size={16} />Collections</button>}
                      <div className="collactions">{inPlaylist && editMode && <button className="chip ghostdanger" onClick={() => setPlModal('delete')}>Delete collection</button>}{wide && sizeBtn}{editBtn}{!editMode && sortSel}</div>
                    </div>
                  )}
                </div>
              );
              return (
                <div className="toolbar">
                  <h2 className="heading">{heading}<small>{collPicking ? (playlistsLoaded ? colls.length : '') : picking ? people.length : loaded ? total : ''}</small></h2>
                  {collPicking && <button className="primary newpl" onClick={() => setPlModal('new')}><Icon name="plus" size={18} />New<span className="long"> collection</span></button>}
                  {!editMode && sortSel}{sizeBtn}{editBtn}
                </div>
              );
            })()}
            {selecting && (
              <div className="editbar" role="toolbar" aria-label="Bulk edit">
                <div className="editcount">
                  <b className="dim">{picked.length} selected</b>
                  <button className="chip" onClick={() => setPicked(videos.length && picked.length === videos.length ? [] : videos.map((v) => v.id))}>{videos.length && picked.length === videos.length ? 'Clear' : 'Select all'}</button>
                  {!wide && <button className="chip donebtn" onClick={() => { setEditMode(false); setPicked([]); setBulkMsg(''); }}>Done</button>}
                </div>
                <div className="bulkbtns">
                  {[['tag', 'Tags', () => setBulk('tags')], ['user', 'Performers', () => setBulk('performers')], ['heart', allFav ? 'Unfavorite' : 'Favorite', bulkFav], ['stack', 'Collection', () => setBulk('collection')],
                    ...(view === 'pl' && pl ? [['minus', 'Remove', removePicked, '', 'Remove from collection']] : []), ['trash', 'Delete', () => setBulk('delete'), 'rmt']].map(([ic, label, fn, cls = '', title]) => (
                    <button key={ic} className={cls} title={title} aria-label={title} disabled={!picked.length || bulkBusy} onClick={fn}><Icon name={ic} size={21} /><span>{label}</span></button>
                  ))}
                </div>
                {bulkMsg && <span className="bulkmsg" role="status">{bulkMsg}</span>}
              </div>
            )}
            {bulk === 'tags' && <BulkNamesModal kind="tags" picked={videos.filter((v) => picked.includes(v.id))} known={tags.map((t) => t.name)} onClose={() => setBulk(null)} onApply={(d) => applyBulk(d, 'Tags updated')} />}
            {bulk === 'performers' && <BulkNamesModal kind="performers" picked={videos.filter((v) => picked.includes(v.id))} known={performers.map((p) => p.name)} onClose={() => setBulk(null)} onApply={(d) => applyBulk(d, 'Performers updated')} />}
            {bulk === 'collection' && <BulkCollectionModal count={picked.length} playlists={playlists} onClose={() => setBulk(null)} onPick={async (id, name) => { await applyBulk({ playlist: id }, `Added to ${name}`); setPlaylists(await api('/playlists')); }} onCreate={async (name) => { const p = await api('/playlists', 'POST', { name }); await applyBulk({ playlist: p.id }, `Added to ${name}`); setPlaylists(await api('/playlists')); }} />}
            {bulk === 'delete' && <ConfirmModal title={`Delete ${picked.length} video${picked.length === 1 ? '' : 's'}?`} text={`This permanently deletes ${picked.length === 1 ? 'the video file' : `these ${picked.length} video files`} from your drive. It can't be undone and nothing goes to a trash folder.`} action="Delete permanently" cancelLabel="Keep"
              onConfirm={async () => {
                setBulk(null); setBulkBusy(true);
                try {
                  const r = await api('/videos/delete', 'POST', { ids: picked });
                  setBulkMsg(r.failed?.length ? `Deleted ${r.deleted.length}, ${r.failed.length} couldn’t be deleted (${r.failed[0].error})` : `Deleted ${r.deleted.length}`);
                  setPicked([]); loadMeta();
                  if (videos.every((v) => picked.includes(v.id)) && page > 1) setPage(page - 1); else load();
                } catch { setBulkMsg('Couldn’t delete. Try again.'); }
                setBulkBusy(false);
              }} onClose={() => setBulk(null)} />}

            {collPicking ? (
              <main className="cgrid">
                {colls.map((p) => (
                  <button key={p.id} className="ctile" onClick={() => { setPl(p); setQ(''); setDq(''); window.scrollTo(0, 0); }}>
                    <Collage covers={p.covers} />
                    <span className="cname">{p.name}</span>
                    <span className="dim sm">{p.n} video{p.n === 1 ? '' : 's'}</span>
                  </button>
                ))}
                {!playlistsLoaded && Array.from({ length: 6 }, (_, i) => <div key={i} className="skel csk" />)}
                {playlistsLoaded && !colls.length && (
                  <div className="empty">
                    <Icon name="stack" size={44} />
                    {playlists.length ? <p>No collections match “{dq}”.</p> : <><p>No collections yet.</p><button className="primary" onClick={() => setPlModal('new')}>Create your first collection</button></>}
                  </div>
                )}
              </main>
            ) : picking ? (
              <main className="pgrid">
                {people.map((p) => (
                  <button key={p.name} className="pcard" onClick={() => { setPerformer(p.name); setQ(''); setDq(''); window.scrollTo(0, 0); }}>
                    <span className="pimg"><img src={pphoto(p)} loading="lazy" alt="" /></span>
                    <span className="pname">{p.name}</span>
                    <span className="dim sm">{p.n} video{p.n === 1 ? '' : 's'}</span>
                  </button>
                ))}
                {!people.length && (
                  <div className="empty">
                    <Icon name="user" size={44} />
                    {performers.length ? <p>No performers match “{dq}”.</p> : <p>No performers yet. Open a video, tap Edit and add who’s in it.</p>}
                  </div>
                )}
              </main>
            ) : (
            <main className="grid">
              {videos.map((v) => <Card key={v.id} v={v} onOpen={openVideo} pick={editMode ? { on: picked.includes(v.id), toggle: () => togglePick(v.id) } : undefined} />)}
              {!videos.length && !loaded && Array.from({ length: 12 }, (_, i) => <div key={i} className="skel" />)}
              {!videos.length && loaded && (
                <div className="empty">
                  <Logo size={44} />
                  {view === 'pl' ? (pl ? <p>This collection is empty. Open a video and tap “Add to Collection”.</p> : playlists.length ? <p>Pick a collection.</p> : <><p>No collections yet.</p><button className="primary" onClick={() => setPlModal('new')}>New collection</button></>)
                    : view === 'fav' ? <p>No favorites yet. Open a video and tap Favorite.</p>
                    : q || sel.length ? <><p>{sel.length ? `Nothing here has ${sel.length > 1 ? 'all of these tags' : 'this tag'}${q ? ` and matches “${q}”` : ''}.` : `Nothing matches “${q}”.`}</p><button onClick={() => { setSel([]); setQ(''); setDq(''); }}>Show everything</button></>
                    : <><p>Your library is empty.</p><button className="primary" onClick={() => setView('settings')}>Add a folder</button></>}
                </div>
              )}
            </main>
            )}

            {!picking && pages > 1 && (
              <Pager page={page} pages={pages} total={total} onPage={setPage} />
            )}
          </div>
      )}
      </div>

      {plModal === 'new' && <NewPlaylistModal onCreate={createPlaylist} onClose={() => setPlModal(null)} />}
      {plModal === 'delete' && pl && (
        <ConfirmModal title="Delete collection?" text={`“${pl.name}” will be deleted. The videos stay in your library.`} action="Delete" onConfirm={deletePlaylist} onClose={() => setPlModal(null)} />
      )}

      {!wide && !selecting && <nav className="tabbar">{tabs}</nav>}
      {filters && !wide && (
        <Modal title="Tags" onClose={() => setFilters(false)} foot={<>
          <button type="button" onClick={() => setSel([])} disabled={!sel.length}>Clear</button>
          <button type="button" className="primary grow" onClick={() => { setFilters(false); window.scrollTo(0, 0); }}>{loaded ? `Show ${total} video${total === 1 ? '' : 's'}` : 'Show videos'}</button>
        </>}>
          <TagList tags={tags} selected={sel} onToggle={toggleTag} onClear={() => setSel([])} />
        </Modal>
      )}
    </div>
  );
}

// The bar at the top. On phones it slides away while you scroll down and returns as soon as you scroll up.
function TopBar({ children }) {
  const [hide, setHide] = useState(false);
  useEffect(() => {
    let y = window.scrollY, acc = 0;
    const f = () => {
      const n = Math.max(0, window.scrollY), d = n - y; y = n;
      acc = Math.sign(d) === Math.sign(acc) ? acc + d : d;
      if (n < 80) setHide(false); else if (acc > 24) setHide(true); else if (acc < -14) setHide(false);
    };
    window.addEventListener('scroll', f, { passive: true });
    return () => window.removeEventListener('scroll', f);
  }, []);
  return <header className={hide ? 'top away' : 'top'}>{children}</header>;
}

// Watch history: every video you've played, newest first, in one block per day ("Watched today", "Watched 3 days ago", …)
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d; };
const daysAgo = (t) => Math.round((startOfDay(Date.now()) - startOfDay(t)) / 86400000);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'} ago`;
function watchedLabel(d) {
  if (d <= 0) return 'Watched today';
  if (d === 1) return 'Watched yesterday';
  if (d < 14) return `Watched ${plural(d, 'day')}`;
  if (d < 60) return `Watched ${plural(Math.floor(d / 7), 'week')}`;
  if (d < 365) return `Watched ${plural(Math.floor(d / 30), 'month')}`;
  return `Watched ${plural(Math.floor(d / 365), 'year')}`;
}
const HIST = 60;
let histCache = null; // { items, total } from the last visit, shown instantly while it refreshes
function History({ onOpen }) {
  const [h, setH] = useState(histCache);
  const [more, setMore] = useState(false);
  const fetchPage = (offset) => api(`/videos?watched=1&sort=recent&limit=${HIST}&offset=${offset}`);
  useEffect(() => {
    let alive = true;
    fetchPage(0).then((r) => { if (!r || !r.items) return; histCache = { items: r.items, total: r.total }; if (alive) setH(histCache); }).catch(() => alive && setH((x) => x || { items: [], total: 0 }));
    return () => { alive = false; };
  }, []); // eslint-disable-line
  const [slow, setSlow] = useState(false);
  const end = useRef(null), busy = useRef(false), hRef = useRef(h);
  hRef.current = h;
  useEffect(() => { // reaching the bottom loads the next batch; the spinner only appears if it takes a moment
    const node = end.current;
    if (!node || !h || h.items.length >= h.total) return;
    const io = new IntersectionObserver(async (en) => {
      const cur = hRef.current;
      if (!en[0].isIntersecting || busy.current || !cur || cur.items.length >= cur.total) return;
      busy.current = true; setMore(true);
      const t = setTimeout(() => setSlow(true), 350);
      try {
        const r = await fetchPage(cur.items.length);
        const items = [...cur.items, ...r.items.filter((v) => !cur.items.some((x) => x.id === v.id))];
        histCache = { items, total: r.total }; setH(histCache);
      } catch { /* the next scroll tries again */ }
      clearTimeout(t); setSlow(false); setMore(false); busy.current = false;
    }, { rootMargin: '600px 0px' });
    io.observe(node);
    return () => io.disconnect();
  }, [h?.items.length, h?.total]); // eslint-disable-line
  if (!h) return <><div className="toolbar"><h2 className="heading">History</h2></div><main className="grid">{Array.from({ length: 8 }, (_, i) => <div key={i} className="skel" />)}</main></>;
  const groups = [];
  for (const v of h.items) {
    const key = startOfDay(v.last_played).getTime(), g = groups[groups.length - 1];
    if (g && g.key === key) g.items.push(v); else groups.push({ key, items: [v] });
  }
  return (
    <div className="history">
      <div className="toolbar"><h2 className="heading">History<small>{h.total}</small></h2></div>
      {!h.items.length && (
        <div className="empty"><Logo size={44} /><p>Nothing watched yet. Videos you play show up here, grouped by the day you watched them.</p></div>
      )}
      {groups.map((g) => (
        <section key={g.key} className="hday">
          <h3 className="hdaytitle">{watchedLabel(daysAgo(g.key))}<small>{new Date(g.key).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: daysAgo(g.key) > 300 ? 'numeric' : undefined })}</small></h3>
          <div className="grid">{g.items.map((v) => <Card key={v.id} v={v} onOpen={onOpen} />)}</div>
        </section>
      ))}
      {h.items.length < h.total && <div ref={end} className="histend" aria-live="polite">{more && slow ? <><Spin />Loading older videos…</> : null}</div>}
    </div>
  );
}

// Page numbers: first, last, and a few either side of the current page (fewer on small screens)
function pageList(page, pages, d) {
  const set = new Set([1, pages]);
  for (let i = page - d; i <= page + d; i++) if (i >= 1 && i <= pages) set.add(i);
  const nums = [...set].sort((a, b) => a - b), out = [];
  nums.forEach((n, i) => {
    if (i) { const gap = n - nums[i - 1]; if (gap === 2) out.push(n - 1); else if (gap > 2) out.push('…'); }
    out.push(n);
  });
  return out;
}
function Pager({ page, pages, total, onPage }) {
  const narrow = useMedia('(max-width: 600px)');
  return (
    <div className="pager" role="navigation" aria-label="Pages">
      <div className="pages">
        <button className="pg nav" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Previous page"><Icon name="back" size={18} />{!narrow && 'Prev'}</button>
        {pageList(page, pages, narrow ? 1 : 2).map((n, i) => n === '…'
          ? <span key={'e' + i} className="gap">…</span>
          : <button key={n} className={n === page ? 'pg on' : 'pg'} aria-current={n === page ? 'page' : undefined} onClick={() => n !== page && onPage(n)}>{n}</button>)}
        <button className="pg nav" disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label="Next page">{!narrow && 'Next'}<Icon name="next" size={18} /></button>
      </div>
      <div className="dim pinfo">Page {page} of {pages}, {total} videos</div>
    </div>
  );
}

// Tells you when the media drive is asleep/spinning up (or unplugged). Asks only when the app opens or comes back to the
// foreground, and then every 2 s only until the drive answers, so it never keeps a sleeping drive awake.
function useDrive() {
  const [d, setD] = useState({ state: 'awake' });
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let alive = true, timer = null, wasWaking = false;
    const ask = () => {
      clearTimeout(timer);
      api('/drive').then((r) => {
        if (!alive) return;
        setD(r);
        if (r.state === 'waking') { wasWaking = true; timer = setTimeout(ask, 2000); }
        else if (wasWaking && r.state === 'awake') { wasWaking = false; setReady(true); setTimeout(() => alive && setReady(false), 2500); }
      }).catch(() => {});
    };
    const vis = () => { if (document.visibilityState === 'visible') ask(); };
    ask();
    document.addEventListener('visibilitychange', vis);
    return () => { alive = false; clearTimeout(timer); document.removeEventListener('visibilitychange', vis); };
  }, []);
  return { ...d, ready };
}
function DriveNote({ drive }) {
  if (drive.state === 'waking') return <div className="loadnote drive" role="status"><Spin /><span><b>Waking up your drive…</b> Videos will load as soon as it spins up.</span></div>;
  if (drive.state === 'offline') return <div className="loadnote drive off" role="status"><Icon name="alert" size={20} /><span><b>Your media drive isn’t connected.</b> Plug it in or check the folder in Settings → Library. Thumbnails and details still work.</span></div>;
  if (drive.state === 'partial') return <div className="loadnote drive off" role="status"><Icon name="alert" size={20} /><span><b>One of your media folders is missing.</b> Some videos may not play until it’s back.</span></div>;
  if (drive.ready) return <div className="loadnote drive ok" role="status"><Icon name="check" size={18} /><span><b>Drive ready.</b></span></div>;
  return null;
}

// If the first batch of videos is slow (a sleeping hard drive), say what's happening instead of leaving an empty page
function LoadingNote({ justIn }) {
  const [show, setShow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setShow(true), 700); return () => clearTimeout(t); }, []);
  if (!show) return null;
  return (
    <div className="loadnote" role="status">
      <Spin />
      <span><b>{justIn ? 'Signed in.' : 'Loading your library…'}</b> {justIn ? 'Loading your media…' : ''} If your drive was asleep, it can take a few seconds to spin up.</span>
    </div>
  );
}

// Progress strip: its background fills left-to-right as the scan completes
// After the import, thumbnails and scrub previews are made in the background; the library is already usable.
function RepairBar({ r }) {
  const pct = r.total ? Math.min(100, Math.round((r.done / r.total) * 100)) : 0;
  return (
    <div className="scanbar slim" style={{ '--p': `${pct}%` }} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <span>{r.phase || 'Finishing up'} {r.total ? `${r.done} of ${r.total}` : ''}</span>
      <b>{pct}%</b>
      <button type="button" className="taskx" aria-label="Stop" title="Stop" onClick={() => api('/repair/cancel', 'POST').catch(() => {})}><Icon name="x" size={16} /></button>
    </div>
  );
}

function ScanBar({ scan }) {
  const [ask, setAsk] = useState(false);
  const looking = scan.phase === 'looking' || !scan.found;
  const pct = scan.found ? Math.min(100, Math.round((scan.done / scan.found) * 100)) : 0;
  const stopping = !!scan.cancel;
  return (
    <>
      <div className={looking ? 'scanbar looking' : 'scanbar'} style={{ '--p': `${pct}%` }} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={looking ? undefined : pct}>
        <span>{stopping ? 'Stopping…' : looking ? `Looking for videos…${scan.found ? ` ${scan.found} found` : ''}` : `Importing ${scan.done} of ${scan.found}`}{!looking && !stopping && scan.current ? <small className="curfile">{scan.current}</small> : null}</span>
        {!looking && !stopping && <b>{pct}%</b>}
        {!stopping && <button type="button" className="taskx" aria-label="Cancel scan" title="Cancel" onClick={() => setAsk(true)}><Icon name="x" size={16} /></button>}
      </div>
      {ask && <ConfirmModal title="Cancel scan?" text="Stop looking for and importing videos? Anything already imported stays in your library, and you can scan again any time." action="Stop scan"
        cancelLabel="Keep scanning" onConfirm={() => { setAsk(false); api('/scan/cancel', 'POST').catch(() => {}); }} onClose={() => setAsk(false)} />}
    </>
  );
}

function Card({ v, onOpen, pan, pick }) { // pick: set in playlist edit mode (tap selects instead of opening)
  return (
    <div className={(pick?.on ? 'card picked' : 'card') + (pick ? ' picking' : '')} role={pick ? 'checkbox' : 'link'} aria-checked={pick ? pick.on : undefined} aria-label={v.title} tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter' || (pick && e.key === ' ')) { e.preventDefault(); if (pick) pick.toggle(); else onOpen(v.id); } }} onClick={() => (pick ? pick.toggle() : onOpen(v.id))}>
      <PreviewThumb v={v} pan={pan}>
        {pick ? <span className={pick.on ? 'pick on' : 'pick'}>{pick.on && <Icon name="check" size={16} />}</span>
          : v.favorite ? <span className="fav"><Icon name="heart" size={14} /></span> : null}
      </PreviewThumb>
      <div className="title">{v.title}</div>
      {v.performers?.length > 0 && <div className="by">{v.performers.join(', ')}</div>}
    </div>
  );
}

// 1–4 thumbnails from the collection's videos, laid out as a collage
function Collage({ covers }) {
  const c = (covers || []).slice(0, 4);
  return (
    <span className={`collage n${c.length}`}>
      {c.length ? c.map((x) => <img key={x.id} src={`/thumbs/${x.id}.jpg?v=${x.t || 0}`} loading="lazy" alt="" />) : <span className="collage-empty"><Icon name="stack" size={32} /></span>}
    </span>
  );
}

// Multi-select: tap a tag to add it to the filter, tap again to remove it
function TagList({ tags, selected, onToggle, onClear }) {
  const [f, setF] = useState('');
  const shown = tags.filter((t) => t.name.includes(f.trim().toLowerCase()));
  return (
    <div className="taglist">
      {tags.length > 8 && <input type="search" placeholder="Find a tag" aria-label="Find a tag" value={f} onChange={(e) => setF(e.target.value)} autoCapitalize="none" autoCorrect="off" />}
      <button className={!selected.length ? 'tl on' : 'tl'} onClick={onClear}><span>All videos</span></button>
      {shown.map((t) => {
        const on = selected.includes(t.name);
        return <button key={t.name} className={on ? 'tl on' : 'tl'} aria-pressed={on} onClick={() => onToggle(t.name)}><i className="tickbox">{on && <Icon name="check" size={13} />}</i><span>{t.name}</span><small>{t.n}</small></button>;
      })}
      {!shown.length && <p className="dim sm">No tag matches “{f}”.</p>}
    </div>
  );
}

// Thumbnail with preview: mouse hover cycles frames (move to scrub); touch: press & hold, then slide to scrub.
function PreviewThumb({ v, children, pan }) {
  const [on, setOn] = useState(false);
  const [scrub, setScrub] = useState(false);
  const [frame, setFrame] = useState(0);
  const [ready, setReady] = useState(false);
  const hold = useRef(null);
  const suppress = useRef(false);

  const at = (x, el) => { const r = el.getBoundingClientRect(); return Math.max(0, Math.min(FRAMES - 1, Math.floor(((x - r.left) / r.width) * FRAMES))); };
  const stop = () => { setOn(false); setScrub(false); setFrame(0); };

  useEffect(() => {
    if (!on || scrub || !ready) return;
    const t = setInterval(() => setFrame((f) => (f + 1) % FRAMES), 500);
    return () => clearInterval(t);
  }, [on, scrub, ready]);
  useEffect(() => () => clearTimeout(hold.current), []);

  const down = (e) => {
    if (e.pointerType === 'mouse') return;
    whenSprite(v.id).then(setReady);
    const el = e.currentTarget, x = e.clientX;
    clearTimeout(hold.current);
    hold.current = setTimeout(() => { suppress.current = true; setOn(true); setScrub(!pan); setFrame(at(x, el)); navigator.vibrate?.(8); }, 350);
  };
  const up = (e) => {
    clearTimeout(hold.current);
    if (e.pointerType !== 'mouse' && on) { stop(); setTimeout(() => { suppress.current = false; }, 400); }
  };
  const move = (e) => {
    if (!on || (pan && e.pointerType !== 'mouse')) return;
    if (e.pointerType === 'mouse') setScrub(true);
    setFrame(at(e.clientX, e.currentTarget));
  };

  const showing = on && ready;
  return (
    <div className="thumb"
      onPointerEnter={(e) => { if (e.pointerType === 'mouse') { whenSprite(v.id).then(setReady); setOn(true); } }}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse') stop(); }}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
      onClickCapture={(e) => { if (suppress.current) { e.stopPropagation(); e.preventDefault(); suppress.current = false; } }}
      onContextMenu={(e) => { if (on || suppress.current) e.preventDefault(); }}>
      <img src={thumb(v)} loading="lazy" alt="" onError={(e) => (e.target.style.display = 'none')} />
      {showing && <div className="spr" style={spriteStyle(v.id, frame)} />}
      {showing && <div className="pbar" style={{ width: `${((frame + 1) / FRAMES) * 100}%` }} />}
      <span className="dur">{fmt(showing ? (v.duration || 0) * ((frame + 0.5) / FRAMES) : v.duration)}</span>
      <Res v={v} />
      {v.vr && <span className="vrbadge">VR</span>}
      {children}
    </div>
  );
}

function RelRow({ v, onOpen }) {
  return (
    <div className="rel" role="link" tabIndex={0} aria-label={v.title} onKeyDown={(e) => e.key === 'Enter' && onOpen(v.id)} onClick={() => onOpen(v.id)}>
      <PreviewThumb v={v} />
      <div className="relmeta">
        <div className="title">{v.title}</div>
        {v.performers?.length > 0 && <div className="by">{v.performers.join(', ')}</div>}
        {v.description && <div className="dim sm reldesc">{v.description}</div>}
      </div>
    </div>
  );
}

// One shell for every dialog: a floating sheet on phones (drag the top down to close it), a centred card on larger screens.
// Only the front-most one reacts to Esc, and the page behind it doesn't scroll.
const sheets = [];
function Modal({ title, onClose, children, wide, lock, foot }) {
  const box = useRef(null), drag = useRef(null), close = useRef(onClose), me = useRef({});
  close.current = onClose;
  useEffect(() => {
    const id = me.current, back = document.activeElement;
    sheets.push(id); document.documentElement.classList.add('modal-open');
    const k = (e) => { if (e.key === 'Escape' && sheets[sheets.length - 1] === id) { e.stopPropagation(); close.current(); } };
    window.addEventListener('keydown', k);
    return () => {
      window.removeEventListener('keydown', k); sheets.splice(sheets.indexOf(id), 1);
      if (!sheets.length) document.documentElement.classList.remove('modal-open');
      if (back && back.isConnected && matchMedia('(hover: hover)').matches) back.focus?.({ preventScroll: true });
    };
  }, []);
  const start = (e) => { if (matchMedia('(max-width: 699px)').matches) drag.current = { y: e.touches[0].clientY, t: Date.now(), d: 0 }; };
  const move = (e) => { const g = drag.current; if (!g) return; g.d = Math.max(0, e.touches[0].clientY - g.y); box.current.style.transition = 'none'; box.current.style.transform = `translateY(${g.d}px)`; };
  const end = () => {
    const g = drag.current; drag.current = null; if (!g || !box.current) return;
    box.current.style.transition = ''; box.current.style.transform = '';
    if (g.d > 120 || (g.d > 40 && g.d / (Date.now() - g.t) > 0.6)) close.current();
  };
  return createPortal(
    <div className="modal bottom" onClick={(e) => { e.stopPropagation(); if (!lock && e.target === e.currentTarget) onClose(); }}>
      <div ref={box} className={wide ? 'pmodal wide' : 'pmodal'} role="dialog" aria-modal="true" aria-label={title}>
        <div className="phead" onTouchStart={start} onTouchMove={move} onTouchEnd={end} onTouchCancel={end}><i className="grab" /><h3>{title}</h3><button type="button" className="x" onClick={onClose} aria-label="Close"><Icon name="x" size={20} /></button></div>
        {children}
        {foot && <div className="mactions sticky">{foot}</div>}
      </div>
    </div>, document.body);
}

function NewPlaylistModal({ onCreate, onClose }) {
  const [name, setName] = useState('');
  return (
    <Modal title="New collection" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) onCreate(name.trim()); }}>
        <input className="full" autoFocus placeholder="Collection name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
        <div className="mactions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!name.trim()}>Create</button>
        </div>
      </form>
    </Modal>
  );
}


const fmtSize = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? Math.round(b / 1e6) + ' MB' : Math.max(1, Math.round((b || 0) / 1e3)) + ' KB');
const resLabel = (h) => (!h ? '' : h >= 2160 ? '4K' : h >= 1000 ? '1080p' : h >= 700 ? '720p' : h + 'p');

function DuplicateWizard({ onClose, onChanged }) {
  const [level, setLevel] = useState('balanced');
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState(new Set()); // ids marked for deletion
  const [confirm, setConfirm] = useState(false);
  const [merge, setMerge] = useState(true);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const [peek, setPeek] = useState(null); // a copy being previewed in place (no new window, no second sign-in)
  const run = (lv = level) => { setData(null); setErr(''); setSel(new Set()); api('/duplicates?level=' + lv).then((r) => (r.error ? setErr(r.error) : setData(r))).catch(() => setErr('Could not look for duplicates')); };
  useEffect(() => { run(level); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const groups = data?.groups || [];
  const byId = new Map(); groups.forEach((g) => g.items.forEach((i) => byId.set(i.id, i)));
  const chosen = [...sel].map((id) => byId.get(id)).filter(Boolean);
  const reclaim = chosen.reduce((t, i) => t + (i.size || 0), 0);
  const toggle = (g, id) => setSel((cur) => {
    const n = new Set(cur);
    if (n.has(id)) n.delete(id);
    else if (g.items.filter((i) => !n.has(i.id)).length > 1) n.add(id); // always leave at least one copy
    return n;
  });
  const allButBest = (g) => setSel((cur) => { const n = new Set(cur); g.items.forEach((i) => (i.id === g.keep ? n.delete(i.id) : n.add(i.id))); return n; });
  const dismiss = async (g) => { await api('/duplicates/dismiss', 'POST', { ids: g.items.map((i) => i.id) }); setData((d) => ({ ...d, groups: d.groups.filter((x) => x.key !== g.key) })); setSel((cur) => { const n = new Set(cur); g.items.forEach((i) => n.delete(i.id)); return n; }); };
  const doDelete = async () => {
    setBusy(true); const gone = new Set(), failed = [];
    for (const g of groups) {
      const ids = g.items.filter((i) => sel.has(i.id)).map((i) => i.id); if (!ids.length) continue;
      const keep = g.items.find((i) => !sel.has(i.id)).id;
      const r = await api('/duplicates/delete', 'POST', { ids, keep, merge }).catch(() => ({ failed: ids.map((id) => ({ id, error: 'Connection problem' })) }));
      (r.deleted || []).forEach((id) => gone.add(id)); failed.push(...(r.failed || []));
    }
    setData((d) => ({ ...d, groups: d.groups.map((g) => ({ ...g, items: g.items.filter((i) => !gone.has(i.id)) })).filter((g) => g.items.length > 1) }));
    setSel(new Set()); setConfirm(false); setBusy(false); onChanged();
    setDone(`Deleted ${gone.size} file${gone.size === 1 ? '' : 's'}${failed.length ? `. ${failed.length} could not be deleted: ${failed[0].error}` : '.'}`);
  };

  return (
    <Modal title="Find duplicates" onClose={onClose} wide lock>
      {peek && (
        <div className="peek" onClick={() => setPeek(null)}>
          <div className="peekbox" onClick={(e) => e.stopPropagation()}>
            <div className="peekhead"><div className="grow"><div className="duptitle">{peek.title}</div><div className="dim sm dupfile">{peek.filename}</div></div><button className="x" onClick={() => setPeek(null)} aria-label="Close preview"><Icon name="x" size={20} /></button></div>
            <video src={`/api/stream/${peek.id}`} poster={`/thumbs/${peek.id}.jpg?v=${peek.thumb_at || 0}`} controls autoPlay playsInline preload="metadata" />
          </div>
        </div>
      )}
      <div className="dupbar">
        <label className="dim sm">How strict?</label>
        <select value={level} onChange={(e) => { setLevel(e.target.value); run(e.target.value); }}>
          <option value="strict">Strict: same file or same size and length</option>
          <option value="balanced">Balanced: also similar title and length</option>
          <option value="loose">Loose: include weaker matches</option>
        </select>
      </div>
      {err && <p className="err">{err}</p>}
      {!data && !err && <div className="dupempty"><div className="spin" /><p className="dim">Comparing titles, lengths, sizes and file contents…</p></div>}
      {data && <p className="dim sm">{groups.length ? `${groups.length} possible duplicate group${groups.length === 1 ? '' : 's'} among ${data.scanned} videos. Tick the copies you want to delete. voomy always keeps at least one.` : `No duplicates found among ${data.scanned} videos.`}</p>}
      {done && <p className="dupdone">{done}</p>}
      <div className="dupgroups">
        {groups.map((g) => (
          <section key={g.key} className="dupgroup">
            <div className="duphead">
              <span className={'dupbadge ' + g.confidence.replace(' ', '')}>{g.confidence}</span>
              <span className="dim sm">{g.reasons.join(', ')}</span>
              <span className="grow" />
              <button className="chip" onClick={() => allButBest(g)}>Select all but best</button>
              <button className="chip" onClick={() => dismiss(g)}>Not duplicates</button>
            </div>
            {g.items.map((i) => (
              <label key={i.id} className={sel.has(i.id) ? 'dupitem del' : 'dupitem'}>
                <input type="checkbox" checked={sel.has(i.id)} onChange={() => toggle(g, i.id)} aria-label={`Delete ${i.filename}`} />
                <img src={`/thumbs/${i.id}.jpg?v=${i.thumb_at || 0}`} alt="" loading="lazy" />
                <div className="dupinfo">
                  <div className="duptitle">{i.title}{i.id === g.keep && <span className="bestchip">Suggested keep</span>}{i.favorite ? <span className="favmark"><Icon name="heart" size={13} /></span> : null}</div>
                  <div className="dim sm dupfile">{i.filename}</div>
                  <div className="dim sm dupfile">{i.folder}</div>
                  <div className="dim sm">{[resLabel(i.height), fmt(i.duration), fmtSize(i.size), i.plays ? `watched ${i.plays}×` : '', i.tags ? `${i.tags} tag${i.tags === 1 ? '' : 's'}` : '', i.performers ? `${i.performers} performer${i.performers === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ')}</div>
                </div>
                <button type="button" className="dupwatch" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setPeek(i); }}>Watch</button>
              </label>
            ))}
          </section>
        ))}
      </div>
      <div className="mactions sticky dupfoot">
        <span className="dim sm grow">{chosen.length ? `${chosen.length} selected, frees ${fmtSize(reclaim)}` : 'Nothing selected'}</span>
        <button onClick={onClose}>Close</button>
        <button className="rm" disabled={!chosen.length} onClick={() => setConfirm(true)}>Delete selected…</button>
      </div>
      {confirm && (
        <Modal title={`Delete ${chosen.length} file${chosen.length === 1 ? '' : 's'}?`} onClose={() => !busy && setConfirm(false)}>
          <p className="dim">This permanently deletes {chosen.length === 1 ? 'this file' : 'these files'} from your drive ({fmtSize(reclaim)}). It cannot be undone.</p>
          <ul className="dupdellist">{chosen.map((i) => <li key={i.id}><b>{i.filename}</b><span className="dim sm">{i.folder}</span></li>)}</ul>
          <label className="evcheck"><input type="checkbox" checked={merge} onChange={(e) => setMerge(e.target.checked)} /> Copy tags, performers, favorite and watch counts to the copy I keep</label>
          <div className="mactions"><button onClick={() => setConfirm(false)} disabled={busy}>Cancel</button><button className="rm" onClick={doDelete} disabled={busy}>{busy ? 'Deleting…' : `Delete ${chosen.length} file${chosen.length === 1 ? '' : 's'}`}</button></div>
        </Modal>
      )}
    </Modal>
  );
}

// Add or remove tags / performers on every selected video at once
function BulkNamesModal({ kind, picked, known, onClose, onApply }) {
  const key = kind === 'tags' ? 'tags' : 'performers';
  const label = kind === 'tags' ? 'tag' : 'performer';
  const [add, setAdd] = useState([]);
  const [drop, setDrop] = useState([]);
  const [text, setText] = useState('');
  const counts = {};
  for (const v of picked) for (const n of v[key] || []) counts[n] = (counts[n] || 0) + 1;
  const existing = Object.keys(counts).sort((x, y) => x.localeCompare(y));
  const commit = () => {
    const parts = text.split(',').map((t) => (kind === 'tags' ? t.trim().toLowerCase() : t.trim())).filter(Boolean);
    if (parts.length) setAdd((c) => [...new Set([...c, ...parts])]);
    setText('');
  };
  const typed = text.split(',').pop().trim().toLowerCase();
  const sugg = typed ? known.filter((n) => n.toLowerCase().includes(typed) && !add.includes(n)).slice(0, 6) : [];
  return (
    <Modal title={`${kind === 'tags' ? 'Tags' : 'Performers'} on ${picked.length} video${picked.length === 1 ? '' : 's'}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); commit(); }}>
        <label className="flabel">Add {label}s to all</label>
        <input className="full" autoFocus autoComplete="off" autoCapitalize="none" autoCorrect="off" placeholder={kind === 'tags' ? 'e.g. beach, summer' : 'Type a name'} value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (text.trim()) commit(); else if (add.length || drop.length) onApply(kind === 'tags' ? { addTags: add, removeTags: drop } : { addPerformers: add, removePerformers: drop }); } }} />
        {sugg.length > 0 && <div className="suggrow">{sugg.map((n) => <button type="button" key={n} className="chip sugg" onMouseDown={(e) => e.preventDefault()} onClick={() => { setAdd((c) => [...new Set([...c, n])]); setText(''); }}>{n}</button>)}</div>}
        {add.length > 0 && <div className="bchips">{add.map((n) => <button type="button" key={n} className="chip on" onClick={() => setAdd(add.filter((x) => x !== n))}>{n} <Icon name="x" size={14} /></button>)}</div>}
      </form>
      {existing.length > 0 && (
        <>
          <label className="flabel" style={{ marginTop: 14 }}>On these videos (tap to remove)</label>
          <div className="bchips">
            {existing.map((n) => (
              <button type="button" key={n} className={drop.includes(n) ? 'chip dropped' : 'chip'} aria-pressed={drop.includes(n)} onClick={() => setDrop(drop.includes(n) ? drop.filter((x) => x !== n) : [...drop, n])}>
                {n} <small>{counts[n]}/{picked.length}</small>
              </button>
            ))}
          </div>
        </>
      )}
      <div className="mactions sticky">
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="button" className="primary" disabled={!add.length && !drop.length && !text.trim()}
          onClick={() => { const extra = text.split(',').map((t) => (kind === 'tags' ? t.trim().toLowerCase() : t.trim())).filter(Boolean); const all = [...new Set([...add, ...extra])]; onApply(kind === 'tags' ? { addTags: all, removeTags: drop } : { addPerformers: all, removePerformers: drop }); }}>
          Apply{add.length + drop.length ? ` (${add.length ? `+${add.length}` : ''}${add.length && drop.length ? ' ' : ''}${drop.length ? `−${drop.length}` : ''})` : ''}
        </button>
      </div>
    </Modal>
  );
}

function BulkCollectionModal({ count, playlists, onClose, onPick, onCreate }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Add ${count} video${count === 1 ? '' : 's'} to a collection`} onClose={onClose}>
      <div className="pllist">
        {playlists.map((p) => <button key={p.id} type="button" className="plpick" onClick={() => onPick(p.id, p.name)}><span>{p.name}</span><small className="dim">{p.n}</small></button>)}
        {!playlists.length && <p className="dim sm">No collections yet. Create one below.</p>}
      </div>
      <form className="row" onSubmit={async (e) => { e.preventDefault(); if (!name.trim() || busy) return; setBusy(true); await onCreate(name.trim()); setBusy(false); }}>
        <input className="grow" placeholder="New collection name" value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
        <button className={busy ? 'primary busy' : 'primary'} disabled={busy || !name.trim()}>{busy ? <><Spin />Creating…</> : <>Create &amp; add</>}</button>
      </form>
    </Modal>
  );
}

function ConfirmModal({ title, text, action, onConfirm, onClose, cancelLabel = 'Cancel' }) {
  return (
    <Modal title={title} onClose={onClose}>
      <p className="dim">{text}</p>
      <div className="mactions"><button type="button" onClick={onClose}>{cancelLabel}</button><button type="button" className="rm" onClick={onConfirm}>{action}</button></div>
    </Modal>
  );
}

function PlaylistModal({ videoId, playlists, onClose, onChange }) {
  const [inIds, setInIds] = useState(null);
  const [list, setList] = useState(playlists);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [cerr, setCerr] = useState('');
  useEffect(() => { api(`/videos/${videoId}/playlists`).then(setInIds); }, [videoId]);

  const toggle = async (p) => {
    const has = inIds.includes(p.id);
    setInIds(has ? inIds.filter((x) => x !== p.id) : [...inIds, p.id]);
    await (has ? api(`/playlists/${p.id}/videos/${videoId}`, 'DELETE') : api(`/playlists/${p.id}/videos`, 'POST', { videoId }));
    onChange();
  };
  const create = async (e) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) return;
    if (creating) return;
    setCreating(true); setCerr('');
    try {
      const p = await api('/playlists', 'POST', { name: n });
      await api(`/playlists/${p.id}/videos`, 'POST', { videoId });
      setName(''); setList([...list, { ...p, n: 1, covers: [] }]); setInIds([...(inIds || []), p.id]); onChange();
    } catch { setCerr('Couldn’t create the collection. Try again.'); }
    setCreating(false);
  };

  return (
    <Modal title="Add to Collection" onClose={onClose}>
        <div className="pitems">
          {inIds && list.map((p) => (
            <label key={p.id} className="pitem">
              <input type="checkbox" checked={inIds.includes(p.id)} onChange={() => toggle(p)} />
              <span>{p.name}</span><small className="dim">{p.n}</small>
            </label>
          ))}
          {!list.length && <p className="dim">No collections yet. Create one below.</p>}
        </div>
        <form className="row" onSubmit={create}>
          <input className="grow" placeholder="New collection name" value={name} disabled={creating} onChange={(e) => setName(e.target.value)} />
          <button className={creating ? 'primary busy' : 'primary'} disabled={creating || !name.trim()} aria-live="polite">{creating ? <><Spin />Creating…</> : <>Create &amp; add</>}</button>
        </form>
        {cerr && <p className="err">{cerr}</p>}
        <div className="mactions"><button type="button" className="primary done" onClick={onClose}>Done</button></div>
    </Modal>
  );
}

// Chips for the current values plus a text box. Typing the start of a name that already exists fills in the rest
// (highlighted, like browser autofill): Enter or Tab keeps it, keep typing or press Backspace to ignore it.
function TokenField({ label, values, onChange, known, placeholder, lower }) {
  const [box, setBox] = useState({ v: '', n: 0 }); // v = what the box shows, n = how much of it was typed (the rest is the suggestion)
  const input = useRef(null);
  const have = values.map((x) => x.toLowerCase());
  const typed = box.v.slice(0, box.n);
  const sugg = typed.trim().length >= 1 ? known.filter((k) => k.toLowerCase().includes(typed.trim().toLowerCase()) && !have.includes(k.toLowerCase())).slice(0, 5) : []; // tap-to-add matches (the ghost text is hard to use on a phone)
  useEffect(() => { if (box.n < box.v.length && input.current === document.activeElement) input.current.setSelectionRange(box.n, box.v.length); }, [box]);
  const clean = (raw) => {
    let n = raw.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
    if (lower) n = n.toLowerCase();
    else if (n === n.toLowerCase()) n = n.replace(/(^|[\s'’-])(\p{L})/gu, (m, p, c) => p + c.toUpperCase()); // names typed in lower case become Title Case; mixed case is left alone
    return known.find((k) => k.toLowerCase() === n.toLowerCase()) || n; // reuse the existing spelling
  };
  const add = (raw) => {
    const n = clean(raw);
    setBox({ v: '', n: 0 });
    if (n && !have.includes(n.toLowerCase())) onChange([...values, n]);
  };
  const change = (e) => {
    const val = e.target.value, deleting = /^delete/.test(e.nativeEvent.inputType || '');
    const hit = !deleting && val.trim() && known.find((k) => k.length > val.length && k.toLowerCase().startsWith(val.toLowerCase()) && !have.includes(k.toLowerCase()));
    setBox(hit ? { v: hit, n: val.length } : { v: val, n: val.length });
  };
  const key = (e) => {
    const ghost = box.n < box.v.length;
    if (e.key === 'Enter') { e.preventDefault(); if (box.v.trim()) add(box.v); else e.currentTarget.form?.requestSubmit(); } // Enter on an empty box saves the form
    else if (e.key === ',') { e.preventDefault(); add(typed); } // a comma keeps exactly what was typed
    else if (ghost && (e.key === 'Tab' || e.key === 'ArrowRight' || e.key === 'End')) { e.preventDefault(); setBox({ v: box.v, n: box.v.length }); e.currentTarget.setSelectionRange(box.v.length, box.v.length); }
    else if (e.key === 'Backspace' && !box.v && values.length) onChange(values.slice(0, -1));
  };
  return (
    <div className="field">
      <label className="flabel">{label}</label>
      <div className="tokens">
        {values.map((n) => <button type="button" key={n} className="chip tok" onClick={() => onChange(values.filter((x) => x !== n))} aria-label={`Remove ${n}`}>{n}<Icon name="x" size={14} /></button>)}
        <input ref={input} value={box.v} placeholder={values.length ? 'Add another…' : placeholder} maxLength={80}
          autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="done"
          onChange={change} onKeyDown={key} onBlur={(e) => { if (e.relatedTarget?.classList?.contains('sugg')) return; if (box.v.trim()) add(box.v); }} />
      </div>
      {sugg.length > 0 && <div className="suggrow">{sugg.map((k) => <button type="button" key={k} className="chip sugg" onMouseDown={(e) => e.preventDefault()} onClick={() => { add(k); input.current?.focus(); }}>{k}</button>)}</div>}
    </div>
  );
}

// One place to edit a video. Nothing is saved until Save; Cancel (or Esc) throws the changes away.
function EditModal({ v, marks, onClose, onSaved, onThumb, onFrame, onDeleted }) {
  const [askDel, setAskDel] = useState(false);
  const [askDrop, setAskDrop] = useState(false);
  const [delBusy, setDelBusy] = useState(false);
  const [delErr, setDelErr] = useState('');
  const ext = (v.filename || '').match(/\.[^.]+$/)?.[0] || '';
  const baseName = (v.filename || '').slice(0, (v.filename || '').length - ext.length);
  const [title, setTitle] = useState(v.title);
  const [fname, setFname] = useState(baseName);
  const guess = guessVr(v.filename || '');
  const [vrOn, setVrOn] = useState(!!v.vr);
  const [vrf, setVrf] = useState(parseVr(v.vr || (guess ? joinVr(guess) : DEFAULT_VR)));
  const vrValue = vrOn ? joinVr(vrf) : '';
  const [desc, setDesc] = useState(v.description || '');
  const [tags, setTags] = useState(v.tags);
  const [perfs, setPerfs] = useState(v.performers);
  const [scenes, setScenes] = useState(marks.map((m) => ({ ...m, label: m.label || '' })));
  const [knownTags, setKnownTags] = useState([]);
  const [knownPerfs, setKnownPerfs] = useState([]);
  const [allPerfs, setAllPerfs] = useState([]);
  const [photos, setPhotos] = useState({}); // name -> { blob, url } (new photo from the current frame) or { reset: true }
  const [pmsg, setPmsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [tstate, setTstate] = useState('idle'); // idle | busy | done | fail: the Set Thumbnail button shows its own progress
  const [tfail, setTfail] = useState('');
  useEffect(() => { api('/tags').then((r) => setKnownTags(r.map((x) => x.name))); api('/performers').then((r) => { setAllPerfs(r); setKnownPerfs(r.map((x) => x.name)); }); }, []);

  const dirty = title !== v.title || fname !== baseName || desc !== (v.description || '') || vrValue !== (v.vr || '') || JSON.stringify(tags) !== JSON.stringify(v.tags) || JSON.stringify(perfs) !== JSON.stringify(v.performers)
    || Object.keys(photos).length > 0 || scenes.length !== marks.length || scenes.some((s) => s.label !== (marks.find((m) => m.id === s.id)?.label || ''));
  const leave = () => { if (dirty) setAskDrop(true); else onClose(); }; // Esc, the X or a swipe asks first; Cancel means it

  const save = async (e) => {
    e.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true); setErr('');
    try {
      const id = v.id, same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
      if (vrValue !== (v.vr || '')) { const r = await api(`/videos/${v.id}`, 'PATCH', { vr: vrValue }); if (r.error) { setBusy(false); return setErr(r.error); } }
      if (fname.trim() !== baseName) { // rename the real file first, so a clash is reported before anything else is saved
        const r = await api(`/videos/${id}`, 'PATCH', { filename: fname.trim() });
        if (r.error) { setBusy(false); return setErr(r.error); }
      }
      if (title.trim() !== v.title || desc.trim() !== (v.description || '')) await api(`/videos/${id}`, 'PATCH', { title: title.trim(), description: desc });
      if (!same(tags, v.tags)) {
        for (const n of v.tags.filter((x) => !tags.includes(x))) await api(`/videos/${id}/tags/${encodeURIComponent(n)}`, 'DELETE');
        for (const n of tags.filter((x) => !v.tags.includes(x))) await api(`/videos/${id}/tags`, 'POST', { name: n });
      }
      if (!same(perfs, v.performers)) {
        for (const n of v.performers.filter((x) => !perfs.includes(x))) await api(`/videos/${id}/performers/${encodeURIComponent(n)}`, 'DELETE');
        for (const n of perfs.filter((x) => !v.performers.includes(x))) await api(`/videos/${id}/performers`, 'POST', { name: n });
      }
      for (const [n, ph] of Object.entries(photos)) {
        if (!perfs.includes(n)) continue;
        if (ph.reset) await fetch('/api/performers/photo?name=' + encodeURIComponent(n), { method: 'DELETE' });
        else { const r = await fetch('/api/performers/photo?name=' + encodeURIComponent(n), { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: ph.blob }); if (!r.ok) throw new Error('photo'); }
      }
      for (const m of marks) {
        const cur = scenes.find((x) => x.id === m.id);
        if (!cur) await api('/marks/' + m.id, 'DELETE');
        else if (cur.label.trim() !== (m.label || '')) await api('/marks/' + m.id, 'PATCH', { label: cur.label });
      }
    } catch { setBusy(false); return setErr("Couldn't save. Check the connection and try again."); }
    onSaved();
  };

  return (
    <Modal title="Edit video" onClose={leave} wide lock>
      <form className="editform" onSubmit={save}>
        <div className="field">
          <label className="flabel">Title</label>
          <input className="full" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" />
        </div>
        <TokenField label="Performers" values={perfs} onChange={setPerfs} known={knownPerfs} placeholder="Who’s in this video?" />
        {perfs.length > 0 && (
          <div className="field photos">
            <label className="flabel">Performer photo{perfs.length > 1 ? 's' : ''}</label>
            {perfs.map((n) => {
              const info = allPerfs.find((p) => p.name.toLowerCase() === n.toLowerCase());
              const ph = photos[n];
              const src = ph && ph.url ? ph.url : ph && ph.reset ? (info ? thumb({ id: info.vid, thumb_at: info.thumb_at }) : thumb(v)) : info ? pphoto(info) : thumb(v);
              const has = ph ? !!ph.url : !!(info && info.photo_at);
              return (
                <div key={n} className="prow">
                  <img src={src} alt="" />
                  <div className="pbody">
                    <span className="pn">{n}</span>
                    <div className="pbtns">
                      <button type="button" className={ph && ph.url ? 'chip on' : 'chip'} onClick={async () => {
                        const blob = await onFrame();
                        if (!blob) return setPmsg('Start or seek the video first, then try again.');
                        setPmsg(''); setPhotos({ ...photos, [n]: { blob, url: URL.createObjectURL(blob) } });
                      }}>{ph && ph.url ? <><Icon name="check" size={15} />Photo picked</> : 'Use current frame'}</button>
                      {has && <button type="button" className="chip" onClick={() => setPhotos({ ...photos, [n]: { reset: true } })}>Reset</button>}
                    </div>
                  </div>
                </div>
              );
            })}
            <span className="dim sm">{pmsg || 'Pause the video on the frame you want, then open Edit. The photo is saved when you tap Save.'}</span>
          </div>
        )}
        <TokenField label="Tags" values={tags} onChange={setTags} known={knownTags} placeholder="Add a tag…" lower />
        <div className="field">
          <label className="flabel">Description</label>
          <textarea className="full" rows={3} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Optional" />
        </div>
        <div className="field">
          <label className="flabel">File name</label>
          <div className="fnamebox">
            <input className="full" value={fname} onChange={(e) => setFname(e.target.value)} placeholder="File name" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
            {ext && <span className="fext">{ext}</span>}
          </div>
          {fname.trim() !== baseName && <p className="dim sm fnote">Renames the file on your drive when you save.</p>}
        </div>
        <div className="field">
          <label className="flabel">Video Type</label>
          <div className="vrfield">
          <label className="evcheck vrtoggle"><input type="checkbox" checked={vrOn} onChange={(e) => setVrOn(e.target.checked)} /> <b>VR video</b> <span className="dim sm">(180° / 360° / 3D, plays in the VR viewer)</span></label>
          {vrOn && (
            <div className="vrform">
              <div className="vrrow"><span>Shape</span><div className="vrseg">{Object.entries(PROJ_LABEL).map(([k, l]) => <button key={k} type="button" className={vrf.proj === k ? 'on' : ''} onClick={() => setVrf({ ...vrf, proj: k })}>{l}</button>)}</div></div>
              <div className="vrrow"><span>3D layout</span><div className="vrseg">{Object.entries(LAYOUT_LABEL).map(([k, l]) => <button key={k} type="button" className={vrf.layout === k ? 'on' : ''} onClick={() => setVrf({ ...vrf, layout: k, swap: k === 'mono' ? false : vrf.swap })}>{l}</button>)}</div></div>
              {vrf.layout !== 'mono' && <label className="evcheck"><input type="checkbox" checked={vrf.swap} onChange={(e) => setVrf({ ...vrf, swap: e.target.checked })} /> Swap eyes</label>}
              {!v.vr && guess && <p className="dim sm">Suggested from the file name. You can change it any time while watching.</p>}
            </div>
          )}
          </div>
        </div>
        {scenes.length > 0 && (
          <details className="field scenes">
            <summary><span className="flabel">Scenes <small>{scenes.length}</small></span><span className="sumhint"><span className="whenclosed">Tap to expand</span><span className="whenopen">Tap to collapse</span></span><span className="chev"><Icon name="down" size={20} /></span></summary>
            {scenes.map((m) => (
              <div key={m.id} className="srow">
                <img src={`/api/marks/${m.id}/thumb?v=${m.v || 0}`} alt="" onError={(e) => (e.target.style.visibility = 'hidden')} />
                <span className="dim sm">{fmt(m.time)}</span>
                <input value={m.label} placeholder="Label" maxLength={100} onChange={(e) => setScenes(scenes.map((x) => (x.id === m.id ? { ...x, label: e.target.value } : x)))} />
                <button type="button" className="x" aria-label="Delete scene" onClick={() => setScenes(scenes.filter((x) => x.id !== m.id))}><Icon name="x" size={18} /></button>
              </div>
            ))}
          </details>
        )}
        <div className="field dangerzone">
          <button type="button" className="rm dangerbtn" onClick={() => setAskDel(true)}><Icon name="trash" size={18} />Delete video and file…</button>
          {delErr && <p className="err">{delErr}</p>}
        </div>
        {askDrop && <ConfirmModal title="Discard your changes?" text="You’ve changed this video but haven’t saved." action="Discard" cancelLabel="Keep editing" onClose={() => setAskDrop(false)} onConfirm={() => { setAskDrop(false); onClose(); }} />}
        {askDel && <ConfirmModal title="Delete this video?" text={`This permanently deletes “${v.filename || v.title}” from your drive, along with its tags, notes and history in voomy. It can't be undone and nothing goes to a trash folder.`} action={delBusy ? 'Deleting…' : 'Delete permanently'} cancelLabel="Keep"
          onClose={() => setAskDel(false)}
          onConfirm={async () => {
            if (delBusy) return; setDelBusy(true); setDelErr('');
            try {
              const r = await api('/videos/delete', 'POST', { ids: [v.id] });
              if (r.deleted?.includes(v.id)) { setAskDel(false); onDeleted?.(); return; }
              setAskDel(false); setDelErr(r.failed?.[0]?.error || 'Couldn’t delete the file.');
            } catch { setAskDel(false); setDelErr('Couldn’t delete the file. Try again.'); }
            setDelBusy(false);
          }} />}
        {err && <p className="err">{err}</p>}
        <div className="mactions sticky">
          <button type="button" className={`thumbbtn tb-${tstate}`} disabled={tstate === 'busy' || tstate === 'done'} aria-live="polite"
            title="Use the frame the video is paused on as the thumbnail"
            onClick={async () => {
              setTstate('busy');
              const r = await onThumb().catch(() => ({ ok: false, msg: 'Couldn’t save' }));
              if (r.ok) setTstate('done');
              else { setTfail(r.msg); setTstate('fail'); setTimeout(() => setTstate('idle'), 2600); }
            }}>
            {tstate === 'busy' && <><Spin />Setting…</>}
            {tstate === 'done' && <><svg className="btncheck" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /></svg>Thumbnail set</>}
            {tstate === 'fail' && tfail}
            {tstate === 'idle' && 'Set Thumbnail'}
          </button>
          <span className="grow" />
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !title.trim()}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </Modal>
  );
}

// Long descriptions start folded to a few lines; tap to read the rest
function Desc({ text }) {
  const [open, setOpen] = useState(false), long = text.length > 170 || text.split('\n').length > 3;
  return (
    <div className="descbox">
      <p className={open || !long ? 'desc' : 'desc cut'}>{text}</p>
      {long && <button type="button" className="linkish" onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show more'}</button>}
    </div>
  );
}

function Watch({ id, playlists, autoplay, onBack, onOpen, onTag, onPerformer, onChange }) {
  const [v, setV] = useState(() => videoCache.get(id) || null); // known from a list: show it now, refresh below
  const [related, setRelated] = useState(() => relatedCache.get(id) || null); // null = still loading
  const [marks, setMarks] = useState([]);
  const [editOpen, setEditOpen] = useState(false);
  const [plOpen, setPlOpen] = useState(false);
  const [note, setNote] = useState('');
  const [hint, setHint] = useState('');
  const hintT = useRef(null);
  const [t, setT] = useState(0);
  const el = useRef(null);
  const player = useRef(null);
  const [isFs, setIsFs] = useState(false);
  const counted = useRef(null); // id whose viewing has been counted
  const vrCapture = useRef(null); // set by the VR viewer while it is showing
  const [vrFlat, setVrFlat] = useState(false); // user chose to play a VR-marked video normally
  const [meta, setMeta] = useState(false); // video dimensions known; until then the player holds a 16:9 box showing the thumbnail

  const loadV = useCallback(() => api('/videos/' + id).then(setV).catch(onBack), [id]); // eslint-disable-line
  const loadMarks = useCallback(() => api(`/videos/${id}/marks`).then(setMarks), [id]);
  useEffect(() => {
    let alive = true;
    setV(videoCache.get(id) || null); setRelated(relatedCache.get(id) || null); setMarks([]); setEditOpen(false); setPlOpen(false); setNote(''); setT(0); setMeta(false); setVrFlat(false);
    window.scrollTo(0, 0);
    loadV(); loadMarks();
    api(`/videos/${id}/related`).then((r) => { if (Array.isArray(r)) { cacheSet(relatedCache, id, r, 200); if (alive) setRelated(r); } else if (alive) setRelated([]); }).catch(() => alive && setRelated([]));
    return () => { alive = false; };
  }, [id, loadV, loadMarks]);
  useEffect(() => { if (!note) return; const x = setTimeout(() => setNote(''), 3500); return () => clearTimeout(x); }, [note]);

  // JPEG of the current video frame (null if nothing is loaded yet)
  const grab = (w) => {
    if (vrOn && vrCapture.current) return vrCapture.current(w); // VR video: what the viewer shows (one eye), not the flat double-eye frame
    const m = el.current;
    if (!m || !m.videoWidth) return Promise.resolve(null);
    const c = document.createElement('canvas');
    c.width = w; c.height = Math.round((w * m.videoHeight) / m.videoWidth);
    try { c.getContext('2d').drawImage(m, 0, 0, c.width, c.height); } catch { return Promise.resolve(null); }
    return new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.8));
  };
  const markNow = async () => {
    const m = el.current;
    if (!m) return;
    const time = m.currentTime, blob = await grab(240);
    await fetch(`/api/videos/${id}/marks?time=${time.toFixed(2)}`, { method: 'POST', headers: blob ? { 'Content-Type': 'image/jpeg' } : {}, body: blob || undefined });
    setNote(`Marked ${fmt(time)}`); loadMarks();
  };
  const markRef = useRef(markNow);
  markRef.current = markNow;
  const flash = (txt) => { setHint(txt); clearTimeout(hintT.current); hintT.current = setTimeout(() => setHint(''), 700); };
  const keyRef = useRef();
  keyRef.current = (e) => { // Space play/pause, ←/→ skip 10s, F full screen, Esc close, M mark
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target, typing = t && (t.tagName === 'TEXTAREA' || t.isContentEditable
      || (t.tagName === 'INPUT' && !/^(range|checkbox|radio|button|submit|reset|file|color|image)$/i.test(t.type)));
    if (e.key === 'Escape') {
      if (fsElement() || el.current?.webkitDisplayingFullscreen) return; // Esc leaves full screen first
      if (plOpen) setPlOpen(false);
      else if (editOpen) { /* the edit sheet closes itself */ }
      else if (typing) e.target.blur();
      else onBack();
      return;
    }
    const m = el.current;
    if (plOpen || editOpen || typing || !m) return;
    if ((e.key === ' ' || e.key === 'Spacebar') && t.tagName === 'BUTTON') t.blur(); // Space plays/pauses; it must not also press a focused button
    if (e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault(); e.stopPropagation();
      if (m.paused) { m.play().catch(() => {}); flash('play'); } else { m.pause(); flash('pause'); }
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault(); e.stopPropagation();
      const d = e.key === 'ArrowRight' ? 10 : -10;
      m.currentTime = Math.max(0, Math.min(m.duration || Infinity, m.currentTime + d));
      flash(d > 0 ? '+10s' : '−10s');
    } else if (e.key.toLowerCase() === 'm') markRef.current();
    else if (e.key.toLowerCase() === 'f') toggleFs();
  };
  // Chrome keeps keyboard focus inside the video's own controls (and on any button you click) and then never sends key
  // presses to the page, or lets Space press that button again. After any pointer interaction, and whenever full screen
  // changes, hand focus back to the player container so Space/arrows always control playback.
  const releaseFocus = () => setTimeout(() => {
    const p = player.current, a = document.activeElement;
    if (p && a && a !== p && (a === el.current || p.contains(a))) p.focus({ preventScroll: true });
  }, 0);
  const toggleFs = () => {
    const m = el.current, c = player.current;
    if (!m || !c) return;
    if (fsElement()) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
    if (m.webkitDisplayingFullscreen) { m.webkitExitFullscreen(); return; }
    const req = c.requestFullscreen || c.webkitRequestFullscreen;
    if (req) Promise.resolve(req.call(c)).catch(() => m.webkitEnterFullscreen?.());
    else if (m.webkitEnterFullscreen) m.webkitEnterFullscreen(); // iPhone: only the video itself can go full screen
  };
  useEffect(() => {
    const f = () => { setIsFs(!!fsElement()); releaseFocus(); };
    document.addEventListener('fullscreenchange', f); document.addEventListener('webkitfullscreenchange', f);
    return () => { document.removeEventListener('fullscreenchange', f); document.removeEventListener('webkitfullscreenchange', f); };
  }, []);
  useEffect(() => {
    const k = (e) => keyRef.current(e);
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, []);
  const jump = (time) => { const m = el.current; if (!m) return; m.currentTime = time; m.play().catch(() => {}); };
  const frameForPhoto = () => grab(640);
  const setThumb = async () => {
    const blob = await grab(480);
    if (!blob) return { ok: false, msg: 'Play the video first' };
    const r = await fetch(`/api/videos/${id}/thumb`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob }).catch(() => null);
    loadV(); onChange();
    return r && r.ok ? { ok: true } : { ok: false, msg: 'Couldn’t save' };
  };

  const vrOn = !!(v && v.vr && !vrFlat);
  const poster = v ? thumb(v) : `/thumbs/${id}.jpg?v=${thumbAt.get(id) || 0}`; // the card's thumbnail is already cached, so the page is never black
  const dur = v?.duration || 0;
  const act = (p, m, b) => api(p, m, b).then(() => { loadV(); onChange(); });
  const size = !v ? '' : v.size > 1e9 ? (v.size / 1e9).toFixed(1) + ' GB' : v.size >= 1e6 ? Math.round(v.size / 1e6) + ' MB' : Math.max(1, Math.round(v.size / 1e3)) + ' KB';
  let active = -1;
  marks.forEach((m, i) => { if (m.time <= t + 0.3) active = i; });

  return (
    <div className="watch">
      <div className="glow" aria-hidden="true"><img src={poster} alt="" onError={(e) => (e.target.style.display = 'none')} /></div>
      <div className={(meta ? 'player' : 'player nometa') + (vrOn ? ' isvr' : '')} ref={player} tabIndex={-1} onPointerUp={releaseFocus}>
        <button className="back" onClick={onBack} aria-label="Close" title="Close (Esc)"><Icon name="x" size={22} /></button>
        {hint && <div className="hint" key={hint}>{hint === 'play' || hint === 'pause' ? <Icon name={hint} size={30} /> : hint}</div>}
        <video key={id} ref={el} src={`/api/stream/${id}`} preload="metadata" autoPlay={autoplay} poster={poster} onLoadedMetadata={() => setMeta(true)} onError={() => setMeta(true)} playsInline onSeeked={releaseFocus} x-webkit-airplay="allow"
          onTimeUpdate={(e) => setT(e.target.currentTime)} onPlay={() => { const first = counted.current !== id; counted.current = id; api(`/videos/${id}/played${first ? '?count=1' : ''}`, 'POST').then(() => first && loadV()).catch(() => {}); }} />
        {!vrOn && <Controls key={'c' + id} id={id} video={el} box={player} length={dur} marks={marks} isFs={isFs} onFs={toggleFs} onMark={markNow} onFlash={flash} />}
        {vrOn && el.current && (
          <Suspense fallback={<div className="vrload">Loading VR viewer…</div>}>
            <VrStage key={id} captureRef={vrCapture} video={el.current} vr={v.vr} title={v.title}
              onFormat={(f) => { setV((x) => ({ ...x, vr: f })); api(`/videos/${id}`, 'PATCH', { vr: f }).then(onChange); }}
              onFlat={() => setVrFlat(true)} />
          </Suspense>
        )}
        {vrOn && <button className="fsbtn vrfs" onClick={toggleFs} aria-label={isFs ? 'Exit full screen' : 'Full screen'} title={isFs ? 'Exit full screen' : 'Full screen'}><Icon name={isFs ? 'compress' : 'expand'} size={22} /></button>}
      </div>

      {!v && (
        <div className="wmain wskel" aria-hidden="true">
          <i className="sk t1" /><i className="sk t2" />
          <div className="sk-row"><i className="sk chip" /><i className="sk chip" /><i className="sk chip" /></div>
          <i className="sk l1" /><i className="sk l2" />
        </div>
      )}
      {v && <>
      <div className="wmain">
        <h1>{v.title}</h1>
        <div className="sub meta">
          <span>{fmt(dur)}</span>
          {resInfo(v) && <Res v={v} inline />}
          {v.vr && <button className={vrFlat ? 'res inline vrchip' : 'res inline vrchip on'} onClick={() => setVrFlat(!vrFlat)} title={vrFlat ? 'Switch back to the VR player' : 'Play as a normal video'}>VR · {vrLabel(v.vr)}{vrFlat ? ' (off)' : ''}</button>}
          <span>{size}</span>
          <span>Added {new Date(v.added).toLocaleDateString()}</span>
        </div>
        <div className="sub meta stats">
          <span>{v.plays ? `Watched ${v.plays} time${v.plays === 1 ? '' : 's'}` : 'Not watched yet'}</span>
          {v.last_played > 0 && <span>Last watched {fmtWhen(v.last_played)}</span>}
        </div>
        <div className="acts">
          <button className={'act' + (v.favorite ? ' on' : '')} aria-pressed={!!v.favorite} onClick={() => act('/videos/' + id, 'PATCH', { favorite: !v.favorite })}><Icon name="heart" size={21} /><span>{v.favorite ? 'Favorited' : 'Favorite'}</span></button>
          <button className="act" onClick={markNow}><Icon name="bookmark" size={21} /><span>Mark moment</span></button>
          <button className="act" onClick={() => setPlOpen(true)}><Icon name="stack" size={21} /><span><span className="long">Add to </span>Collection</span></button>
          <button className="act" onClick={() => setEditOpen(true)}><Icon name="edit" size={21} /><span>Edit</span></button>
        </div>
        {note && <p className="note" role="status"><Icon name="check" size={16} />{note}</p>}

        {v.performers.length > 0 && (
          <div className="chips wrap perfrow">
            <Icon name="user" size={16} />
            {v.performers.map((n) => <button key={n} className="chip perf" onClick={() => onPerformer(n)}>{n}</button>)}
          </div>
        )}
        <div className="chips wrap">
          {v.tags.map((tg) => <button key={tg} className="chip" onClick={() => onTag(tg)}>{tg}</button>)}
          {!v.tags.length && <span className="dim">No tags yet</span>}
        </div>
        {v.description && <Desc key={id} text={v.description} />}

        <h2 className="sec">Scenes{marks.length > 0 && <small>{marks.length}</small>}</h2>
        {marks.length ? (
          <>
            <div className="strip">
              {marks.map((m, i) => (
                <div key={m.id} className={i === active ? 'mark on' : 'mark'}>
                  <button className="markimg" onClick={() => jump(m.time)}>
                    <img src={`/api/marks/${m.id}/thumb?v=${m.v || 0}`} alt="" onError={(e) => (e.target.style.display = 'none')} />
                    <span className="mt">{fmt(m.time)}</span>
                  </button>
                  {m.label && <div className="ml">{m.label}</div>}
                </div>
              ))}
            </div>
          </>
        ) : <p className="dim sm">Tap “Mark moment” while watching to save a spot you can jump back to.</p>}
      </div>

      <div className="wside">
        {related === null && <><h2 className="sec">More like this</h2><div className="rels">{Array.from({ length: 5 }, (_, i) => <div key={i} className="relskel"><div className="skel" /><div className="skeltext"><i /><i /></div></div>)}</div></>}
        {related && related.length > 0 && <><h2 className="sec">More like this</h2><div className="rels">{related.map((r) => <RelRow key={r.id} v={r} onOpen={onOpen} />)}</div></>}
      </div>

      </>}

      {plOpen && <PlaylistModal videoId={id} playlists={playlists} onClose={() => setPlOpen(false)} onChange={onChange} />}
      {v && editOpen && <EditModal v={v} marks={marks} onDeleted={() => { setEditOpen(false); onChange(); onBack(); }} onClose={() => setEditOpen(false)} onThumb={setThumb} onFrame={frameForPhoto}
        onSaved={() => { setEditOpen(false); loadV(); loadMarks(); onChange(); setNote('Saved'); }} />}
    </div>
  );
}

// One-time heads-up on a phone that opened voomy over plain http: offline start can't work there
function HttpsNotice({ onOpen }) {
  const [gone, setGone] = useState(() => { try { return localStorage.getItem('voomy-https-note') === '1'; } catch { return false; } });
  const phone = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;
  if (gone || window.isSecureContext || !phone) return null;
  const hide = () => { setGone(true); try { localStorage.setItem('voomy-https-note', '1'); } catch { /* ignore */ } };
  return (
    <div className="httpsnote" role="note">
      <span>This address isn’t https, so your phone can’t show voomy’s own screen when the server is unreachable. <button className="linkish" onClick={onOpen}>How to fix</button></span>
      <button className="x" onClick={hide} aria-label="Dismiss"><Icon name="x" size={18} /></button>
    </div>
  );
}

// Whether this device can show voomy's launch screen and a connection message when the server is unreachable
function OfflineStatus() {
  const [st, setSt] = useState('checking');
  useEffect(() => {
    if (!window.isSecureContext || !('serviceWorker' in navigator)) return setSt('insecure');
    navigator.serviceWorker.getRegistration().then((r) => setSt(r && r.active && navigator.serviceWorker.controller ? 'ready' : 'pending')).catch(() => setSt('pending'));
  }, []);
  return (
    <p className={st === 'ready' ? '' : 'dim'}>
      {st === 'checking' && 'Checking…'}
      {st === 'ready' && '✓ Ready. If the server is off or out of reach, voomy still opens with its launch screen and tells you it can’t connect.'}
      {st === 'pending' && 'Almost set up. Close and reopen voomy once while it can reach the server.'}
      {st === 'insecure' && <>Not available at this address: phones only keep voomy’s launch screen for offline use on a secure (https) address, and you’re on <b>{location.origin}</b>. Without it, a phone shows its own “can’t connect” page when the server is down. The README explains how to get an https address (Tailscale, or a certificate file).</>}
    </p>
  );
}

// "iPhone, Safari" from a user-agent string
const deviceName = (ua = '') => {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Unknown device';
  const br = /Edg\//.test(ua) ? 'Edge' : /(Chrome|CriOS)\//.test(ua) ? 'Chrome' : /(Firefox|FxiOS)\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /curl|node|python/i.test(ua) ? 'Script' : '';
  return br ? `${os}, ${br}` : os;
};
const ACT = {
  login: (r) => r.ok ? `Signed in with ${r.detail === 'passkey' ? 'Face ID / Touch ID' : 'password'}` : `Failed sign-in (${r.detail === 'passkey' ? 'Face ID / Touch ID' : 'wrong password'})`,
  locked: () => 'Blocked: too many attempts',
  logout: () => 'Signed out',
  setup: () => 'Password created',
  password_change: (r) => r.ok ? 'Password changed' : 'Password change failed',
  passkey_add: (r) => `Face ID / Touch ID turned on${r.detail ? ` (${r.detail})` : ''}`,
  passkey_remove: () => 'Face ID / Touch ID turned off',
};

// Lengths showing 0:00, missing thumbnails or hover previews: voomy repairs these by itself after every scan; this button does it now
function RepairPanel() {
  const [r, setR] = useState(null);
  const [ask, setAsk] = useState(false);
  const load = () => api('/repair').then(setR).catch(() => {});
  useEffect(() => { load(); }, []);
  useEffect(() => { if (!r?.running) return; const t = setInterval(load, 1500); return () => clearInterval(t); }, [r?.running]);
  const start = () => api('/repair', 'POST').then(() => { setR((x) => ({ ...(x || {}), running: true, phase: 'Starting…', done: 0, total: 0 })); setTimeout(load, 600); });
  const need = r?.need;
  const todo = need ? need.durations + need.thumbs + need.previews : 0;
  return (
    <section className="panel">
      <h2>Video lengths and previews</h2>
      <p className="dim">voomy fills in missing lengths (0:00), thumbnails and scrub previews automatically after every scan. Use this to run it right now and retry anything that failed earlier.</p>
      {need && !r.running && <p className={todo ? 'sm' : 'dim sm'}>{todo ? `Still needed: ${need.durations} length${need.durations === 1 ? '' : 's'}, ${need.thumbs} thumbnail${need.thumbs === 1 ? '' : 's'}, ${need.previews} scrub preview${need.previews === 1 ? '' : 's'}.` : '✓ Every video has its length, thumbnail and scrub preview.'}</p>}
      {r?.running && (
        <div className="scanbar inpanel" style={{ '--p': `${r.total ? Math.min(100, Math.round((r.done / r.total) * 100)) : 0}%` }} role="progressbar">
          <span>{r.cancel ? 'Stopping…' : `${r.phase || 'Working'}… ${r.done} of ${r.total}`}</span>
          {!r.cancel && <button type="button" className="taskx" aria-label="Cancel" title="Cancel" onClick={() => setAsk(true)}><Icon name="x" size={16} /></button>}
        </div>
      )}
      {ask && <ConfirmModal title="Cancel this task?" text="Stop fixing lengths and previews? What’s already done is kept, and you can run it again any time." action="Stop" cancelLabel="Keep going"
        onConfirm={() => { setAsk(false); api('/repair/cancel', 'POST').then(() => setTimeout(load, 400)); }} onClose={() => setAsk(false)} />}
      {!r?.running && r?.finished > 0 && <p className="dim sm">{r.cancelled ? 'Stopped early. ' : ''}Last run: {r.durations} length{r.durations === 1 ? '' : 's'}, {r.thumbs} thumbnail{r.thumbs === 1 ? '' : 's'}, {r.previews} preview{r.previews === 1 ? '' : 's'} fixed{r.stillBroken ? `. ${r.stillBroken} video${r.stillBroken === 1 ? '' : 's'} couldn’t be read (damaged, still copying, or the drive is offline)` : ''}.</p>}
      <div className="row"><button onClick={start} disabled={!!r?.running}>{r?.running ? 'Working…' : 'Fix lengths and previews'}</button></div>
    </section>
  );
}

const fmtHours = (s) => (s >= 3600 ? `${(s / 3600).toFixed(s >= 36000 ? 0 : 1)} h` : `${Math.round(s / 60)} min`);
const SCAN_WHY = { start: 'Server start', manual: 'Scan now', folders: 'Folders changed' };
function ActivityStats() {
  const [s, setS] = useState(null);
  const load = () => api('/activity/stats').then(setS).catch(() => {});
  useEffect(() => { load(); }, []);
  useEffect(() => { if (!s?.scanning?.running) return; const t = setInterval(load, 2000); return () => clearInterval(t); }, [s?.scanning?.running]);
  if (!s) return null;
  const max = Math.max(1, ...s.perDay.map((d) => d.n));
  const last = s.recent[0];
  return (
    <>
      <section className="panel">
        <h2>Library</h2>
        <div className="stats4">
          <div><div className="big">{s.lib.videos}</div><div className="dim sm">videos</div></div>
          <div><div className="big">{fmtSize(s.lib.bytes)}</div><div className="dim sm">on disk</div></div>
          <div><div className="big">{fmtHours(s.lib.secs)}</div><div className="dim sm">of footage</div></div>
          <div><div className="big">{s.added.week}</div><div className="dim sm">added this week</div></div>
        </div>
        <p className="dim sm">{s.added.day} added in the last 24 hours, {s.added.month} in 30 days.{s.missing ? ` ${s.missing} missing from disk.` : ''}{s.scanning?.running ? ' Scanning now…' : ''}</p>
        <div className="bars" aria-label="Videos imported per day, last 14 days">
          {s.perDay.map((d) => (
            <div key={d.ts} className="barcol" title={`${new Date(d.ts).toLocaleDateString()}: ${d.n} imported`}>
              <div className="bar" style={{ height: `${Math.max(d.n ? 8 : 2, (d.n / max) * 100)}%` }} />
              <span className="dim barlab">{new Date(d.ts).getDate()}</span>
            </div>
          ))}
        </div>
        <p className="dim sm">Imported per day, last 14 days.</p>
      </section>
      <section className="panel">
        <h2>Scans and imports</h2>
        {!s.recent.length && <p className="dim">No scans recorded yet. The next scan will show up here.</p>}
        {last && <p className="sm">Last scan {fmtWhen(last.finished)}: {last.found} files found, {last.added} new, {last.repaired} repaired{last.gone ? `, ${last.gone} gone missing` : ''}. {s.scans} scan{s.scans === 1 ? '' : 's'} recorded in total.</p>}
        <ul className="evlist scanlist">
          {s.recent.map((r) => (
            <li key={r.started} className={r.error ? 'ev bad' : 'ev'}>
              <span className="evdot" aria-hidden="true">{r.error ? '!' : '✓'}</span>
              <div className="evbody">
                <div className="evtitle">{SCAN_WHY[r.trigger] || 'Scan'}: {r.added ? `${r.added} imported` : 'nothing new'}</div>
                <div className="dim sm" title={new Date(r.started).toLocaleString()}>{fmtWhen(r.started)}, {r.found} files in {Math.max(1, Math.round((r.finished - r.started) / 1000))}s{r.repaired ? `, ${r.repaired} repaired` : ''}{r.gone ? `, ${r.gone} missing` : ''}</div>
                {r.error && <div className="dim sm">{r.error}</div>}
              </div>
            </li>
          ))}
        </ul>
        {s.recentImports.length > 0 && (
          <>
            <h3 className="sub3">Recently imported</h3>
            <ul className="evlist scanlist">
              {s.recentImports.map((v) => <li key={v.id} className="ev"><span className="evdot" aria-hidden="true">+</span><div className="evbody"><div className="evtitle">{v.title}</div><div className="dim sm" title={new Date(v.added).toLocaleString()}>{fmtWhen(v.added)}</div></div></li>)}
            </ul>
          </>
        )}
      </section>
    </>
  );
}

function Activity() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const load = () => api('/activity').then(setD).catch(() => setErr('Could not load activity'));
  useEffect(() => { load(); }, []);
  if (err) return <p className="err">{err}</p>;
  if (!d) return <p className="dim">Loading…</p>;
  const where = (r) => [r.place, r.net].filter(Boolean).join(' · ') + (r.ip ? ` (${r.ip})` : '');
  const mine = (r) => r.ip === d.you.ip && r.ua === d.you.ua;
  const toggleGeo = async () => { await api('/activity/geo', 'POST', { on: !d.geo }); load(); };
  const clear = async () => { if (confirm('Clear the whole activity log?')) { await api('/activity', 'DELETE'); load(); } };
  return (
    <>
      <ActivityStats />
      <section className="panel">
        <div className="stats3">
          <div><div className="big">{d.failed24h}</div><div className="dim sm">failed attempts, last 24 hours</div></div>
          <div>
            <div className="big sm2">{d.lastLogin ? fmtWhen(d.lastLogin.ts) : '—'}</div>
            <div className="dim sm">previous sign-in{d.lastLogin ? `, ${deviceName(d.lastLogin.ua)}` : ''}</div>
          </div>
        </div>
      </section>
      <section className="panel">
        <h2>Recent activity</h2>
        {!d.rows.length && <p className="dim">Nothing recorded yet.</p>}
        <ul className="evlist">
          {d.rows.map((r) => (
            <li key={r.id} className={r.ok ? 'ev' : 'ev bad'}>
              <span className="evdot" aria-hidden="true">{r.ok ? '✓' : '!'}</span>
              <div className="evbody">
                <div className="evtitle">{(ACT[r.event] || (() => r.event))(r)}{mine(r) && <span className="evyou">this device</span>}</div>
                <div className="dim sm" title={new Date(r.ts).toLocaleString()}>{fmtWhen(r.ts)}</div>
                <div className="dim sm">{deviceName(r.ua)} from {where(r)}</div>
              </div>
            </li>
          ))}
        </ul>
        {d.rows.length > 0 && <button className="ghostdanger" onClick={clear}>Clear log</button>}
      </section>
      <section className="panel">
        <h2>Locations</h2>
        <p className="dim sm">Addresses are labelled This computer, Home network, Tailscale or Internet. For internet addresses, voomy can also look up an approximate city. That sends the address to ip-api.com, so it is off by default.</p>
        <label className="evcheck"><input type="checkbox" checked={d.geo} onChange={toggleGeo} /> Look up city for internet addresses</label>
      </section>
    </>
  );
}

function VrStatus() {
  const [s, setS] = useState('checking');
  useEffect(() => {
    if (!navigator.xr) return setS(window.isSecureContext ? 'none' : 'insecure');
    navigator.xr.isSessionSupported('immersive-vr').then((ok) => setS(ok ? 'yes' : 'none'), () => setS('none'));
  }, []);
  return (
    <>
      <p className="dim">Mark a video as VR in <b>Edit</b> and it opens in the VR viewer: drag to look around, choose 180°, 360° or flat and mono or 3D with the <b>VR format</b> button.</p>
      <p className={s === 'yes' ? 'vrok' : 'dim'}>
        {s === 'checking' && 'Checking this device…'}
        {s === 'yes' && '✓ This device can play VR in a headset. Open a VR video and tap Launch headset.'}
        {s === 'none' && 'This device can’t start headset VR. You can still look around by dragging.'}
        {s === 'insecure' && 'Headset VR needs an https address (browsers only allow it on secure pages). Dragging to look around works here. See “HTTPS” in the README to set up https, then open voomy from the headset’s browser.'}
      </p>
    </>
  );
}

function Biometric() {
  const [on, setOn] = useState(!!pkStored());
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const ok = pkSupported();
  useEffect(() => { // forget the local marker if the server no longer knows this device
    const id = pkStored(); if (!id) return;
    api('/passkeys').then((l) => { if (!l.some((k) => k.id === id)) { try { localStorage.removeItem(PK); } catch { /* ignore */ } setOn(false); } }).catch(() => {});
  }, []);
  const turnOn = async () => {
    setBusy(true); setMsg('');
    try { await pkRegister(); setOn(true); setMsg('Done. Next time you can sign in with Face ID / Touch ID.'); }
    catch (e) { setMsg(e && e.name === 'NotAllowedError' ? 'Cancelled.' : (e && e.message) || 'Could not turn it on.'); }
    setBusy(false);
  };
  const turnOff = async () => {
    setBusy(true);
    await api('/passkeys/' + encodeURIComponent(pkStored()), 'DELETE').catch(() => {});
    try { localStorage.removeItem(PK); } catch { /* ignore */ }
    setOn(false); setMsg(''); setBusy(false);
  };
  return (
    <section className="panel">
      <h2>Face ID / Touch ID</h2>
      {!ok ? <p className="dim">Needs a secure (https) address. See the “Offline start” note in Preferences for how to set one up.</p> : (
        <>
          <p className="dim">{on ? 'This device can sign in with Face ID / Touch ID instead of typing the password.' : 'Sign in on this device with Face ID / Touch ID instead of typing the password.'}</p>
          {on ? <button onClick={turnOff} disabled={busy}>Turn off for this device</button> : <button className="primary" onClick={turnOn} disabled={busy}>Turn on for this device</button>}
          {msg && <p className="dim">{msg}</p>}
        </>
      )}
    </section>
  );
}

function Settings({ startTab, autoplay, onAutoplay, scan, onScan, onDirsChanged, onLogout }) {
  const [tab, setTab] = useState(startTab || 'library');
  const [dirs, setDirs] = useState([]);
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'velvet');
  const [dupOpen, setDupOpen] = useState(false);
  const [dupMsg, setDupMsg] = useState('');
  const [dir, setDir] = useState('');
  const [msg, setMsg] = useState('');
  const [pw, setPw] = useState({ cur: '', next: '', next2: '' });
  const [pwMsg, setPwMsg] = useState('');
  const [rb, setRb] = useState({ running: false, done: 0, total: 0 });
  useEffect(() => { api('/settings').then((s) => setDirs(s.dirs)); api('/thumbs/status').then(setRb); }, []);
  useEffect(() => {
    if (!rb.running) return;
    const i = setInterval(() => api('/thumbs/status').then(setRb), 2000);
    return () => clearInterval(i);
  }, [rb.running]);

  const addDir = async (e) => {
    e.preventDefault(); setMsg('');
    const r = await api('/settings/dirs', 'POST', { path: dir });
    if (r.error) return setMsg(r.error);
    setDirs(r.dirs); setDir(''); onDirsChanged();
  };
  const rmDir = async (p) => { const r = await api('/settings/dirs/remove', 'POST', { path: p }); setDirs(r.dirs); onDirsChanged(); };
  const rebuild = () => api('/thumbs/rebuild', 'POST').then(() => setRb({ running: true, done: 0, total: 0 }));
  const changePw = async (e) => {
    e.preventDefault(); setPwMsg('');
    if (pw.next !== pw.next2) return setPwMsg("New passwords don't match");
    const r = await api('/auth/password', 'POST', { current: pw.cur, next: pw.next });
    if (r.error) return setPwMsg(r.error);
    setPw({ cur: '', next: '', next2: '' }); setPwMsg('Password updated');
  };

  return (
    <div className="settings">
      <div className="toolbar"><h2 className="heading">Settings</h2><button className="chip setout" onClick={onLogout}><Icon name="logout" size={16} />Log out</button></div>
      <div className="tabs">
        {[['library', 'Library'], ['playback', 'Preferences'], ['account', 'Account'], ['activity', 'Activity']].map(([k, label]) => (
          <button key={k} className={tab === k ? 'tab on' : 'tab'} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>

      {tab === 'library' && (
        <>
          <section className="panel">
            <h2>Folders</h2>
            <p className="dim">Folders on the machine running voomy. Subfolders are included; top-level folder names become tags.</p>
            <ul className="dirs">
              {dirs.map((d) => <li key={d}><span>{d}</span><button onClick={() => rmDir(d)}>Remove</button></li>)}
              {!dirs.length && <li className="dim">No folders yet.</li>}
            </ul>
            <form className="row" onSubmit={addDir}>
              <input className="grow" placeholder="/Users/me/Movies or /mnt/videos" value={dir} onChange={(e) => setDir(e.target.value)} />
              <button disabled={!dir.trim()}>Add &amp; scan</button>
            </form>
            {msg && <p className="err">{msg}</p>}
          </section>
          <section className="panel">
            <h2>Scanning</h2>
            <div className="row">
              <button className="primary" onClick={onScan} disabled={scan?.running}>{scan?.running ? (scan.phase === 'looking' || !scan.found ? 'Looking for videos…' : `Scanning ${scan.done}/${scan.found}…`) : 'Scan now'}</button>
              <span className="dim">Find new videos and make thumbnails.</span>
            </div>
          </section>
          <section className="panel">
            <h2>Duplicates</h2>
            <p className="dim">Look for copies of the same video by comparing titles, lengths, sizes and file contents, then choose which copies to delete from your drive.</p>
            <button onClick={() => setDupOpen(true)}>Find duplicates</button>
            <div className="panelfoot"><button className="linkish" onClick={async () => { await api('/duplicates/dismissed', 'DELETE'); setDupMsg('Done. They will show up in the next search.'); }}>Show groups I marked “not duplicates”</button>{dupMsg && <span className="dim sm"> {dupMsg}</span>}</div>
          </section>
          <RepairPanel />
          <section className="panel">
            <h2>Thumbnails</h2>
            <p className="dim">Re-pick a better frame for every video. Thumbnails you set by hand are kept.</p>
            <div className="row"><button onClick={rebuild} disabled={rb.running}>{rb.running ? `Rebuilding ${rb.done}/${rb.total}…` : 'Rebuild thumbnails'}</button></div>
          </section>
        </>
      )}

      {tab === 'playback' && (
        <>
        <section className="panel">
          <h2>Appearance</h2>
          <div className="themes" role="radiogroup" aria-label="Colour theme">
            {THEMES.map(([k, label]) => <button key={k} type="button" role="radio" aria-checked={theme === k} data-theme={k} className={theme === k ? 'themebtn on' : 'themebtn'} onClick={() => { applyTheme(k); setTheme(k); }}><i /><span>{label}</span>{theme === k && <Icon name="check" size={18} />}</button>)}
          </div>
          <p className="dim">Saved on this device.</p>
        </section>
        <section className="panel">
          <h2>Playback</h2>
          <label className="toggle">
            <input type="checkbox" checked={autoplay} onChange={(e) => onAutoplay(e.target.checked)} />
            <span>Autoplay when opening a video <span className="dim">(this device only)</span></span>
          </label>
        </section>
        <section className="panel">
          <h2>VR videos</h2>
          <VrStatus />
        </section>
        <section className="panel">
          <h2>Offline start</h2>
          <OfflineStatus />
        </section>
        <section className="panel">
          <h2>Keyboard shortcuts</h2>
          <p className="dim">On a video page.</p>
          {[['Space', 'Play / pause'], ['←  →', 'Back / forward 10 seconds'], ['F', 'Full screen'], ['M', 'Mark this moment'], ['Esc', 'Close the video']].map(([k, d]) => (
            <div className="krow" key={k}><kbd>{k}</kbd><span>{d}</span></div>
          ))}
        </section>
        </>
      )}

      {dupOpen && <DuplicateWizard onClose={() => setDupOpen(false)} onChanged={() => {}} />}
      {tab === 'activity' && <Activity />}

      {tab === 'account' && (
        <>
          <section className="panel">
            <h2>Password</h2>
            <form className="col" onSubmit={changePw}>
              <PwInput placeholder="Current password" autoComplete="current-password" value={pw.cur} onChange={(e) => setPw({ ...pw, cur: e.target.value })} />
              <PwInput placeholder="New password (8+ characters)" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
              <PwInput placeholder="Repeat new password" autoComplete="new-password" value={pw.next2} onChange={(e) => setPw({ ...pw, next2: e.target.value })} />
              <button className="primary">Update password</button>
            </form>
            {pwMsg && <p className={pwMsg === 'Password updated' ? 'dim' : 'err'}>{pwMsg}</p>}
          </section>
          <Biometric />
        </>
      )}
    </div>
  );
}

// ---- Face ID / Touch ID (passkeys) -------------------------------------------------------------------------
const PK = 'voomy-passkey'; // id of this device's passkey (per device, not secret)
const pkSupported = () => !!(window.isSecureContext && window.PublicKeyCredential && navigator.credentials);
const toB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const pkStored = () => { try { return localStorage.getItem(PK) || ''; } catch { return ''; } };
async function pkRegister() {
  const { challenge } = await (await fetch('/api/auth/passkey/challenge')).json();
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: fromB64u(challenge), rp: { name: 'voomy', id: location.hostname },
    user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'voomy', displayName: 'voomy' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
    attestation: 'none', timeout: 60000,
  } });
  const pub = cred.response.getPublicKey?.();
  if (!pub) throw new Error('This browser cannot create the key');
  const r = await fetch('/api/passkeys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    id: toB64u(cred.rawId), clientDataJSON: toB64u(cred.response.clientDataJSON), spki: btoa(String.fromCharCode(...new Uint8Array(pub))),
    name: /iPhone|iPad/.test(navigator.userAgent) ? 'iPhone / iPad' : /Mac/.test(navigator.userAgent) ? 'Mac' : 'This device',
  }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Could not save');
  try { localStorage.setItem(PK, toB64u(cred.rawId)); } catch { /* ignore */ }
}
async function pkLogin() {
  const { challenge } = await (await fetch('/api/auth/passkey/challenge')).json();
  const a = await navigator.credentials.get({ publicKey: {
    challenge: fromB64u(challenge), rpId: location.hostname, userVerification: 'required', timeout: 60000,
    allowCredentials: [{ type: 'public-key', id: fromB64u(pkStored()) }],
  } });
  const r = await fetch('/api/auth/passkey/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    id: toB64u(a.rawId), clientDataJSON: toB64u(a.response.clientDataJSON), authenticatorData: toB64u(a.response.authenticatorData), signature: toB64u(a.response.signature),
  }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Not recognised');
}

// password box with a show / hide button
function PwInput({ value, onChange, show: showProp, ...rest }) {
  const [show, setShow] = useState(false);
  return (
    <div className="pwbox">
      <input {...rest} type={show ? 'text' : 'password'} value={value} onChange={onChange} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      <button type="button" className="eye" onMouseDown={(e) => e.preventDefault()} onClick={() => setShow((x) => !x)} aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show} tabIndex={-1}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />{show && <path d="m3 3 18 18" />}
        </svg>
      </button>
    </div>
  );
}

function Gate({ setup, onDone }) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [err, setErr] = useState('');
  const [wait, setWait] = useState(0); // 0 idle, 1 signing in, 2 taking a while
  const bio = !setup && pkSupported() && !!pkStored();
  const useBio = async () => {
    setErr('');
    try { await pkLogin(); onDone(); }
    catch (e) { if (e && e.name !== 'NotAllowedError') setErr(e.message || 'Face ID didn’t work. Use your password.'); }
  };
  const submit = async (e) => {
    e.preventDefault(); setErr('');
    if (setup && pw !== pw2) return setErr("Passwords don't match");
    if (wait) return;
    setWait(1); const slow = setTimeout(() => setWait(2), 1500);
    const r = await fetch('/api/auth/' + (setup ? 'setup' : 'login'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }),
    }).catch(() => null);
    clearTimeout(slow);
    if (!r || gone(r)) { setWait(0); setNet(true); return setErr("Can't reach the server. Try again in a moment."); }
    const j = await r.json().catch(() => ({}));
    if (r.ok) onDone(); else { setWait(0); setErr(j.error || 'Something went wrong'); }
  };
  return (
    <form className="gate" onSubmit={submit}>
      <div className="brand big"><Logo size={40} /><span>voomy</span></div>
      <p className="dim">{setup ? 'Create a password to protect your library.' : 'Enter your password.'}</p>
      {bio && <button type="button" className="primary bio" onClick={useBio}><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M7 3H5a2 2 0 0 0-2 2v2M17 3h2a2 2 0 0 1 2 2v2M7 21H5a2 2 0 0 1-2-2v-2M17 21h2a2 2 0 0 0 2-2v-2M9 9v1.5M15 9v1.5M12 9v4.5h-1M9 16c1.6 1.4 4.4 1.4 6 0" /></svg>Use Face ID / Touch ID</button>}
      {bio && <p className="dim sm or">or use your password</p>}
      <PwInput autoFocus={!bio} placeholder="Password" autoComplete={setup ? 'new-password' : 'current-password'} value={pw} onChange={(e) => setPw(e.target.value)} enterKeyHint="go" />
      {setup && <PwInput placeholder="Repeat password (8+ characters)" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />}
      <button className={wait ? 'primary busy' : 'primary'} disabled={!!wait} aria-live="polite">{wait ? <><Spin />{setup ? 'Creating…' : 'Signing in…'}</> : setup ? 'Create password' : 'Sign in'}</button>
      {wait === 2 && <p className="dim sm">Waiting for the server. If your drive was asleep this can take a few seconds.</p>}
      {err && <p className="err">{err}</p>}
    </form>
  );
}

// A "visit" is one tab or one launch of the home-screen app. sessionStorage lives exactly that long
// (reloads keep it; opening a new tab or relaunching the PWA starts empty), so every new visit asks for the password.
const VISIT = 'voomy-visit';
const visited = () => { try { return sessionStorage.getItem(VISIT) === '1'; } catch { return false; } };
const markVisit = (on) => { try { on ? sessionStorage.setItem(VISIT, '1') : sessionStorage.removeItem(VISIT); } catch {} };

const rememberOk = () => { try { localStorage.setItem('voomy-last-ok', String(Date.now())); } catch { /* ignore */ } };
const lastOk = () => {
  try {
    const t = Number(localStorage.getItem('voomy-last-ok'));
    return t ? new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  } catch { return ''; }
};

function Offline({ onRetry, busy }) {
  const off = typeof navigator !== 'undefined' && navigator.onLine === false;
  const last = lastOk();
  return (
    <div className="offwrap" role="alert">
      <div className="brand big"><Logo size={44} /><span>voomy</span></div>
      <div className="offcard">
        <div className="officon"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M2 8.8a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0"/><path d="M12 20h.01"/><path d="m3 3 18 18" stroke="var(--fav)"/></svg></div>
        <h2>{off ? "You're offline" : "Can't reach your voomy server"}</h2>
        <p className="dim">{off ? 'This device has no connection right now, so your library can’t load.' : 'voomy couldn’t connect, so your library isn’t available right now.'}</p>
        <ul className="offlist">
          {off
            ? <><li>Turn off Airplane Mode</li><li>Connect to Wi-Fi or mobile data</li></>
            : <><li>Is the computer that runs voomy on and awake?</li><li>Are you on the same Wi-Fi, or connected to your VPN or Tailscale?</li></>}
        </ul>
        <button className="primary" onClick={onRetry} disabled={busy}>{busy ? 'Trying…' : 'Try again'}</button>
        <p className="dim sm offmeta">Trying {location.host}, retrying automatically{last ? <><br />Last connected {last}</> : null}</p>
      </div>
    </div>
  );
}

// small pill shown over the app if the connection drops while it's open
function NetBanner({ onRetry }) {
  return (
    <div className="netbanner" role="status">
      <span className="dot" /> Can't reach the server. Retrying…
      <button onClick={onRetry}>Retry</button>
    </div>
  );
}

// shown only if the server takes a moment to answer (e.g. a busy or just-woken machine)
function Connecting() {
  const [show, setShow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setShow(true), 1200); return () => clearTimeout(t); }, []);
  return show ? <div className="connecting" role="status"><Spin />Connecting to voomy…</div> : null;
}

// On phones the on-screen keyboard covers the bottom of the page without resizing it, so a field in a sheet can end up hidden.
// Track the visible area (visualViewport) and let sheets shrink to it, and scroll the focused field into view.
function useKeyboardAware() {
  useEffect(() => {
    const vv = window.visualViewport, root = document.documentElement;
    const upd = () => {
      if (!vv) return;
      const kb = window.innerHeight - vv.height - vv.offsetTop;
      if (kb > 100 || (vv.offsetTop > 0 && window.innerHeight - vv.height > 100)) {
        root.style.setProperty('--vvh', vv.height + 'px'); root.style.setProperty('--vvt', vv.offsetTop + 'px'); root.classList.add('kb-open');
      } else { root.classList.remove('kb-open'); root.style.removeProperty('--vvh'); root.style.removeProperty('--vvt'); }
    };
    const focusIn = (e) => {
      const t = e.target;
      if (!t || !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || !t.closest('.pmodal')) return;
      [250, 600].forEach((ms) => setTimeout(() => { if (document.activeElement === t) t.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, ms));
    };
    vv?.addEventListener('resize', upd); vv?.addEventListener('scroll', upd); document.addEventListener('focusin', focusIn);
    return () => { vv?.removeEventListener('resize', upd); vv?.removeEventListener('scroll', upd); document.removeEventListener('focusin', focusIn); };
  }, []);
}

export default function Root() {
  useKeyboardAware();
  const [st, setSt] = useState(null); // null = still checking, {down:true} = server unreachable
  const [busy, setBusy] = useState(false);
  const down = useNetDown();
  const check = useCallback(() => {
    setBusy(true);
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 25000); // a hung connection counts as "server down"
    return fetch('/api/auth/status', { cache: 'no-store', signal: ac.signal })
      .then((r) => { clearTimeout(to); if (gone(r) || !r.ok) throw new Error('down'); return r.json(); })
      .then((s) => { setNet(false); rememberOk(); setSt(s); })
      .catch(() => { clearTimeout(to); setNet(true); setSt((cur) => (cur && !cur.down ? cur : { down: true })); })
      .finally(() => setBusy(false));
  }, []);
  useEffect(() => { check(); }, [check]);
  useEffect(() => { window.addEventListener('voomy-signed-out', check); return () => window.removeEventListener('voomy-signed-out', check); }, [check]);
  useEffect(() => { if (st) window.__voomySplash?.(); }, [!!st]); // eslint-disable-line react-hooks/exhaustive-deps

  // while the server is unreachable, keep trying quietly and come back as soon as it answers
  useEffect(() => {
    if (!down) return;
    const t = setInterval(check, 4000);
    const now = () => check();
    window.addEventListener('online', now); document.addEventListener('visibilitychange', now);
    return () => { clearInterval(t); window.removeEventListener('online', now); document.removeEventListener('visibilitychange', now); };
  }, [down, check]);
  useEffect(() => { // already recovered but still showing the offline screen
    if (!down && st?.down) check();
  }, [down, st, check]);

  if (!st) return <Connecting />;
  if (st.down) return <Offline onRetry={check} busy={busy} />;
  if (!st.authed || !visited()) return <Gate setup={st.setup} onDone={() => { markVisit(true); setSt({ setup: false, authed: true, justIn: true }); setTimeout(check, 3000); }} />;
  return (
    <>
      {down && <NetBanner onRetry={check} />}
      <Library justIn={!!st.justIn} onLogout={() => { markVisit(false); fetch('/api/auth/logout', { method: 'POST' }).then(check, check); }} />
    </>
  );
}
