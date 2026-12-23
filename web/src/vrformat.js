// VR format string stored per video: "<projection>/<layout>[/swap]"
//   projection: 180 (half sphere) | 360 (full sphere) | flat (a big virtual screen)
//   layout:     mono | sbs (side-by-side 3D) | tb (top-bottom 3D)
export const DEFAULT_VR = '180/sbs';
export const parseVr = (s) => { const [proj = '180', layout = 'mono', swap] = String(s || DEFAULT_VR).split('/'); return { proj, layout, swap: swap === 'swap' }; };
export const joinVr = ({ proj, layout, swap }) => `${proj}/${layout}${swap && layout !== 'mono' ? '/swap' : ''}`;
export const PROJ_LABEL = { 180: '180°', 360: '360°', flat: 'Flat screen' };
export const LAYOUT_LABEL = { mono: 'Mono (2D)', sbs: 'Side by side (3D)', tb: 'Top / bottom (3D)' };
export const vrLabel = (s) => { const f = parseVr(s); return `${PROJ_LABEL[f.proj]} · ${f.layout === 'mono' ? '2D' : f.layout === 'sbs' ? '3D SBS' : '3D TB'}`; };

// Best guess from a file name (VR files are usually named like Name_180_LR.mp4, Name_360_TB.mp4, Name_VR180_SBS.mp4)
export const guessVr = (name = '') => {
  const n = String(name).toLowerCase(), tok = (re) => new RegExp('(^|[^a-z0-9])(' + re + ')([^a-z0-9]|$)').test(n);
  const sbs = tok('lr|sbs|3dh|sidebyside|side-by-side|half-sbs|full-sbs'), tb = tok('tb|ou|3dv|topbottom|top-bottom|overunder|over-under');
  const p360 = tok('360|vr360|equirect|erp|mono360'), p180 = tok('180|vr180|fisheye|mkx200|mkx220|rf52|180x180');
  if (!p360 && !p180 && !sbs && !tb && !tok('vr')) return null;
  return { proj: p360 ? '360' : '180', layout: tb ? 'tb' : sbs ? 'sbs' : p360 ? 'mono' : 'sbs', swap: false };
};
