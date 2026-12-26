// Fills the "Latest projects" section of README.md from the public repos, newest commit first.
// Runs every hour in GitHub Actions. Settings live in projects.json.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const USER = process.env.GITHUB_REPOSITORY_OWNER || 'parliyanto';
const DIR = 'images/latest', STATE = `${DIR}/state.json`;
const DESIGN = 2; // raise this after changing the card design, so every card is drawn again
const COLORS = ['#ffd02f', '#5b8cff', '#c8f04b', '#ff6a4d', '#b79cff', '#1bb56b'];

const conf = JSON.parse(fs.readFileSync('projects.json', 'utf8'));
const old = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const mdEsc = s => esc(s).replace(/[\\`*_[\]|]/g, '\\$&');
const day = iso => { const d = new Date(Date.parse(iso) + 7 * 36e5); return `${d.getUTCDate()} ${'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[d.getUTCMonth()]} ${d.getUTCFullYear()}`; }; // Jakarta time
const opens = async url => { try { return (await fetch(url, { signal: AbortSignal.timeout(20000) })).ok; } catch { return false; } };
const wait = ms => new Promise(r => setTimeout(r, ms));

// ---------- which projects
const readme = fs.readFileSync('README.md', 'utf8');
const part = name => new RegExp(`(<!-- ${name}:start -->)[\\s\\S]*?(<!-- ${name}:end -->)`);
for (const n of ['latest', 'latest-list']) if (!part(n).test(readme)) throw new Error(`README.md lost its "${n}" markers`);

const headers = { accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN && { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }) };
const repos = [];
for (let page = 1; ; page++) {
  const r = await fetch(`https://api.github.com/users/${USER}/repos?type=owner&sort=pushed&per_page=100&page=${page}`, { headers });
  if (!r.ok) throw new Error(`GitHub API answered ${r.status}`);
  const list = await r.json(); repos.push(...list);
  if (list.length < 100) break;
}

// Repos already linked by hand elsewhere in the README are not repeated
const byHand = readme.replace(part('latest'), '').replace(part('latest-list'), '').toLowerCase();
const linked = n => new RegExp(`github\\.com/${USER}/${n.replace(/[.]/g, '\\.')}(?![\\w.-])`, 'i').test(byHand);
const hidden = new Set([USER, ...conf.hide].map(s => s.toLowerCase()));
const projects = repos
  .filter(r => !r.private && !r.fork && !r.archived && r.language && !hidden.has(r.name.toLowerCase()) && !linked(r.name))
  .sort((a, b) => b.pushed_at.localeCompare(a.pushed_at))
  .map(r => {
    const e = conf.edit?.[r.name] || {}, demo = /^https?:\/\//.test(r.homepage || '') ? r.homepage : '';
    return {
      repo: r.name, url: r.html_url, demo, language: r.language, image: e.image || '',
      name: e.name || r.name.replace(/[-_]+/g, ' ').trim().replace(/^./, c => c.toUpperCase()),
      description: (e.description ?? r.description ?? '').replace(/\s+/g, ' ').trim(),
      date: day(r.pushed_at),
    };
  });
if (!projects.length) throw new Error('No projects found, README left as it was');
const cards = projects.slice(0, conf.cards), rest = projects.slice(conf.cards, conf.cards + 12);

// ---------- cards: drawn as a web page, photographed with Chrome
let chrome;
async function browser() {
  if (chrome) return chrome;
  const exe = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(f => f && fs.existsSync(f));
  if (!exe) throw new Error('Chrome not found');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-'));
  const proc = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--enable-unsafe-swiftshader', '--hide-scrollbars', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  let port;
  for (let i = 0; i < 80 && !port; i++) { await wait(250); try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch {} }
  if (!port) { proc.kill(); throw new Error('Chrome did not start'); }
  return chrome = { proc, port };
}
async function photo(url, w, h, ms, { clear = false, type = 'png' } = {}) {
  const { port } = await browser();
  const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl); await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let id = 0; const waiting = {};
  ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id) waiting[d.id]?.(d); };
  const send = (method, params = {}) => new Promise((ok, no) => {
    const n = ++id, t = setTimeout(() => no(new Error(`${method} took too long`)), 45000);
    waiting[n] = d => { clearTimeout(t); d.error ? no(new Error(d.error.message)) : ok(d.result); };
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  try {
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    if (clear) await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    const nav = await send('Page.navigate', { url }); if (nav.errorText) throw new Error(nav.errorText);
    await wait(ms);
    await send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => 1)', awaitPromise: true });
    const shot = await send('Page.captureScreenshot', { format: type, ...(type === 'jpeg' && { quality: 88 }) });
    return Buffer.from(shot.data, 'base64');
  } finally { ws.close(); await fetch(`http://127.0.0.1:${port}/json/close/${tab.id}`).catch(() => {}); }
}
const dataUrl = (buf, type) => `data:image/${type};base64,${buf.toString('base64')}`;

