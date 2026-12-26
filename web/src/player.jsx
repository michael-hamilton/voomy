// voomy's own playback controls, the same on every device. On a phone: tap shows or hides them, double-tap a side skips
// 10 seconds, and dragging the timeline shows preview frames. With a mouse: click plays or pauses, double-click is full screen.
import React, { useEffect, useRef, useState } from 'react';
import { Icon, Spin, fmt, FRAMES, whenSprite, spriteStyle } from './ui.jsx';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const keep = { rate: 1, volume: 1, muted: false }; // carried from one video to the next while the app is open

export default function Controls({ video, box, id, length, marks, isFs, onFs, onMark, onFlash }) {
  const [s, setS] = useState({ t: 0, d: 0, paused: true, muted: false, vol: 1, rate: 1, buf: 0, busy: false, err: false });
  const [shown, setShown] = useState(true);
  const [scrub, setScrub] = useState(null); // seconds under the finger while dragging the timeline
  const [hover, setHover] = useState(null); // seconds under the mouse
  const [menu, setMenu] = useState(false);
  const [sprite, setSprite] = useState(false);
  const [air, setAir] = useState(false);
  const bar = useRef(null), hideT = useRef(null), tapT = useRef(null), last = useRef({ at: 0, side: 0 }), kind = useRef('mouse'), sum = useRef(0);
  const m = () => video.current;
  const dur = s.d || length || 0;

  useEffect(() => { // mirror the video element
    const v = video.current;
    if (!v) return undefined;
    v.playbackRate = keep.rate; v.volume = keep.volume; v.muted = keep.muted;
    let waitT = null;
    const sync = () => {
      let buf = 0;
      try { for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5) buf = Math.max(buf, v.buffered.end(i)); } catch { /* not ready */ }
      setS((x) => ({ ...x, t: v.currentTime, d: Number.isFinite(v.duration) ? v.duration : 0, paused: v.paused, muted: v.muted, vol: v.volume, rate: v.playbackRate, buf }));
    };
    const wait = () => { clearTimeout(waitT); waitT = setTimeout(() => setS((x) => ({ ...x, busy: true })), 350); }; // only if it takes a moment
    const go = () => { clearTimeout(waitT); setS((x) => ({ ...x, busy: false, err: false })); sync(); };
    const err = () => { clearTimeout(waitT); setS((x) => ({ ...x, busy: false, err: true })); };
    const saveV = () => { keep.volume = v.volume; keep.muted = v.muted; sync(); };
    const saveR = () => { keep.rate = v.playbackRate; sync(); };
    const on = [['timeupdate', sync], ['play', sync], ['pause', sync], ['ended', sync], ['durationchange', sync], ['progress', sync], ['seeked', go], ['playing', go], ['canplay', go],
      ['waiting', wait], ['seeking', wait], ['error', err], ['volumechange', saveV], ['ratechange', saveR]];
    on.forEach(([e, f]) => v.addEventListener(e, f)); sync(); if (v.error) err();
    const av = (e) => setAir(e.availability === 'available');
    v.addEventListener('webkitplaybacktargetavailabilitychanged', av);
    return () => { clearTimeout(waitT); on.forEach(([e, f]) => v.removeEventListener(e, f)); v.removeEventListener('webkitplaybacktargetavailabilitychanged', av); };
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const hold = s.paused || scrub != null || menu; // stays up while paused, dragging or choosing a speed
  const poke = () => { setShown(true); clearTimeout(hideT.current); hideT.current = setTimeout(() => setShown(false), 2800); };
  useEffect(() => { poke(); return () => { clearTimeout(hideT.current); clearTimeout(tapT.current); }; }, [hold]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { // mouse movement anywhere over the player brings the controls back
    const b = box.current; if (!b) return undefined;
    const mv = (e) => { if (e.pointerType === 'mouse') poke(); };
    b.addEventListener('pointermove', mv);
    return () => b.removeEventListener('pointermove', mv);
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  const up = shown || hold;
  useEffect(() => { box.current?.classList.toggle('quiet', !up); }, [up]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = () => { const v = m(); if (!v) return; if (v.paused) v.play().catch(() => {}); else v.pause(); poke(); };
  const skip = (d) => { const v = m(); if (!v) return; v.currentTime = Math.max(0, Math.min(v.duration || dur || Infinity, v.currentTime + d)); };
  const tap = (e) => {
    if (menu) { setMenu(false); return; }
    if (kind.current === 'mouse') { toggle(); return; }
    const r = e.currentTarget.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, side = x < 0.36 ? -1 : x > 0.64 ? 1 : 0, now = Date.now();
    clearTimeout(tapT.current);
    if (side && last.current.side === side && now - last.current.at < 330) { // double tap, and every further tap adds another 10 s
      sum.current += 10; skip(side * 10); onFlash(`${side > 0 ? '+' : '−'}${sum.current}s`); poke();
    } else {
      sum.current = 0;
      if (!up) poke(); else if (!s.paused) tapT.current = setTimeout(() => setShown(false), 340);
    }
    last.current = { at: now, side };
  };

  const at = (e) => { const r = bar.current.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * dur; };
  const loadSprite = () => { if (!sprite) whenSprite(id).then(setSprite); };
  const dragging = useRef(false); // a ref, so the first quick movement isn't missed before the screen updates
  const scrubDown = (e) => { if (!dur) return; e.preventDefault(); try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ } dragging.current = true; loadSprite(); setHover(null); setScrub(at(e)); };
  const scrubMove = (e) => { if (dragging.current) setScrub(at(e)); else if (e.pointerType === 'mouse' && dur) { loadSprite(); setHover(at(e)); } };
  const scrubUp = (e) => { if (!dragging.current) return; dragging.current = false; const t = at(e), v = m(); if (v) v.currentTime = t; setS((x) => ({ ...x, t })); setScrub(null); poke(); };

  const pos = scrub ?? s.t, pct = (x) => `${dur ? Math.min(100, (x / dur) * 100) : 0}%`;
  const peek = scrub ?? hover;
  const pip = typeof document !== 'undefined' && document.pictureInPictureEnabled && !matchMedia('(pointer: coarse)').matches;
  const btn = (name, label, fn, cls = 'pcb', size = 22) => <button type="button" className={cls} aria-label={label} title={label} onClick={fn}><Icon name={name} size={size} /></button>;

  return (
    <div className={(up ? 'pc' : 'pc off') + (scrub != null ? ' scrubbing' : '')}>
      <div className="pctap" onPointerDown={(e) => { kind.current = e.pointerType; }} onClick={tap} onDoubleClick={() => kind.current === 'mouse' && onFs()} />
      {s.err ? (
        <div className="pcerr" role="alert"><Icon name="alert" size={26} /><p>This video can’t be played here. The drive may be offline, or this browser doesn’t support the file’s format.</p></div>
      ) : s.busy ? <div className="pcbusy" role="status" aria-label="Loading"><Spin /></div> : null}
      {!s.err && (
        <div className="pcmid">
          {btn('back10', 'Back 10 seconds', () => { skip(-10); poke(); }, 'pcskip', 30)}
          <button type="button" className={s.busy ? 'pcplay busy' : 'pcplay'} aria-label={s.paused ? 'Play' : 'Pause'} onClick={toggle}><Icon name={s.paused ? 'play' : 'pause'} size={34} /></button>
          {btn('fwd10', 'Forward 10 seconds', () => { skip(10); poke(); }, 'pcskip', 30)}
        </div>
      )}
      <div className="pcbar">
        <div className={scrub != null ? 'seek on' : 'seek'} ref={bar} role="slider" tabIndex={0} aria-label="Seek" aria-valuemin={0} aria-valuemax={Math.round(dur)} aria-valuenow={Math.round(pos)} aria-valuetext={`${fmt(pos)} of ${fmt(dur)}`}
          onPointerDown={scrubDown} onPointerMove={scrubMove} onPointerUp={scrubUp} onPointerCancel={() => { dragging.current = false; setScrub(null); }} onPointerLeave={() => setHover(null)}>
          <span className="seekline"><i className="seekbuf" style={{ width: pct(s.buf) }} /><i className="seekfill" style={{ width: pct(pos) }} />
            {marks.map((k) => <i key={k.id} className="seekmark" style={{ left: pct(k.time) }} />)}
          </span>
          <i className="seekknob" style={{ left: pct(pos) }} />
          {peek != null && (
            <span className="seekpeek" style={{ left: `clamp(var(--pk), ${pct(peek)}, calc(100% - var(--pk)))` }}>
              {sprite && <i style={spriteStyle(id, Math.min(FRAMES - 1, Math.floor((peek / (dur || 1)) * FRAMES)))} />}
              <b>{fmt(peek)}</b>
            </span>
          )}
        </div>
        <div className="pcrow">
          <button type="button" className="pcb finely" aria-label={s.paused ? 'Play' : 'Pause'} title={s.paused ? 'Play (Space)' : 'Pause (Space)'} onClick={toggle}><Icon name={s.paused ? 'play' : 'pause'} size={22} /></button>
          <span className="pctime">{fmt(pos)}<span> / {fmt(dur)}</span></span>
          <span className="grow" />
          {btn('bookmark', 'Mark moment', onMark)}
          <span className="pcspeed">
            <button type="button" className={s.rate === 1 ? 'pcb txt' : 'pcb txt on'} aria-label={`Speed, ${s.rate} times`} aria-expanded={menu} onClick={() => setMenu(!menu)}>{s.rate}×</button>
            {menu && <span className="pcmenu">{SPEEDS.map((r) => <button type="button" key={r} className={r === s.rate ? 'on' : ''} onClick={() => { const v = m(); if (v) v.playbackRate = r; setMenu(false); }}>{r}×</button>)}</span>}
          </span>
          <span className="pcvol">
            {btn(s.muted || !s.vol ? 'mute' : 'vol', s.muted ? 'Unmute' : 'Mute', () => { const v = m(); if (v) v.muted = !v.muted; })}
            <input className="finely" type="range" min="0" max="1" step="0.05" value={s.muted ? 0 : s.vol} aria-label="Volume" style={{ '--p': `${(s.muted ? 0 : s.vol) * 100}%` }} onChange={(e) => { const v = m(); if (v) { v.volume = Number(e.target.value); v.muted = v.volume === 0; } }} />
          </span>
          {air && btn('airplay', 'AirPlay', () => m()?.webkitShowPlaybackTargetPicker?.())}
          {pip && btn('pip', 'Picture in picture', () => { if (document.pictureInPictureElement) document.exitPictureInPicture(); else m()?.requestPictureInPicture?.().catch(() => {}); })}
          {btn(isFs ? 'compress' : 'expand', isFs ? 'Exit full screen' : 'Full screen', onFs, 'pcb fsbtn')}
        </div>
      </div>
    </div>
  );
}
