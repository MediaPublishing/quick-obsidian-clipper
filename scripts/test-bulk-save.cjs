// Real extension UI and native Chromium downloads. Only the interrupted save is simulated.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('node:http');
const { chromium, getExtensionId, repo } = require('./browser-test-helpers.cjs');

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'qoc-bulk-'));
const profile = path.join(root, 'profile');
const vault = path.join(root, 'TestVault');
const extension = path.resolve(process.env.QOC_EXTENSION_ROOT || repo);
const server = createServer((request, response) => {
  const name = request.url.slice(1);
  if (!['Alpha', 'Beta'].includes(name)) return response.writeHead(404).end();
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><title>Test ' + name + '</title><article><h1>Test ' + name +
    '</h1><p>Marker ' + name + ' Größe</p><p>' + 'Local synthetic article. '.repeat(30) + '</p></article>');
});

async function until(condition, description) {
  const start = Date.now();
  while (Date.now() - start < 12000) {
    const result = await condition();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw Error('Timed out waiting for ' + description);
}

(async () => {
  console.log('Isolated test directory:', root);
  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  fs.mkdirSync(vault);
  fs.writeFileSync(path.join(profile, 'Default', 'Preferences'),
    JSON.stringify({ download: { default_directory: root, prompt_for_download: false } }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      headless: false, downloadsPath: root,
      args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension,
        '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
    });
    context.setDefaultTimeout(12000);
    await context.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
    const id = await getExtensionId(context);
    const worker = context.serviceWorkers().find(w => w.url().includes(id));
    const page = context.pages()[0];
    // Playwright otherwise replaces extension-suggested filenames with UUIDs.
    const session = await context.newCDPSession(page);
    await session.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true });
    await page.goto('chrome-extension://' + id + '/options-redesigned.html');
    page.on('dialog', dialog => dialog.message().startsWith('Clip all ') ? dialog.accept() : dialog.dismiss());
    await page.fill('#custom-download-path', 'TestVault');
    await page.click('#save-custom-path');
    await until(() => page.evaluate(async () =>
      (await chrome.storage.local.get('settings')).settings?.saveLocation === 'TestVault'), 'test vault');
    await worker.evaluate(() => {
      self.notes = [];
      chrome.notifications.create = ({ title, message }) => { self.notes.push({ title, message }); };
    });
    const history = () => page.evaluate(async () =>
      (await chrome.storage.local.get('clippingHistory')).clippingHistory || []);
    const batches = async () => (await history()).filter(item => item.type === 'bulk-clip-tabs');
    async function start() {
      await page.bringToFront();
      const before = new Set(context.pages());
      const count = await worker.evaluate(() => self.notes.length);
      await page.click('#bulk-clip-tabs');
      return until(async () => context.pages().find(p => !before.has(p) && p.url().endsWith('/bulk-clip-status.html')) ||
        await worker.evaluate(n => self.notes.slice(n).some(m => m.title === 'All Tabs Already Clipped'), count),
      'bulk popup or duplicate notice');
    }
    async function counts(popup) {
      return popup.evaluate(() => ['total', 'completed', 'success', 'failed'].map(key =>
        Number(document.getElementById(key + '-count').textContent)));
    }
    async function verifyFiles(names) {
      const downloads = await page.evaluate(async () => (await chrome.downloads.search({})).map(
        ({ id, filename, state, bytesReceived }) => ({ id, filename, state, bytesReceived })));
      assert.equal(downloads.length, names.length);
      assert.equal(fs.readdirSync(vault).length, names.length);
      const saved = (await history()).filter(item => item.url && item.status === 'success');
      assert.equal(saved.length, names.length);
      for (const name of names) {
        const item = saved.find(item => item.url === base + name);
        const download = downloads.find(d => d.id === item.downloadId);
        assert.equal(download.state, 'complete');
        assert.equal(download.filename, path.join(vault, item.filename));
        assert.match(item.filename, /\.md$/);
        const md = fs.readFileSync(download.filename, 'utf8');
        assert.equal(Buffer.byteLength(md), download.bytesReceived);
        for (const value of ['title: "Test ' + name + '"', 'url: "' + base + name + '"', 'Marker ' + name + ' Größe']) {
          assert.ok(md.includes(value), value);
        }
      }
    }

    await (await context.newPage()).goto(base + 'Alpha');
    const first = await start();
    await until(async () => (await batches()).length && (await history()).some(h => h.url === base + 'Alpha'), 'Alpha');
    assert.deepEqual(await counts(first), [1, 1, 1, 0]);
    await verifyFiles(['Alpha']);
    await first.close();

    const beta = await context.newPage();
    await beta.goto(base + 'Beta');
    await worker.evaluate(() => {
      const api = chrome.downloads;
      const realDownload = api.download.bind(api);
      const realSearch = api.search.bind(api);
      const add = api.onChanged.addListener.bind(api.onChanged);
      const fake = 9999999;
      self.accepted = false;
      self.interrupt = () => {};
      api.download = (opts, callback) => {
        if (self.accepted || !decodeURIComponent(opts.url).includes('Marker Beta')) return realDownload(opts, callback);
        self.accepted = true;
        callback(fake);
      };
      api.search = (query, callback) => {
        if (query.id !== fake) return realSearch(query, callback);
        const items = [{ id: fake, state: 'in_progress', filename: 'Beta.md' }];
        callback?.(items);
        return Promise.resolve(items);
      };
      api.onChanged.addListener = fn => {
        self.interrupt = () => fn({ id: fake, state: { current: 'interrupted' } });
        add(fn);
      };
    });
    const failed = await start();
    await failed.check('#auto-close-tabs');
    await until(() => worker.evaluate(() => self.accepted), 'download acceptance');
    // Hold beyond the popup's 500 ms auto-close delay, with the download still in progress.
    await page.waitForTimeout(800);
    await failed.setViewportSize({ width: 500, height: 550 });
    await failed.screenshot({ path: path.join(root, 'pending.png') });
    assert.deepEqual(await counts(failed), [1, 0, 0, 0], 'Download acceptance is not a save');
    assert.equal((await batches()).length, 1);
    assert.equal(beta.isClosed(), false);
    await worker.evaluate(() => self.interrupt());
    await until(async () => (await batches()).length === 2, 'interrupted batch');
    await failed.locator('.tab-item.failed').waitFor();
    await failed.setViewportSize({ width: 390, height: 550 });
    await failed.screenshot({ path: path.join(root, 'failed.png') });
    assert.ok(await failed.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(await counts(failed), [1, 1, 0, 1]);
    assert.equal(await failed.isDisabled('#close-completed-btn'), true);
    const [summary] = await batches();
    assert.deepEqual([summary.clipped, summary.failed, summary.duplicatesSkipped, summary.status], [0, 1, 1, 'failed']);
    assert.ok((await history()).some(h => h.url === base + 'Beta' && h.status === 'failed'));
    assert.equal(beta.isClosed(), false);
    await verifyFiles(['Alpha']);
    // Leave the old popup open with auto-close checked during the retry.

    const retry = await start();
    assert.notEqual(retry, true, 'A failed URL must be immediately retryable');
    await until(async () => (await batches()).length === 3, 'successful retry');
    await retry.locator('.tab-item.success').waitFor();
    assert.deepEqual(await counts(retry), [1, 1, 1, 0]);
    const [retried] = await batches();
    assert.deepEqual([retried.clipped, retried.failed, retried.duplicatesSkipped], [1, 0, 1]);
    await verifyFiles(['Alpha', 'Beta']);
    await page.waitForTimeout(700);
    assert.deepEqual(await counts(failed), [1, 1, 0, 1]);
    assert.equal(beta.isClosed(), false, 'An older popup must not close a retried tab');
    await retry.close();
    assert.equal(await start(), true, 'Both confirmed saves should now be skipped');
    assert.equal((await batches()).length, 3);
    await verifyFiles(['Alpha', 'Beta']);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#total-clips').textContent === '3');
    assert.equal(await page.textContent('#success-rate'), '67%');
    console.log('PASS: delayed, interrupted, auto-close, immediate retry, two complete Markdown files, no duplicates.');
  } finally {
    await context?.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