// Picture inside the card: the one from projects.json, else a photo of the live demo, else a drawing
async function picture(p) {
  if (p.image) return dataUrl(fs.readFileSync(p.image), /png$/i.test(p.image) ? 'png' : 'jpeg');
  if (!p.live) return '';
  try {
    return dataUrl(await photo(p.demo, 1280, 800, 6000, { type: 'jpeg' }), 'jpeg');
  } catch (e) { console.log(`${p.repo}: no photo of the demo (${e.message})`); return ''; }
}
const FONT = '<link href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=Archivo:wght@600;700&display=swap" rel="stylesheet">';
const cardPage = (p, color, img) => `<!doctype html><meta charset="utf-8">${FONT}<style>
*{box-sizing:border-box}body{margin:0;width:1200px;height:930px;position:relative;color:#111;font-family:Archivo,Arial,sans-serif}
svg.box{position:absolute;inset:0}
.in{position:absolute;left:17px;top:17px;width:1131px;height:861px;overflow:hidden;background:${color}}
h1{font:400 ${p.name.length > 16 ? (p.name.length > 24 ? 56 : 76) : 98}px/1 "Archivo Black","Arial Black",sans-serif;letter-spacing:-.02em;margin:${p.name.length > 16 ? 48 : 40}px 55px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-bottom:.18em}
.d{font-weight:600;font-size:${p.description.length > 46 ? 36 : 46}px;line-height:1.15;margin:12px 55px 0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.w{position:absolute;left:232px;top:292px;width:850px;height:640px;transform:matrix3d(1,-.065,0,.00001,-.115,1,0,0,0,0,1,0,0,0,0,1);transform-origin:100% 0;border:8px solid #111;border-radius:16px;background:#111;box-shadow:-4px 4px 0 #2a2a2a,-8px 8px 0 #2a2a2a,-12px 12px 0 #2a2a2a,-16px 16px 0 #2a2a2a,-20px 20px 0 #2a2a2a,-24px 24px 0 #2a2a2a}
.bar{height:44px;background:#fffdf5;border-bottom:7px solid #111;border-radius:8px 8px 0 0;display:flex;gap:9px;align-items:center;padding-left:16px}.bar i{width:17px;height:17px;border:3px solid #111}
.w img{display:block;width:100%;height:580px;object-fit:cover;object-position:0 0}
.no{height:580px;background:#fffdf5;padding:44px 50px;font:700 40px ui-monospace,Consolas,"DejaVu Sans Mono",monospace;overflow-wrap:anywhere}.no b{display:block;height:26px;background:#111;margin-top:30px}.no b+b{background:${color};border:5px solid #111}
.tag{position:absolute;left:38px;bottom:34px;background:#fff;border:6px solid #111;box-shadow:8px 8px 0 #111;padding:12px 20px;font-weight:700;font-size:32px}
</style>
<svg class="box" viewBox="0 0 1200 930"><path d="M1155 10l33 33v875H43L10 885z" fill="#111"/><path d="M1155 17l26 26v868H43L17 885h1138z" fill="${color}"/><path d="M1155 17l26 26v868H43L17 885h1138z" fill="#111" fill-opacity=".38"/><path d="M10 10h1145v875H10z" fill="#111"/></svg>
<div class="in"><h1>${esc(p.name)}</h1>${p.description ? `<p class="d">${esc(p.description)}</p>` : ''}
<div class="w"><div class="bar"><i style="background:#f44336"></i><i style="background:#ffd02f"></i><i style="background:#1bb56b"></i></div>${img ? `<img src="${img}">` : `<div class="no">~/${esc(p.repo)}<b style="width:70%"></b><b style="width:46%"></b><b style="width:60%"></b></div>`}</div>
<div class="tag">${esc(p.language)} · ${esc(p.date)}</div></div>`;

fs.mkdirSync(DIR, { recursive: true });
const state = {}, used = cards.map(p => old[p.repo]?.color).filter(Boolean);
try {
  for (const p of cards) {
    const color = old[p.repo]?.color || COLORS.find(c => !used.includes(c)) || COLORS[used.length % COLORS.length];
    if (!old[p.repo]) used.push(color);
    const key = JSON.stringify([DESIGN, p.name, p.description, p.language, p.demo, p.image, p.date]), file = `${DIR}/${p.repo}.png`;
    const same = old[p.repo]?.key === key && fs.existsSync(file);
    // A demo that did not open yet (still deploying, for example) is tried again every hour
    p.live = !!p.demo && ((same && old[p.repo].live) || await opens(p.demo));
    state[p.repo] = { color, key, live: p.live };
    if (same && old[p.repo].live === p.live) continue;
    const page = path.join(os.tmpdir(), `card-${process.pid}.html`);
    fs.writeFileSync(page, cardPage(p, color, await picture(p)));
    fs.writeFileSync(file, await photo('file:///' + page.replaceAll('\\', '/').replace(/^\//, ''), 1200, 930, 1500, { clear: true }));
    fs.rmSync(page); console.log(`${p.repo}: card drawn`);
  }
} finally { chrome?.proc.kill(); }
for (const repo of Object.keys(old)) if (!state[repo]) fs.rmSync(`${DIR}/${repo}.png`, { force: true });
fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n');

// ---------- README
const demos = cards.filter(p => p.live).map(p => `[${mdEsc(p.name)}](${encodeURI(p.demo)})`).join(' · ');
const latest = `\n<p>\n${cards.map(p => `<a href="${p.url}"><img src="./${DIR}/${p.repo}.png" alt="${esc(p.name + (p.description ? ': ' + p.description : ''))}" width="49%"></a>`).join('\n')}\n</p>\n${demos ? `\nLive demos: ${demos}\n` : ''}`;
const list = '\n' + rest.map(p => `- **[${mdEsc(p.name)}](${p.url})**${p.demo ? ` · [demo](${encodeURI(p.demo)})` : ''}${p.description ? `: ${mdEsc(p.description)}` : ''}\n`).join('');
const next = readme.replace(part('latest'), (_, a, b) => a + latest + b).replace(part('latest-list'), (_, a, b) => a + list + b);
if (next !== readme) fs.writeFileSync('README.md', next);
console.log(next === readme ? 'README unchanged' : 'README updated', '|', cards.map(p => p.repo).join(', '), '| list:', rest.map(p => p.repo).join(', ') || '-');
process.exit(0);
