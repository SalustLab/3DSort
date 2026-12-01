// Run with Playwright installed and PYTHON pointing to the project interpreter.
// Checks the update notice against a stubbed check_update; no network, no card.
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const port = 8398, root = path.resolve(__dirname, '..');
  const server = spawn(process.env.PYTHON || 'python', ['app.py', '--serve', '--mock', String(port)], {cwd: root, windowsHide: true});
  let browser;
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      try { ready = (await fetch(base)).ok; } catch {}
      if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(ready, 'mock server did not start');
    browser = await chromium.launch({headless: true, ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {})});
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/check_update', route => route.fulfill({json: {
      current: 'v1.4.1', latest: 'v9.0.0', newer: true, canInstall: false,
      notes: '- <b>Fix</b>: something', url: 'https://github.com/x'}}));
    await page.goto(base);
    await page.locator('#grid').waitFor();
    assert.equal(await page.locator('.upnote').count(), 0, 'serve mode must not check on startup');

    await page.click('#gearBtn');
    await page.click('#checkUpdates');
    const note = page.locator('.upnote');
    await note.waitFor();
    assert.match(await note.innerText(), /v9\.0\.0 is available/);
    assert.equal(await note.getAttribute('role'), 'status');
    assert(await note.evaluate(el => el.classList.contains('fade')), 'notice fades by default');

    await note.hover();
    assert.equal(await note.evaluate(el => getComputedStyle(el).animationPlayState), 'paused');
    assert.equal(await note.evaluate(el => getComputedStyle(el).opacity), '1');

    await page.click('#upLog');
    assert.equal(await page.locator('#upNotes').innerText(), '- <b>Fix</b>: something', 'notes are text, not HTML');
    assert(!(await note.evaluate(el => el.classList.contains('fade'))), 'reading the changelog stops the fade');

    await page.click('#upClose');
    assert.equal(await page.locator('.upnote').count(), 0);

    await page.click('#autoUpdateToggle');
    await page.locator('#autoUpdateToggle.on').waitFor();
    const st = await (await page.request.post(base + '/api/get_state', {data: {args: []}})).json();
    assert.equal(st.updateMode, 'auto');
    assert.deepEqual(errors, []);
    console.log('update notice UI: ok');
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
})().catch(e => { console.error(e); process.exit(1); });
