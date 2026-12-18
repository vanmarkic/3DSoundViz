// node drive.cjs <out.png> step... ; steps: text:Label  xy:X,Y  type:words  key:Enter  select:<visible current text>=<option text>  wait:ms  dblxy:X,Y
const { chromium } = require('playwright');
(async () => {
  const [out, ...steps] = process.argv.slice(2);
  const url = 'http://localhost:8080/3DSoundViz/';
  const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone', 'camera'] });
  const p = await ctx.newPage();
  ctx.on('page', async (pg) => { await pg.waitForTimeout(1500).catch(()=>{}); console.log('NOTE: a new browser window opened, title:', await pg.title().catch(()=>'?')) });
  await p.goto(url); await p.waitForTimeout(1500);
  for (const s of steps) {
    const [k, ...r] = s.split(':'); const a = r.join(':');
    try {
      if (k === 'text') await p.getByText(a, { exact: true }).first().click({ timeout: 2000 });
      else if (k === 'xy') { const [X, Y] = a.split(',').map(Number); await p.mouse.click(X, Y); }
      else if (k === 'dblxy') { const [X, Y] = a.split(',').map(Number); await p.mouse.dblclick(X, Y); }
      else if (k === 'type') await p.keyboard.type(a);
      else if (k === 'key') await p.keyboard.press(a);
      else if (k === 'wait') await p.waitForTimeout(+a);
      else if (k === 'select') {
        const [cur, opt] = a.split('=');
        const sels = p.locator('select');
        const n = await sels.count(); let done = false;
        for (let i = 0; i < n && !done; i++) {
          const t = await sels.nth(i).evaluate((s) => s.options[s.selectedIndex]?.text || '');
          if (t === cur && await sels.nth(i).isVisible()) { await sels.nth(i).selectOption({ label: opt }); done = true }
        }
        if (!done) throw new Error('no select showing ' + cur);
      }
      await p.waitForTimeout(400);
    } catch (e) { console.log('Could not do:', s); }
  }
  await p.waitForTimeout(1200);
  await p.screenshot({ path: out });
  const items = await p.evaluate(listOnScreen);
  console.log(`ON SCREEN: ${items.length} elements`); items.forEach((t, i) => console.log(`  [${i + 1}] ${t}`));
  console.log('Saved:', out); await b.close();
})();
function listOnScreen() {
  const W = innerWidth, H = innerHeight;
  const visible = (el) => {
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0 || r.width < 2 || r.height < 2) return false;
    if (r.bottom <= 0 || r.top >= H || r.right <= 0 || r.left >= W) return false;
    const top = document.elementFromPoint(Math.min(Math.max(r.left + r.width / 2, 0), W - 1), Math.min(Math.max(r.top + r.height / 2, 0), H - 1));
    return !top || el.contains(top) || top.contains(el) || !!top.closest('label');
  };
  const root = document.body;
  const HANDLE = 'a[href],button,input:not([type=hidden]),textarea,select,[role=button],.slider .track,canvas';
  const name = (el) => { if (el.matches('.slider .track')) return 'fader: ' + (el.closest('.slider').querySelector('label')?.innerText || '').replace(/\s+/g,' ').trim(); if (el.tagName==='SELECT') return 'menu: ' + (el.options[el.selectedIndex]?.text||''); if (el.tagName==='CANVAS') { const r = el.getBoundingClientRect(); return `video monitor (${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)})` } return (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim() };
  const items = [...root.querySelectorAll(HANDLE)].filter((el) => !el.parentElement.closest(HANDLE) && visible(el)).map((el) => { const r = el.getBoundingClientRect(); return { el, t: '◉ ' + (name(el) || '(no name)') + ` @${Math.round(r.left + r.width/2)},${Math.round(r.top + r.height/2)}` } });
  const blocks = new Set(); const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n; (n = w.nextNode());) {
    const pe = n.parentElement; if (!n.textContent.trim() || !pe || pe.closest(HANDLE) || pe.closest('script,style,noscript,select,.slider')) continue;
    let blk = pe; while (blk !== root && getComputedStyle(blk).display.startsWith('inline')) blk = blk.parentElement;
    if (visible(pe)) blocks.add(blk);
  }
  for (const el of blocks) {
    const own = [...el.childNodes].filter((c) => c.nodeType === 3 || (c.nodeType === 1 && getComputedStyle(c).display.startsWith('inline') && !c.matches(HANDLE))).map((c) => c.textContent).join(' ').replace(/\s+/g, ' ').trim();
    if (own) items.push({ el, t: own });
  }
  items.sort((a, b) => { const ra = a.el.getBoundingClientRect(), rb = b.el.getBoundingClientRect(); return (ra.top - rb.top) || (ra.left - rb.left); });
  return items.map((i) => i.t.slice(0, 90));
}
