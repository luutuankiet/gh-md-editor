// Export the drawn lineage graph as a standalone SVG (and a PNG rendered from it) for pull request
// screenshots. Built from the layout data rather than by cloning the DOM, so it needs no stylesheet,
// covers every drawn card even when part of the graph is panned off screen, and keeps the highlight.
import { dbtIcon, matPill } from './icons';

export type ExportCard = { id: string; label: string; type: string; x: number; y: number; w: number; tags?: string[]; mat?: string; dim?: boolean; focus?: boolean; picked?: boolean };
export type ExportEdge = { d: string; dash?: boolean; hot?: boolean; dim?: boolean };
export type ExportOpts = { cards: ExportCard[]; edges: ExportEdge[]; h: number; fg: string; bg: string; font: string; showTags?: boolean; showMat?: boolean };

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const PAD = 24;

export function lineageSvg(o: ExportOpts): { svg: string; w: number; h: number } {
  const H = o.h;
  const x0 = Math.min(...o.cards.map((c) => c.x)) - PAD, y0 = Math.min(...o.cards.map((c) => c.y)) - PAD - 10;
  const x1 = Math.max(...o.cards.map((c) => c.x + c.w)) + PAD, y1 = Math.max(...o.cards.map((c) => c.y)) + H + PAD;
  const w = Math.ceil(x1 - x0), h = Math.ceil(y1 - y0);
  const out: string[] = [];
  out.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="' + x0 + ' ' + y0 + ' ' + w + ' ' + h + '" font-family="' + esc(o.font) + '" font-size="13">');
  out.push('<defs><marker id="a" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M1,1 L7,4 L1,7" fill="none" stroke="' + o.fg + '" stroke-opacity=".42" stroke-width="1.3"/></marker></defs>');
  out.push('<rect x="' + x0 + '" y="' + y0 + '" width="' + w + '" height="' + h + '" fill="' + o.bg + '"/>');
  for (const e of o.edges) {
    if (!e.d) continue;
    out.push('<path d="' + e.d + '" fill="none" stroke="' + o.fg + '" stroke-opacity="' + (e.hot ? '.85' : '.42') + '" stroke-width="' + (e.hot ? 1.6 : 1.2) + '"' + (e.dash ? ' stroke-dasharray="5 4"' : '') + (e.dim ? ' opacity=".12"' : '') + ' marker-end="url(#a)"/>');
  }
  for (const c of o.cards) {
    const ic = dbtIcon(c.type);
    const tags = o.showTags && c.tags?.length ? c.tags : [];
    const stroke = c.picked ? ic.color : o.fg, sop = c.picked ? '1' : c.focus ? '.7' : '.18', sw = c.picked || c.focus ? 2 : 1;
    out.push('<g transform="translate(' + c.x + ',' + c.y + ')"' + (c.dim ? ' opacity=".22"' : '') + '>');
    out.push('<rect x=".5" y=".5" width="' + (c.w - 1) + '" height="' + (H - 1) + '" rx="6" fill="' + o.bg + '" stroke="' + stroke + '" stroke-opacity="' + sop + '" stroke-width="' + sw + '"/>');
    out.push('<rect x="12" y="' + (H - 32) / 2 + '" width="30" height="32" rx="4" fill="' + ic.tile + '"/>');
    out.push('<g transform="translate(20,' + ((H - 32) / 2 + 4) + ')" color="#1c1a19">' + ic.svg.replace(' aria-hidden="true"', '') + '</g>');
    out.push('<text x="27" y="' + ((H - 32) / 2 + 28) + '" text-anchor="middle" font-size="8" font-weight="600" font-family="monospace" fill="#1c1a19">' + ic.abbr + '</text>');
    out.push('<text x="52" y="' + (tags.length ? H / 2 - 3 : H / 2 + 4.5) + '" font-weight="500" fill="' + o.fg + '">' + esc(c.label) + '</text>');
    let tx = 52;
    for (const t of tags) {
      const tw = Math.ceil(t.length * 5.6 + 8);
      out.push('<rect x="' + tx + '" y="' + (H / 2 + 3) + '" width="' + tw + '" height="13" rx="3" fill="' + o.fg + '" fill-opacity=".12"/><text x="' + (tx + 4) + '" y="' + (H / 2 + 13) + '" font-size="9.5" fill="' + o.fg + '" fill-opacity=".85">' + esc(t) + '</text>');
      tx += tw + 3;
    }
    if (o.showMat && c.mat) {
      const mp = matPill(c.mat), pw = Math.ceil(mp.label.length * 6.4 + 12);
      out.push('<rect x="' + (c.w - 8 - pw) + '" y="-9" width="' + pw + '" height="16" rx="6" fill="' + mp.bg + '" stroke="' + mp.border + '"/><text x="' + (c.w - 8 - pw / 2) + '" y="3" text-anchor="middle" font-size="9.5" font-weight="600" fill="#f6f6f6">' + esc(mp.label) + '</text>');
    }
    out.push('</g>');
  }
  out.push('</svg>');
  return { svg: out.join(''), w, h };
}

/** Rasterises the SVG at `scale` (2 = sharp on a retina screen) into a PNG blob. */
export function svgToPng(svg: string, w: number, h: number, scale = 2): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = Math.ceil(w * scale); c.height = Math.ceil(h * scale);
      const g = c.getContext('2d');
      if (!g) return reject(new Error('no 2d canvas'));
      g.scale(scale, scale); g.drawImage(img, 0, 0, w, h);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png');
    };
    img.onerror = () => reject(new Error('the SVG did not render'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });
}

export function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
