// Small SVG drawings for the desktop/mobile/VS Code surfaces. Pure vector, fixed
// mid-tone colours that read on light and dark backgrounds.

export const C = {
  green: '#3FA66B',
  blue: '#4F86E8',
  amber: '#D99A2B',
  red: '#D9534F',
  violet: '#8B6FD6',
  gray: '#8A8F98',
  track: '#8A8F9840',
}

export type IconName = 'flow' | 'check' | 'spin' | 'fail' | 'layers' | 'agents' | 'pending' | 'clock' | 'hourglass' | 'flag' | 'tokens' | 'chip'

const GLYPH: Record<IconName, (c: string) => string> = {
  // three linked nodes
  flow: c =>
    `<circle cx="8" cy="8.5" r="1.8" fill="${c}"/><circle cx="16" cy="8.5" r="1.8" fill="${c}"/><circle cx="12" cy="15.5" r="1.8" fill="${c}"/>` +
    `<path d="M9.4 9.8 11 13.8M14.6 9.8 13 13.8M9.8 8.5h4.4" stroke="${c}" stroke-width="1.4" fill="none" stroke-linecap="round"/>`,
  check: c => `<path d="M8 12.3l2.7 2.7L16.2 9.4" stroke="${c}" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`,
  spin: c =>
    `<g><path d="M12 7.2a4.8 4.8 0 1 1-4.8 4.8" stroke="${c}" stroke-width="2" fill="none" stroke-linecap="round"/>` +
    `<animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1.6s" repeatCount="indefinite"/></g>`,
  fail: c => `<path d="M9.2 9.2l5.6 5.6M14.8 9.2l-5.6 5.6" stroke="${c}" stroke-width="2" fill="none" stroke-linecap="round"/>`,
  layers: c =>
    `<path d="M12 7l5 2.6-5 2.6-5-2.6z" fill="${c}" opacity=".9"/>` +
    `<path d="M7 12.2l5 2.6 5-2.6M7 14.8l5 2.6 5-2.6" stroke="${c}" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`,
  agents: c =>
    `<rect x="7.5" y="9" width="9" height="7" rx="2" stroke="${c}" stroke-width="1.6" fill="none"/>` +
    `<circle cx="10.4" cy="12.5" r="1" fill="${c}"/><circle cx="13.6" cy="12.5" r="1" fill="${c}"/><path d="M12 9V6.8" stroke="${c}" stroke-width="1.6" stroke-linecap="round"/>`,
  pending: c => `<circle cx="12" cy="12" r="1.6" fill="${c}"/>`,
  clock: c => `<path d="M12 8v4.2l2.6 1.6" stroke="${c}" stroke-width="1.8" fill="none" stroke-linecap="round"/>`,
  hourglass: c =>
    `<path d="M9 7h6M9 17h6M9.6 7c0 2.6 4.8 2.6 4.8 5s-4.8 2.4-4.8 5M14.4 7c0 2.6-4.8 2.6-4.8 5s4.8 2.4 4.8 5" stroke="${c}" stroke-width="1.5" fill="none" stroke-linecap="round"/>`,
  flag: c =>
    `<path d="M9 17V7.5M9 7.8c2-1 3.4.9 6 0v4.6c-2.6.9-4-1-6 0" stroke="${c}" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`,
  tokens: c =>
    `<ellipse cx="12" cy="8.6" rx="4.4" ry="1.9" stroke="${c}" stroke-width="1.5" fill="none"/><path d="M7.6 8.6v3.4c0 1 2 1.9 4.4 1.9s4.4-.9 4.4-1.9V8.6M7.6 12v3.4c0 1 2 1.9 4.4 1.9s4.4-.9 4.4-1.9V12" stroke="${c}" stroke-width="1.5" fill="none"/>`,
  chip: c =>
    `<rect x="8.2" y="8.2" width="7.6" height="7.6" rx="1.6" stroke="${c}" stroke-width="1.6" fill="none"/><rect x="10.6" y="10.6" width="2.8" height="2.8" rx=".6" fill="${c}"/><path d="M10 6.4v1.6M14 6.4v1.6M10 16v1.6M14 16v1.6M6.4 10h1.6M6.4 14h1.6M16 10h1.6M16 14h1.6" stroke="${c}" stroke-width="1.3" stroke-linecap="round"/>`,
}

