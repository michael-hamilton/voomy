// voomy service worker: keeps the app shell (page, scripts, icons) so the app can start with no server connection.
// Videos, thumbnails and all /api data are never cached.
const C = 'voomy-v4';
const SHELL = ['/manifest.webmanifest', '/favicon.svg', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
   try {
    const c = await caches.open(C);
    const res = await fetch('/', { cache: 'reload' });
    if (!res.ok) throw new Error('no shell');
    await c.put('/', res.clone());
    const html = await res.text();
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
    await Promise.all(SHELL.map((u) => c.add(u).catch(() => {}))); // icons: nice to have
    await Promise.all(assets.map((u) => c.add(u).catch(() => {}))); // scripts and styles: saved when possible, fetched live otherwise
    for (const req of await c.keys()) { // drop scripts/styles from older builds
      const p = new URL(req.url).pathname;
      if (p.startsWith('/assets/') && !assets.includes(p)) await c.delete(req);
    }
   } catch (err) { /* never block installing: the app still works online */ }
  })());
  self.skipWaiting();
});

self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => clients.claim())
));

// Last resort when there is no saved copy of the app and the server can't be reached: still show the logo, then the problem.
const OFFLINE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0d0d12"><title>voomy</title><style>
html,body{margin:0;min-height:100%;background:#0d0d12;color:#f1f1f5;font:16px/1.45 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}
.w{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:22px;padding:24px 16px;box-sizing:border-box}
.b{display:flex;align-items:center;gap:8px;font:800 30px/1 system-ui,sans-serif;letter-spacing:-.02em}.b b{background:linear-gradient(135deg,#7c5cff,#ff4d8d);-webkit-background-clip:text;background-clip:text;color:transparent}
.c{width:min(360px,100%);display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center;background:#16161d;border:1px solid #2a2a35;border-radius:18px;padding:24px 20px 18px;box-sizing:border-box}
.i{width:58px;height:58px;display:grid;place-items:center;border-radius:50%;background:#1f1f29;color:#8d8da0}
h1{margin:2px 0 0;font-size:19px}p{margin:0;color:#8d8da0}.s{font-size:13px;line-height:1.5;word-break:break-all}
ul{align-self:stretch;text-align:left;margin:4px 0 6px;padding:12px 14px 12px 32px;background:#0d0d12;border-radius:12px;color:#8d8da0;font-size:14px;line-height:1.45}li+li{margin-top:4px}
button{align-self:stretch;padding:12px;border:0;border-radius:12px;color:#fff;font:600 16px system-ui,sans-serif;background:linear-gradient(135deg,#7c5cff,#ff4d8d)}
#sp{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;background:#0d0d12;font:800 34px/1 system-ui,sans-serif;letter-spacing:-.02em;animation:o .4s 1.1s forwards}
#sp svg{width:84px;height:84px;filter:drop-shadow(0 8px 30px rgba(124,92,255,.45));animation:pop .7s cubic-bezier(.2,.9,.3,1.2) both}
#sp b{background:linear-gradient(135deg,#7c5cff,#ff4d8d);-webkit-background-clip:text;background-clip:text;color:transparent}
@keyframes o{to{opacity:0;visibility:hidden}}@keyframes pop{from{transform:scale(.6);opacity:0}to{transform:none;opacity:1}}
</style></head><body>
<div class="w"><div class="b"><svg width="44" height="44" viewBox="0 0 32 32"><defs><linearGradient id="h" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c5cff"/><stop offset="1" stop-color="#ff4d8d"/></linearGradient></defs><rect width="32" height="32" rx="9" fill="url(#h)"/><path d="M12.5 9.5v13l11-6.5z" fill="#fff"/></svg><b>voomy</b></div>
<div class="c"><div class="i"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8.8a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0"/><path d="M12 20h.01"/><path d="m3 3 18 18" stroke="#ff4d8d"/></svg></div>
<h1 id="t">Can't reach your voomy server</h1><p id="d">voomy couldn't connect, so your library isn't available right now.</p>
<ul id="l"><li>Is the computer that runs voomy on and awake?</li><li>Are you on the same Wi-Fi, or connected to your VPN or Tailscale?</li></ul>
<button id="r">Try again</button><p class="s" id="m"></p></div></div>
<div id="sp"><svg viewBox="0 0 32 32"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c5cff"/><stop offset="1" stop-color="#ff4d8d"/></linearGradient></defs><rect width="32" height="32" rx="9" fill="url(#g)"/><path d="M12.5 9.5v13l11-6.5z" fill="#fff"/></svg><b>voomy</b></div>
<script>
var $=function(i){return document.getElementById(i)};
function fill(){
  var off=navigator.onLine===false,last='';
  try{var t=+localStorage.getItem('voomy-last-ok');if(t)last=new Date(t).toLocaleString([],{weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})}catch(e){}
  if(off){$('t').textContent="You're offline";$('d').textContent="This device has no connection right now, so your library can't load.";$('l').innerHTML='<li>Turn off Airplane Mode</li><li>Connect to Wi-Fi or mobile data</li>'}
  $('m').innerHTML='Trying '+location.host+' · retries automatically'+(last?'<br>Last connected '+last:'');
}
try{if(sessionStorage.getItem('voomy-splash')==='1')$('sp').style.display='none';else sessionStorage.setItem('voomy-splash','1')}catch(e){}
function retry(){var b=$('r');b.textContent='Trying…';fetch('/api/auth/status',{cache:'no-store'}).then(function(r){if(r.ok)location.reload();else b.textContent='Try again'}).catch(function(){b.textContent='Try again'});fill()}
$('r').onclick=retry;fill();setInterval(retry,4000);addEventListener('online',retry);
</script></body></html>`;

const timeout = (ms) => new Promise((_, rej) => setTimeout(rej, ms));

self.addEventListener('fetch', (e) => {
  const req = e.request, u = new URL(req.url);
  if (req.method !== 'GET' || u.origin !== location.origin) return;
  if (req.mode === 'navigate') { // fresh page when the server answers quickly, otherwise the saved one
    e.respondWith((async () => {
      try {
        const r = await Promise.race([fetch(req), timeout(3000)]);
        if (!r.ok) throw new Error('bad');
        const keep = r.clone(); // clone before the body is handed to the page
        caches.open(C).then((c) => c.put('/', keep)).catch(() => {});
        return r;
      } catch { return (await caches.match('/')) || new Response(OFFLINE_PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }); }
    })());
    return;
  }
  if (u.pathname.startsWith('/assets/') || SHELL.includes(u.pathname)) { // static files: saved copy first
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((r) => {
      if (r.ok) { const cp = r.clone(); caches.open(C).then((c) => c.put(req, cp)); }
      return r;
    })));
  }
});
