// VR / 180 / 360 / 3D video viewer. Works in a normal browser window (drag to look around) and in a headset through WebXR
// (Meta Quest Browser etc.; WebXR needs an https address). Loaded on demand, so normal videos never pay for it.
import { useEffect, useRef, useState } from 'react';
import { Icon } from './ui.jsx';
import * as THREE from 'three';
import { parseVr, joinVr, PROJ_LABEL, LAYOUT_LABEL } from './vrformat.js';

// Sphere (or screen) whose texture coordinates pick out one eye's part of the video frame.
function makeGeometry(proj, layout, eye, aspect) {
  const pos = [], uv = [], idx = [];
  const eyeUv = (u, v) => {
    if (layout === 'sbs') return [eye === 'R' ? 0.5 + u / 2 : u / 2, v];
    if (layout === 'tb') return [u, eye === 'R' ? v / 2 : 0.5 + v / 2]; // top half is the left eye
    return [u, v];
  };
  if (proj === 'flat') {
    const h = 2.4, w = h * aspect;
    for (const [x, y, u, v] of [[-w / 2, -h / 2, 0, 0], [w / 2, -h / 2, 1, 0], [w / 2, h / 2, 1, 1], [-w / 2, h / 2, 0, 1]]) { pos.push(x, y + 0.2, -3); uv.push(...eyeUv(u, v)); }
    idx.push(0, 1, 2, 0, 2, 3);
  } else {
    const U = 64, V = 48, span = proj === '360' ? Math.PI * 2 : Math.PI, t0 = -span / 2, R = 50;
    for (let j = 0; j <= V; j++) {
      const phi = -Math.PI / 2 + (Math.PI * j) / V;
      for (let i = 0; i <= U; i++) {
        const th = t0 + (span * i) / U;
        pos.push(R * Math.cos(phi) * Math.sin(th), R * Math.sin(phi), -R * Math.cos(phi) * Math.cos(th)); // theta 0 is straight ahead (-z), +theta to the right
        uv.push(...eyeUv(i / U, j / V));
      }
    }
    for (let j = 0; j < V; j++) for (let i = 0; i < U; i++) { const a = j * (U + 1) + i, b = a + U + 1; idx.push(a, b, a + 1, b, b + 1, a + 1); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

const mmss = (s) => { s = Math.max(0, Math.round(s || 0)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };

export default function VrStage({ video, vr, title, onFormat, onFlat, captureRef }) {
  const wrap = useRef(null), canvas = useRef(null);
  const api = useRef({}); // things the render loop needs to read
  const fmtRef = useRef(parseVr(vr));
  const [fmt, setFmt] = useState(parseVr(vr));
  const [open, setOpen] = useState(false);
  const [xr, setXr] = useState('checking'); // checking | yes | no | insecure
  const [err, setErr] = useState('');
  const [inVr, setInVr] = useState(false);
  const [cur, setCur] = useState(0), [dur, setDur] = useState(0), [paused, setPaused] = useState(true);
  const [idle, setIdle] = useState(false);
  const [wakeN, setWakeN] = useState(0);

  useEffect(() => { const f = parseVr(vr); setFmt(f); fmtRef.current = f; api.current.rebuild?.(); }, [vr]);

  // ---- renderer, scene, input -------------------------------------------------------------------------------------
  useEffect(() => {
    let renderer;
    try { renderer = new THREE.WebGLRenderer({ canvas: canvas.current, antialias: true, preserveDrawingBuffer: false }); }
    catch { setErr('This browser cannot draw 3D (WebGL is off).'); return undefined; }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.xr.enabled = true; renderer.xr.setReferenceSpaceType('local');
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(80, 16 / 9, 0.05, 200);
    camera.rotation.order = 'YXZ';
    const tex = new THREE.VideoTexture(video);
    tex.colorSpace = THREE.SRGBColorSpace; tex.minFilter = tex.magFilter = THREE.LinearFilter; tex.generateMipmaps = false;
    const mat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide, toneMapped: false });
    let meshes = [], look = { yaw: 0, pitch: 0, fov: 80 };

    const rebuild = () => {
      meshes.forEach((m) => { scene.remove(m); m.geometry.dispose(); }); meshes = [];
      const f = fmtRef.current, vw = video.videoWidth || 1920, vh = video.videoHeight || 1080;
      const aspect = f.layout === 'sbs' ? vw / 2 / vh : f.layout === 'tb' ? vw / (vh / 2) : vw / vh;
      if (f.layout === 'mono') { const m = new THREE.Mesh(makeGeometry(f.proj, 'mono', 'L', aspect), mat); scene.add(m); meshes.push(m); }
      else {
        const L = new THREE.Mesh(makeGeometry(f.proj, f.layout, 'L', aspect), mat), R = new THREE.Mesh(makeGeometry(f.proj, f.layout, 'R', aspect), mat);
        L.layers.set(f.swap ? 2 : 1); R.layers.set(f.swap ? 1 : 2); // layer 1 = left eye, 2 = right eye
        scene.add(L, R); meshes.push(L, R);
      }
      applyLayers();
    };
    // outside a headset only the left-eye layer is shown; in a headset three.js adds each eye's layer itself
    const applyLayers = () => { if (renderer.xr.isPresenting) camera.layers.disable(1); else camera.layers.enable(1); };
    api.current.rebuild = rebuild; api.current.look = look;
    video.addEventListener('loadedmetadata', rebuild);
    rebuild();

    // ---- in-headset heads-up display (progress + state), shown briefly after any input
    const hudCanvas = document.createElement('canvas'); hudCanvas.width = 1024; hudCanvas.height = 200;
    const hudTex = new THREE.CanvasTexture(hudCanvas); hudTex.colorSpace = THREE.SRGBColorSpace;
    const hud = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 0.293), new THREE.MeshBasicMaterial({ map: hudTex, transparent: true, depthTest: false, toneMapped: false }));
    hud.renderOrder = 10; hud.visible = false; scene.add(hud);
    let hudUntil = 0, hudDrawn = 0;
    const drawHud = () => {
      const c = hudCanvas.getContext('2d'); c.clearRect(0, 0, 1024, 200);
      c.fillStyle = 'rgba(15,15,22,.82)'; c.beginPath(); c.roundRect(0, 0, 1024, 200, 36); c.fill();
      c.fillStyle = '#fff'; c.font = '600 44px system-ui, sans-serif'; c.textBaseline = 'middle';
      c.fillText(video.paused ? '❚❚  Paused' : '▶  Playing', 40, 56);
      c.textAlign = 'right'; c.fillText(`${mmss(video.currentTime)} / ${mmss(video.duration)}`, 984, 56); c.textAlign = 'left';
      c.fillStyle = '#ffffff33'; c.fillRect(40, 118, 944, 16);
      c.fillStyle = '#b79cff'; c.fillRect(40, 118, 944 * Math.min(1, (video.currentTime || 0) / (video.duration || 1)), 16);
      c.fillStyle = '#9b9bb0'; c.font = '500 30px system-ui, sans-serif'; c.fillText('Trigger: play / pause     Stick left / right: skip 10 s', 40, 168);
      hudTex.needsUpdate = true;
    };
    const showHud = () => {
      hudUntil = performance.now() + 4000;
      if (!hud.visible) { // put it in front of where the viewer is looking, a bit below eye level
        const xrCam = renderer.xr.getCamera(), p = new THREE.Vector3(), d = new THREE.Vector3();
        xrCam.getWorldPosition(p); xrCam.getWorldDirection(d); d.y = 0; if (d.lengthSq() < 1e-4) d.set(0, 0, -1); d.normalize();
        hud.position.set(p.x + d.x * 1.8, p.y - 0.55, p.z + d.z * 1.8); hud.lookAt(p.x, p.y - 0.4, p.z);
      }
      hud.visible = true; drawHud();
    };
    const toggle = () => (video.paused ? video.play() : video.pause());
    const seek = (dt) => { video.currentTime = Math.max(0, Math.min((video.duration || 1e9) - 0.1, video.currentTime + dt)); };

    const onSessionStart = () => { setInVr(true); applyLayers(); };
    const onSessionEnd = () => { setInVr(false); hud.visible = false; applyLayers(); };
    renderer.xr.addEventListener('sessionstart', onSessionStart); renderer.xr.addEventListener('sessionend', onSessionEnd);
    const edges = new Map();
    const frame = (time) => {
      if (renderer.xr.isPresenting) {
        const session = renderer.xr.getSession();
        for (const src of session?.inputSources || []) {
          const gp = src.gamepad; if (!gp) continue;
          const x = gp.axes[2] ?? gp.axes[0] ?? 0, key = src.handedness + 'x', last = edges.get(key) || 0;
          if (Math.abs(x) > 0.7 && time - last > 450) { edges.set(key, time); seek(x > 0 ? 10 : -10); showHud(); }
          const a = gp.buttons[4]?.pressed, ka = src.handedness + 'a';
          if (a && !edges.get(ka)) showHud(); edges.set(ka, a);
        }
        if (hud.visible) { if (time > hudUntil) hud.visible = false; else if (time - hudDrawn > 250) { hudDrawn = time; drawHud(); } }
        renderer.render(scene, camera);
        return;
      }
      camera.rotation.set(look.pitch, look.yaw, 0);
      if (camera.fov !== look.fov) { camera.fov = look.fov; camera.updateProjectionMatrix(); }
      renderer.render(scene, camera);
    };
    renderer.setAnimationLoop(frame);
    api.current.onSelect = () => { toggle(); showHud(); };
    api.current.renderer = renderer; api.current.showHud = showHud;

    // JPEG of exactly what the viewer shows right now (one eye, current look direction and zoom), cropped to 16:9
    if (captureRef) captureRef.current = (w) => {
      if (renderer.xr.isPresenting) return Promise.resolve(null);
      renderer.render(scene, camera); // draw, then copy in the same task so the canvas still holds the picture
      const src = renderer.domElement, sw = src.width, sh = src.height, ratio = 16 / 9;
      let cw = sw, ch = sw / ratio; if (ch > sh) { ch = sh; cw = sh * ratio; }
      const c = document.createElement('canvas'); c.width = w; c.height = Math.round(w / ratio);
      c.getContext('2d').drawImage(src, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, c.width, c.height);
      return new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.85));
    };

    // ---- window size
    const fit = () => { const w = wrap.current.clientWidth, h = wrap.current.clientHeight; if (!w || !h) return; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); };
    const ro = new ResizeObserver(fit); ro.observe(wrap.current); fit();

    // ---- drag to look, wheel / pinch to zoom, tap to play or pause
    const ptrs = new Map(); let moved = 0, pinch = 0;
    const el = canvas.current;
    const down = (e) => { el.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY }); moved = 0; if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); } };
    const move = (e) => {
      const p = ptrs.get(e.pointerId); if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY; moved += Math.abs(dx) + Math.abs(dy);
      if (ptrs.size === 2) { const [a, b] = [...ptrs.values()], d = Math.hypot(a.x - b.x, a.y - b.y); look.fov = Math.max(35, Math.min(110, look.fov - (d - pinch) * 0.15)); pinch = d; return; }
      const k = (look.fov / 80) * 0.0045; look.yaw += dx * k; look.pitch = Math.max(-1.45, Math.min(1.45, look.pitch + dy * k));
    };
    const up = (e) => { ptrs.delete(e.pointerId); if (!ptrs.size && moved < 6 && e.type === 'pointerup') toggle(); };
    const wheel = (e) => { e.preventDefault(); look.fov = Math.max(35, Math.min(110, look.fov + e.deltaY * 0.05)); };
    el.addEventListener('pointerdown', down); el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up); el.addEventListener('wheel', wheel, { passive: false });

    return () => {
      renderer.setAnimationLoop(null);
      try { renderer.xr.getSession()?.end(); } catch { /* not in a session */ }
      ro.disconnect(); video.removeEventListener('loadedmetadata', rebuild);
      renderer.xr.removeEventListener('sessionstart', onSessionStart); renderer.xr.removeEventListener('sessionend', onSessionEnd);
      el.removeEventListener('pointerdown', down); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); el.removeEventListener('wheel', wheel);
      meshes.forEach((m) => m.geometry.dispose()); hud.geometry.dispose(); hud.material.dispose(); hudTex.dispose(); mat.dispose(); tex.dispose(); renderer.dispose();
      if (captureRef) captureRef.current = null;
      api.current = {};
    };
  }, [video]);

  // ---- what can this device do?
  useEffect(() => {
    if (!navigator.xr) { setXr(window.isSecureContext ? 'no' : 'insecure'); return; }
    navigator.xr.isSessionSupported('immersive-vr').then((ok) => setXr(ok ? 'yes' : 'no'), () => setXr('no'));
  }, []);

  // ---- mirror the video's state for the on-screen controls
  useEffect(() => {
    const sync = () => { setCur(video.currentTime); setDur(video.duration || 0); setPaused(video.paused); };
    const evs = ['timeupdate', 'play', 'pause', 'durationchange', 'loadedmetadata', 'seeked'];
    evs.forEach((e) => video.addEventListener(e, sync)); sync();
    return () => evs.forEach((e) => video.removeEventListener(e, sync));
  }, [video]);

  // hide the bar while playing and idle
  useEffect(() => {
    if (paused || open) { setIdle(false); return undefined; }
    const t = setTimeout(() => setIdle(true), 3000); return () => clearTimeout(t);
  }, [paused, open, wakeN]);
  const wake = () => { setIdle(false); setWakeN((n) => n + 1); };

  const enterVr = async () => {
    setErr('');
    try {
      const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor'] });
      session.addEventListener('select', () => api.current.onSelect?.());
      await api.current.renderer.xr.setSession(session);
      video.play().catch(() => {});
      api.current.showHud?.();
    } catch (e) { setErr(e && e.name === 'NotAllowedError' ? 'The headset did not allow VR for this page.' : `Could not start VR: ${(e && e.message) || e}`); }
  };

  const change = (patch) => {
    const next = { ...fmt, ...patch }; if (next.layout === 'mono') next.swap = false;
    setFmt(next); fmtRef.current = next; api.current.rebuild?.(); onFormat(joinVr(next));
  };
  const seg = (key, labels) => (
    <div className="vrseg" role="group">
      {Object.entries(labels).map(([k, label]) => <button key={k} type="button" className={String(fmt[key]) === k ? 'on' : ''} onClick={() => change({ [key]: k })}>{label}</button>)}
    </div>
  );

  return (
    <div className="vrstage" ref={wrap} onPointerMove={wake} onPointerDown={wake}>
      <canvas ref={canvas} className="vrcanvas" aria-label={`VR video: ${title || ''}`} />
      {err && <div className="vrerr">{err} <button type="button" onClick={onFlat}>Play as normal video</button></div>}
      {inVr && <div className="vrerr">In VR. Trigger plays or pauses; push the stick left or right to skip.</div>}
      <div className={idle ? 'vrbar off' : 'vrbar'} onPointerDown={(e) => e.stopPropagation()}>
        {open && (
          <div className="vrpanel">
            <div className="vrrow"><span>Shape</span>{seg('proj', PROJ_LABEL)}</div>
            <div className="vrrow"><span>3D layout</span>{seg('layout', LAYOUT_LABEL)}</div>
            {fmt.layout !== 'mono' && <label className="vrrow vrcheck"><input type="checkbox" checked={fmt.swap} onChange={(e) => change({ swap: e.target.checked })} /> Swap eyes (if 3D looks inside out)</label>}
            <p className="dim sm">Saved for this video. Drag to look around, scroll or pinch to zoom.</p>
            <button type="button" className="vrlink" onClick={onFlat}>This isn’t a VR video: play it normally</button>
          </div>
        )}
        <div className="vrseekrow">
          <span className="vrtime">{mmss(cur)}</span>
          <input type="range" className="vrseek" style={{ "--p": (dur ? (cur / dur) * 100 : 0) + "%" }} min="0" max={dur || 0} step="0.1" value={Math.min(cur, dur || 0)} onChange={(e) => { video.currentTime = Number(e.target.value); }} aria-label="Seek" />
          <span className="vrtime">{mmss(dur)}</span>
        </div>
        <div className="vrctl">
          <button type="button" className="vrbtn ic" onClick={() => (video.paused ? video.play() : video.pause())} aria-label={paused ? 'Play' : 'Pause'}><Icon name={paused ? 'play' : 'pause'} size={20} /></button>
          <button type="button" className={open ? 'vrbtn on' : 'vrbtn'} onClick={() => setOpen(!open)} aria-expanded={open}>VR format</button>
          <button type="button" className="vrbtn go" onClick={enterVr} disabled={xr !== 'yes'}>Launch headset</button>
        </div>
      </div>
    </div>
  );
}
