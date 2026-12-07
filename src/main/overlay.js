'use strict';
// The area picker. Works like a snipping tool: drag to draw, then move it or
// pull a handle to resize, Enter to confirm.

const box = document.getElementById('box');
const bar = document.getElementById('bar');
const size = document.getElementById('size');
const MIN = 40;

let rect = null; // { x, y, w, h } in this window's own pixels
let drag = null;

const W = () => window.innerWidth;
const H = () => window.innerHeight;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function paint() {
  document.body.classList.toggle('has-box', !!rect);
  if (!rect) return;
  box.style.left = `${rect.x}px`;
  box.style.top = `${rect.y}px`;
  box.style.width = `${rect.w}px`;
  box.style.height = `${rect.h}px`;
  const k = window.devicePixelRatio || 1;
  size.textContent = `${Math.round(rect.w * k)} × ${Math.round(rect.h * k)}`;
  size.classList.toggle('inside', rect.y < 30);

  // The buttons sit under the area, or inside its lower edge when there is no room.
  const bw = bar.offsetWidth;
  const bh = bar.offsetHeight;
  let top = rect.y + rect.h + 10;
  if (top + bh > H() - 6) top = rect.y + rect.h - bh - 10;
  bar.style.transform = 'none';
  bar.style.left = `${clamp(rect.x + rect.w - bw, 6, W() - bw - 6)}px`;
  bar.style.top = `${clamp(top, 6, H() - bh - 6)}px`;
}

function normalise(r) {
  let { x, y, w, h } = r;
  if (w < 0) { x += w; w = -w; }
  if (h < 0) { y += h; h = -h; }
  x = clamp(x, 0, W() - 1);
  y = clamp(y, 0, H() - 1);
  w = clamp(w, 1, W() - x);
  h = clamp(h, 1, H() - y);
  return { x, y, w, h };
}

window.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('#bar')) return;
  window.sauronOverlay.claim(); // other screens drop their own half-drawn area
  const handle = e.target.dataset && e.target.dataset.h;
  if (handle && rect) drag = { kind: 'size', handle, from: { ...rect }, px: e.clientX, py: e.clientY };
  else if (rect && e.target === box) drag = { kind: 'move', from: { ...rect }, px: e.clientX, py: e.clientY };
  else { drag = { kind: 'draw', px: e.clientX, py: e.clientY }; rect = null; paint(); }
  document.body.setPointerCapture?.(e.pointerId);
  e.preventDefault();
});

window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.px;
  const dy = e.clientY - drag.py;
  if (drag.kind === 'draw') {
    if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
    rect = normalise({ x: drag.px, y: drag.py, w: dx, h: dy });
  } else if (drag.kind === 'move') {
    rect = { ...drag.from, x: clamp(drag.from.x + dx, 0, W() - drag.from.w), y: clamp(drag.from.y + dy, 0, H() - drag.from.h) };
  } else {
    let { x, y, w, h } = drag.from;
    const hd = drag.handle;
    if (hd.includes('w')) { const nx = clamp(x + dx, 0, x + w - MIN); w += x - nx; x = nx; }
    if (hd.includes('e')) w = clamp(w + dx, MIN, W() - x);
    if (hd.includes('n')) { const ny = clamp(y + dy, 0, y + h - MIN); h += y - ny; y = ny; }
    if (hd.includes('s')) h = clamp(h + dy, MIN, H() - y);
    rect = { x, y, w, h };
  }
  paint();
});

window.addEventListener('pointerup', () => {
  if (!drag) return;
  const drew = drag.kind === 'draw';
  drag = null;
  if (rect && drew && (rect.w < MIN || rect.h < MIN)) rect = null; // a stray click, not an area
  paint();
});

function confirm() {
  if (!rect) return;
  window.sauronOverlay.confirm({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.w), height: Math.round(rect.h) });
}

document.getElementById('go').addEventListener('click', confirm);
document.getElementById('all').addEventListener('click', () => window.sauronOverlay.whole());
document.getElementById('no').addEventListener('click', () => window.sauronOverlay.cancel());
box.addEventListener('dblclick', confirm);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.sauronOverlay.cancel();
  if (e.key === 'Enter') confirm();
});

window.sauronOverlay.onDrop(() => { rect = null; drag = null; paint(); });
window.sauronOverlay.start().then((existing) => {
  if (existing) rect = normalise({ x: existing.x, y: existing.y, w: existing.width, h: existing.height });
  paint();
});