/** A glyph inside a thin coloured ring, like the band's own icons. */
export function icon(name: IconName, color: string): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">` +
    `<circle cx="12" cy="12" r="10.4" fill="${color}1A" stroke="${color}" stroke-width="1.5"/>` +
    GLYPH[name](color) +
    `</svg>`
  )
}

/** A progress ring; `failed` is drawn as a red segment after the done part. */
export function ring(done: number, failed: number, total: number, color: string): string {
  const r = 15.5
  const len = 2 * Math.PI * r
  const f = total > 0 ? Math.min(1, done / total) : 0
  const g = total > 0 ? Math.min(1 - f, failed / total) : 0
  const seg = (from: number, part: number, c: string) =>
    part <= 0
      ? ''
      : `<circle cx="20" cy="20" r="${r}" fill="none" stroke="${c}" stroke-width="5" stroke-linecap="round" ` +
        `stroke-dasharray="${(part * len).toFixed(2)} ${len.toFixed(2)}" stroke-dashoffset="${(-from * len).toFixed(2)}" transform="rotate(-90 20 20)"/>`
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="40" height="40">` +
    `<circle cx="20" cy="20" r="${r}" fill="none" stroke="${C.track}" stroke-width="5"/>` +
    seg(0, f, color) +
    seg(f, g, C.red) +
    `</svg>`
  )
}

/** A thin rounded bar: done (colour), running (lighter), rest track. */
export function miniBar(done: number, running: number, total: number, color: string, width = 120): string {
  const w = width
  const fd = total > 0 ? Math.min(1, done / total) : 0
  const fr = total > 0 ? Math.min(1 - fd, running / total) : 0
  const x1 = fd * w
  const x2 = (fd + fr) * w
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} 8" width="${w}" height="8">` +
    `<rect x="0" y="1" width="${w}" height="6" rx="3" fill="${C.track}"/>` +
    (fr > 0 ? `<rect x="0" y="1" width="${x2.toFixed(1)}" height="6" rx="3" fill="${color}" opacity=".35"/>` : '') +
    (fd > 0 ? `<rect x="0" y="1" width="${Math.max(6, x1).toFixed(1)}" height="6" rx="3" fill="${color}"/>` : '') +
    `</svg>`
  )
}

/** Colour of a model family; Fable in red so it stands out. */
export function modelColor(model: string): string {
  if (/fable/i.test(model)) return C.red
  if (/opus/i.test(model)) return C.violet
  if (/sonnet/i.test(model)) return C.amber
  if (/haiku/i.test(model)) return C.green
  return C.gray
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * A phase's right-hand block as one fixed-size drawing, so every row lines up:
 * agent count (right-aligned) · bar · "x/n Tasks" (right-aligned).
 */
export function phaseStrip(
  p: { done: number; running: number; total: number; agents: number },
  color: string,
  unitLabel: string,
): { source: string; width: number; height: number } {
  const W = 300
  const H = 18
  const agentsRight = 74
  const barX = 84
  const barW = 130
  const fd = p.total > 0 ? Math.min(1, p.done / p.total) : 0
  const fr = p.total > 0 ? Math.min(1 - fd, p.running / p.total) : 0
  const font = `font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif" style="font-variant-numeric: tabular-nums"`
  const source =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">` +
    `<text x="${agentsRight}" y="13" text-anchor="end" font-size="11" fill="#8A8F98" ${font}>${p.agents} Agents</text>` +
    `<rect x="${barX}" y="6" width="${barW}" height="6" rx="3" fill="${C.track}"/>` +
    (fr > 0 ? `<rect x="${barX}" y="6" width="${((fd + fr) * barW).toFixed(1)}" height="6" rx="3" fill="${color}" opacity=".35"/>` : '') +
    (fd > 0 ? `<rect x="${barX}" y="6" width="${Math.max(6, fd * barW).toFixed(1)}" height="6" rx="3" fill="${color}"/>` : '') +
    `<text x="${W}" y="13" text-anchor="end" font-size="12" font-weight="600" fill="#7C828C" ${font}>${p.done}/${p.total} ${esc(unitLabel)}</text>` +
    `</svg>`
  return { source, width: W, height: H }
}
