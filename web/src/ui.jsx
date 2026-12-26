// Small pieces shared by the app and the player
import React, { useEffect, useState } from 'react';

export const fmt = (s) => {
  s = Math.round(s || 0);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
};

const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  library: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m10 9 5 3-5 3z" fill="currentColor"/>',
  heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  bookmark: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  expand: '<path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/>',
  compress: '<path d="M8 3v3a2 2 0 0 1-2 2H3M16 3v3a2 2 0 0 0 2 2h3M8 21v-3a2 2 0 0 0-2-2H3M16 21v-3a2 2 0 0 1 2-2h3"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  next: '<path d="m9 18 6-6-6-6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/>',
  stack: '<rect x="3" y="9" width="18" height="12" rx="2.5"/><path d="M6 5.5h12M8.5 2.5h7"/>',
  sliders: '<path d="M4 7h8M18 7h2M4 17h2M12 17h8"/><circle cx="15" cy="7" r="2.6"/><circle cx="9" cy="17" r="2.6"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.9 2.9l-.1-.1a1.7 1.7 0 0 0-2.8 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.9l.1-.1a1.7 1.7 0 0 0-1.2-2.8H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.9-2.8l.1.1a1.7 1.7 0 0 0 2.8-1.2V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.9l-.1.1a1.7 1.7 0 0 0 1.2 2.8h.1a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  tag: '<path d="M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4z"/><circle cx="7.5" cy="7.5" r=".8" fill="currentColor"/>',
  trash: '<path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 1.9H8A2 2 0 0 1 6 20L5 6M10 11v6M14 11v6"/>',
  minus: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
  shuffle: '<path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/>',
  big: '<rect x="3" y="3.5" width="18" height="7" rx="1.8"/><rect x="3" y="13.5" width="18" height="7" rx="1.8"/>',
  small: '<rect x="3" y="4" width="7.5" height="7" rx="1.6"/><rect x="13.5" y="4" width="7.5" height="7" rx="1.6"/><rect x="3" y="13.5" width="7.5" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7.5" height="7" rx="1.6"/>',
  play: '<path d="M7 4.6v14.8a1 1 0 0 0 1.5.9l12-7.4a1 1 0 0 0 0-1.8l-12-7.4A1 1 0 0 0 7 4.6z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="5.5" y="4" width="4.6" height="16" rx="1.4" fill="currentColor" stroke="none"/><rect x="13.9" y="4" width="4.6" height="16" rx="1.4" fill="currentColor" stroke="none"/>',
  back10: '<path d="M3.5 12a8.5 8.5 0 1 0 2.8-6.3L3 8.5"/><path d="M3 3.5v5h5"/><path d="M9.3 10.2v5M8 11l1.3-.8M12.6 12.7c0-1.6.7-2.5 1.8-2.5s1.8.9 1.8 2.5-.7 2.5-1.8 2.5-1.8-.9-1.8-2.5z" stroke-width="1.5"/>',
  fwd10: '<path d="M20.5 12a8.5 8.5 0 1 1-2.8-6.3L21 8.5"/><path d="M21 3.5v5h-5"/><path d="M8.8 10.2v5M7.5 11l1.3-.8M12.1 12.7c0-1.6.7-2.5 1.8-2.5s1.8.9 1.8 2.5-.7 2.5-1.8 2.5-1.8-.9-1.8-2.5z" stroke-width="1.5"/>',
  vol: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" fill="currentColor"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.3 6.3a8 8 0 0 1 0 11.4"/>',
  mute: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" fill="currentColor"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
  pip: '<path d="M21 11V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h5"/><rect x="13" y="13.5" width="9" height="6.5" rx="1.5" fill="currentColor"/>',
  airplay: '<path d="M6 17H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-1"/><path d="m12 15 5 6H7z" fill="currentColor"/>',
  alert: '<path d="M12 8.5v4.5M12 16.5h.01"/><circle cx="12" cy="12" r="9"/>',
};
export const Icon = ({ name, size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true"
    strokeLinecap="round" strokeLinejoin="round" dangerouslySetInnerHTML={{ __html: ICONS[name] }} />
);

// The mark: a "v" that is also a projector throwing its beam of light upwards
export const Logo = ({ size = 28 }) => (
  <svg className="mark-logo" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="8.5" className="lg-tile" />
    <path d="M8.2 8.6h15.6L16 23.4z" className="lg-beam" />
    <path d="M8.2 8.8 16 23.2l7.8-14.4" className="lg-v" />
  </svg>
);

export const Spin = () => <span className="btnspin" aria-hidden="true" />;

export function useMedia(q) {
  const [on, set] = useState(() => window.matchMedia(q).matches);
  useEffect(() => { const m = window.matchMedia(q), f = () => set(m.matches); f(); m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, [q]);
  return on;
}

// Preview sprite: a 5x4 sheet of frames per video. Resolves true once the server has built it (it answers 202 while working)
export const FRAMES = 20;
const sprites = new Map();
export const whenSprite = (id) => {
  if (!sprites.has(id)) {
    sprites.set(id, new Promise((ok) => {
      let tries = 0;
      const poll = async () => {
        try {
          const r = await fetch(`/api/videos/${id}/sprite`);
          if (r.status === 200) { await r.blob(); return ok(true); }
          if (r.status !== 202 || ++tries > 80) return ok(false);
        } catch { return ok(false); }
        setTimeout(poll, 1500);
      };
      poll();
    }));
  }
  return sprites.get(id);
};
export const spriteStyle = (id, frame) => ({ backgroundImage: `url(/api/videos/${id}/sprite)`, backgroundSize: '500% 400%',
  backgroundPosition: `${(frame % 5) * 25}% ${Math.floor(frame / 5) * 33.333}%` });
