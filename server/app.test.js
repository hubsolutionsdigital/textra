import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-test-'));
process.env.DATA_DIR = dir;
// Most tests create several agency accounts; the sign-up rules have their own test below.
process.env.ALLOW_SIGNUPS = 'true';
const { openDb } = await import('./db.js');
const { createApp } = await import('./app.js');

const sent = [];
const mailer = { send: async (m) => sent.push(m) };
// Stand-in for Claude in the AI design review: records the request and returns a canned review.
const aiCalls = [];
let aiReply = null;
const aiReviewer = async (request) => {
  aiCalls.push(request);
  if (aiReply instanceof Error) throw aiReply;
  return { result: aiReply, usage: { input_tokens: 1200, output_tokens: 800 }, model: 'claude-opus-5-5' };
};

let server;
let base;
let cookie = '';

before(async () => {
  const app = createApp(openDb(path.join(dir, 'test.db')), { mailer, aiReviewer, aiReady: () => true });
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function api(method, url, body, { agency = true } = {}) {
  const headers = {};
  if (agency && cookie) headers.cookie = cookie;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + url, { method, headers, body: payload });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

const pdfBlob = () => new Blob(['%PDF-1.4\n%%EOF\n'], { type: 'application/pdf' });

test('full review lifecycle: 3 rounds, final approval', async () => {
  let r = await api('POST', '/api/auth/register', { email: 'a@studio.test', name: 'Studio', password: 'password1' });
  assert.equal(r.status, 200);

  r = await api('POST', '/api/projects', { name: 'Acme site', client_name: 'Acme' });
  assert.equal(r.status, 400, 'notification email is required');
  r = await api('POST', '/api/projects', { name: 'Acme site', notify_emails: 'not-an-email' });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/projects', {
    name: 'Acme site',
    client_name: 'Acme',
    notify_emails: 'pm@studio.test, Dev@Studio.test',
  });
  assert.equal(r.data.project.notify_emails, 'pm@studio.test, dev@studio.test');
  const projectId = r.data.project.id;
  const teamToken = r.data.project.team_token;
  assert.ok(teamToken);
  const shareToken = r.data.project.share_token;

  const fd = new FormData();
  fd.append('title', 'Home page');
  fd.append('file', pdfBlob(), 'home.pdf');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.status, 200);
  const screen = r.data.screens[0];
  assert.equal(screen.current_version.round, 1);

  // client sees the page without an account
  r = await api('GET', `/api/share/${shareToken}`, undefined, { agency: false });
  assert.equal(r.data.screens.length, 1);
  assert.equal(r.data.project.owner_id, undefined);
  assert.equal(r.data.project.team_token, undefined, 'client never sees the team link');
  assert.equal(r.data.project.notify_emails, undefined);

  for (let round = 1; round <= 3; round++) {
    const c = new FormData();
    c.append('author_name', 'Jane');
    c.append('screen_id', String(screen.id));
    c.append('kind', round === 1 ? 'change' : 'love');
    c.append('body', round === 1 ? 'Swap the slider for a static hero' : '');
    c.append('x', '0.4');
    c.append('y', '0.2');
    c.append('images', new Blob(['png'], { type: 'image/png' }), 'shot.png');
    r = await api('POST', `/api/share/${shareToken}/comments`, c, { agency: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.comments.filter((x) => x.round === round).length, 1);

    r = await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
    assert.equal(r.status, 409, 'cannot submit before reviewing every page');
    r = await api('POST', `/api/share/${shareToken}/screens/${screen.id}/reviewed`, { author_name: 'Jane' }, { agency: false });
    assert.equal(r.status, 200);
    r = await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
    assert.equal(r.data.project.stage, 'revising');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sent.length, round, 'one email per submitted round');
    assert.equal(sent.at(-1).to, 'pm@studio.test, dev@studio.test');
    assert.match(sent.at(-1).html, new RegExp(`/t/${teamToken}\\?round=${round}`));

    // the team link (no sign-in) can mark comments done, and the client sees it
    const commentId = r.data.comments.find((x) => x.round === round).id;
    r = await api('PATCH', `/api/team/${teamToken}/comments/${commentId}`, { status: 'done' }, { agency: false });
    assert.equal(r.status, 200);
    r = await api('GET', `/api/share/${shareToken}`, undefined, { agency: false });
    const updated = r.data.comments.find((x) => x.id === commentId);
    assert.equal(updated.status, 'done');
    assert.ok(updated.status_changed_at);

    // commenting is locked once submitted
    r = await api('POST', `/api/share/${shareToken}/comments`, c, { agency: false });
    assert.equal(r.status, 409);

    if (round < 3) {
      r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'next_round' });
      assert.equal(r.data.project.current_round, round + 1);
      assert.equal(r.data.project.stage, 'review');
    }
  }

  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'next_round' });
  assert.equal(r.status, 409, 'no 4th round');

  const v = new FormData();
  v.append('file', pdfBlob(), 'home-final.pdf');
  r = await api('POST', `/api/projects/${projectId}/screens/${screen.id}/versions`, v);
  assert.equal(r.data.screens[0].current_version.round, 4, 'final version is max_rounds + 1');

  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'send_final' });
  assert.equal(r.data.project.stage, 'final');

  await api('PATCH', `/api/projects/${projectId}`, { live_url: 'acme.example' });
  r = await api('POST', `/api/share/${shareToken}/approve`, { author_name: 'Jane' }, { agency: false });
  assert.equal(r.data.project.stage, 'approved');
  assert.equal(r.data.project.approved_by, 'Jane');
  assert.equal(r.data.project.live_url, 'https://acme.example');
  assert.equal(r.data.comments.length, 3, 'all rounds kept as a log');
});

test('client cannot read another project or delete others comments', async () => {
  let r = await api('GET', '/api/share/nope', undefined, { agency: false });
  assert.equal(r.status, 404);
  r = await api('GET', '/api/projects/1', undefined, { agency: false });
  assert.equal(r.status, 401);
  r = await api('GET', '/api/team/nope', undefined, { agency: false });
  assert.equal(r.status, 404);
});

test('HTML prototypes: upload .html and .zip, served sandboxed, comments keep element anchor + device', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  let reg = await api('POST', '/api/auth/register', { email: 'html@studio.test', name: 'Studio', password: 'password1' });
  assert.equal(reg.status, 200);
  let r = await api('POST', '/api/projects', { name: 'Proto', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken } = r.data.project;

  // single .html file
  let fd = new FormData();
  fd.append('file', new Blob(['<html><head><title>x</title></head><body><h1>Hi</h1></body></html>'], { type: 'text/html' }), 'Landing.html');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const single = r.data.screens[0];
  assert.equal(r.data.upload_warning, undefined, 'self-contained page: no warning');

  // a site that draws its own cursor keeps it in comment mode
  fd = new FormData();
  fd.append('file', new Blob(['<html><head><style>body{cursor:none}</style></head><body></body></html>'], { type: 'text/html' }), 'cursor.html');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  const cursorVersion = r.data.screens.at(-1).current_version;
  assert.equal(cursorVersion.entry, 'cursor.html', 'a single HTML file keeps its own name');
  const cursorPage = await fetch(`${base}/sites/${cursorVersion.site_token}/${cursorVersion.entry}`);
  assert.match(await cursorPage.text(), /<script src="\/__portal\/frame\.js" data-custom-cursor="1"><\/script>/);
  await api('DELETE', `/api/projects/${projectId}/screens/${r.data.screens.at(-1).id}`);

  // a lone index.html whose images live next to it on the designer's computer
  fd = new FormData();
  fd.append(
    'file',
    new Blob(
      [
        `<html><head><style>.hero{background:url('img/hero.jpg')}</style></head><body>
         <img src="images/card-1.webp"><img src="https://cdn.example.com/x.png"><img src="data:image/png;base64,AA">
         <a href="#top">top</a><img src="file:///Users/susan/Downloads/logo.png">
         <script>const cards = ['images/card-2.jpg', "images/card-3.jpg"]; const tpl = \`img/\${n}.png\`;</script>
         <svg><circle fill="url(#g)"/></svg><div style="background:url('data:image/svg+xml,%3Crect fill=%22url(%23n)%22/%3E')"></div>
         <a href="about.html">About</a>
         </body></html>`,
      ],
      { type: 'text/html' },
    ),
    'index.html',
  );
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.upload_warning.files, ['images/card-1.webp', 'images/card-2.jpg', 'images/card-3.jpg', 'img/hero.jpg']);
  assert.equal(r.data.upload_warning.total, 4);
  assert.deepEqual(r.data.upload_warning.computerPaths, ['file:///Users/susan/Downloads/logo.png']);
  assert.deepEqual(r.data.upload_warning.pages, ['about.html'], 'missing pages reported separately');
  await api('DELETE', `/api/projects/${projectId}/screens/${r.data.screens.at(-1).id}`);
  assert.equal(single.title, 'Landing');
  assert.equal(single.current_version.kind, 'html');
  assert.equal(single.current_version.entry, 'Landing.html');

  let res = await fetch(`${base}/sites/${single.current_version.site_token}/Landing.html`);
  const page = await res.text();
  assert.match(res.headers.get('content-security-policy'), /^sandbox allow-scripts/);
  assert.doesNotMatch(res.headers.get('content-security-policy'), /allow-same-origin/);
  assert.match(page, /<head><script src="\/__portal\/frame\.js"><\/script>/, 'no custom cursor flag');

  // zip in a wrapping folder, with assets and a root-relative URL
  const zip = zipSync({
    'site/index.html': strToU8('<html><head><link rel="stylesheet" href="/css/app.css"></head><body><img src="img/a.png"></body></html>'),
    'site/css/app.css': strToU8('body{background:url(/img/a.png)}'),
    'site/img/a.png': new Uint8Array([137, 80, 78, 71]),
  });
  fd = new FormData();
  fd.append('title', 'Home');
  fd.append('file', new Blob([zip], { type: 'application/zip' }), 'home.zip');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  const v = r.data.screens[1].current_version;
  assert.equal(r.data.upload_warning, undefined, 'zip with all its files: no warning');
  assert.equal(v.entry, 'index.html');
  res = await fetch(`${base}/sites/${v.site_token}/index.html`);
  assert.match(await res.text(), new RegExp(`href="/sites/${v.site_token}/css/app.css"`));
  res = await fetch(`${base}/sites/${v.site_token}/css/app.css`);
  assert.match(await res.text(), new RegExp(`url\\(/sites/${v.site_token}/img/a.png\\)`));
  // Tablet/Mobile previews: device-specific CSS is rewritten to match the previewed device
  res = await fetch(`${base}/sites/${v.site_token}/~mobile/css/app.css`);
  assert.match(await res.text(), new RegExp(`url\\(/sites/${v.site_token}/~mobile/img/a.png\\)`));
  const { rewriteDeviceQueries } = await import('./sites.js');
  assert.equal(
    rewriteDeviceQueries('@media only screen and (max-device-width: 768px) and (hover: none) and (pointer:coarse){}'),
    '@media only screen and (max-width: 768px) and (min-width: 0px) and (min-width: 0px){}',
  );
  assert.equal(rewriteDeviceQueries('@media (hover: hover) and (pointer: fine){}'), '@media (min-width: 999999px) and (min-width: 999999px){}');
  assert.equal(rewriteDeviceQueries('<meta name="viewport" content="width=device-width">'), '<meta name="viewport" content="width=device-width">');
  res = await fetch(`${base}/sites/${v.site_token}/~desktop/index.html`);
  assert.equal(res.status, 200);
  res = await fetch(`${base}/sites/${v.site_token}/img/a.png`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  res = await fetch(`${base}/sites/${v.site_token}`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  res = await fetch(`${base}/sites/${v.site_token}/..%2f..%2fportal.db`);
  assert.equal(res.status, 404);
  // a menu link to a page that wasn't uploaded gets a friendly page that still reports back to the portal
  res = await fetch(`${base}/sites/${v.site_token}/~desktop/about.html`);
  assert.equal(res.status, 404);
  const missingPage = await res.text();
  assert.match(missingPage, /isn’t part of this design yet/);
  assert.match(missingPage, /\/__portal\/frame\.js/);
  res = await fetch(`${base}/sites/not-a-token/index.html`);
  assert.equal(res.status, 404);
  res = await fetch(`${base}/__portal/frame.js`);
  assert.match(await res.text(), /postMessage/);

  // zip-slip is rejected
  fd = new FormData();
  for (const evil of [{ '../evil.html': strToU8('x') }, { 'index.html': strToU8('x'), 'a/../../evil.html': strToU8('x') }]) {
    fd = new FormData();
    fd.append('file', new Blob([zipSync(evil)], { type: 'application/zip' }), 'evil.zip');
    r = await api('POST', `/api/projects/${projectId}/screens`, fd);
    assert.equal(r.status, 400);
    assert.match(r.data.error, /unsafe file path/);
  }

  // client comment anchored to an element at a given device size
  const c = new FormData();
  c.append('author_name', 'Jane');
  c.append('screen_id', String(r.data?.screens?.[1]?.id ?? (await api('GET', `/api/projects/${projectId}`)).data.screens[1].id));
  c.append('kind', 'change');
  c.append('body', 'Make the hero image bigger');
  c.append('x', '0.5');
  c.append('y', '0.5');
  c.append('device', 'mobile');
  c.append('anchor', JSON.stringify({ page: 'index.html', selector: 'body > img:nth-of-type(1)', fx: 0.5, fy: 0.25, px: 100, py: 200, vw: 390 }));
  r = await api('POST', `/api/share/${shareToken}/comments`, c, { agency: false });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const saved = r.data.comments.at(-1);
  assert.equal(saved.device, 'mobile');
  assert.equal(JSON.parse(saved.anchor).selector, 'body > img:nth-of-type(1)');
  assert.ok(r.data.screens[1].current_version.site_token, 'client gets the site token to view it');
});

test('sign-ups close after the first account unless the email domain is allowed', async () => {
  const fresh = createApp(openDb(path.join(dir, 'signup.db')), { mailer });
  const srv = await new Promise((resolve) => {
    const x = fresh.listen(0, () => resolve(x));
  });
  const url = `http://127.0.0.1:${srv.address().port}/api/auth/register`;
  const register = (email) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, name: 'X', password: 'password1' }) });
  delete process.env.ALLOW_SIGNUPS;
  try {
    assert.equal((await register('owner@studio.test')).status, 200, 'first account always allowed');
    assert.equal((await register('stranger@gmail.test')).status, 403);
    process.env.SIGNUP_EMAIL_DOMAINS = 'studio.test, other.test';
    assert.equal((await register('teammate@studio.test')).status, 200);
    assert.equal((await register('stranger@gmail.test')).status, 403);
  } finally {
    delete process.env.SIGNUP_EMAIL_DOMAINS;
    process.env.ALLOW_SIGNUPS = 'true';
    srv.closeAllConnections();
    srv.close();
  }
});

test('a zip with several pages becomes one review page per HTML file, updated together', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  await api('POST', '/api/auth/register', { email: 'split@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Trinax', notify_emails: 'pm@studio.test' });
  const projectId = r.data.project.id;
  const nav = '<a href="play.html">Play</a><a href="reward.html">Reward</a><a href="capture.html">Capture</a>';
  const site = (label) =>
    zipSync({
      'TRINAX GO! - Website 3/index.html': strToU8(`<html><body>${nav}<img src="images/a.png">${label}</body></html>`),
      'TRINAX GO! - Website 3/play.html': strToU8(`<html><body>${nav}play ${label}</body></html>`),
      'TRINAX GO! - Website 3/capture.html': strToU8(`<html><body>${nav}capture</body></html>`),
      'TRINAX GO! - Website 3/reward.html': strToU8(`<html><body>${nav}reward</body></html>`),
      'TRINAX GO! - Website 3/images/a.png': new Uint8Array([137, 80, 78, 71]),
      'TRINAX GO! - Website 3/partials/footer.html': strToU8('<footer></footer>'),
      '__MACOSX/TRINAX GO! - Website 3/._index.html': strToU8('junk'),
    });

  let fd = new FormData();
  fd.append('title', 'TRINAX GO! - Website 3');
  fd.append('file', new Blob([site('v1')], { type: 'application/zip' }), 'TRINAX GO! - Website 3.zip');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(
    r.data.screens.map((s) => [s.title, s.current_version.entry]),
    [['Home', 'index.html'], ['Play', 'play.html'], ['Reward', 'reward.html'], ['Capture', 'capture.html']],
    'menu order, nested partials ignored',
  );
  assert.match(r.data.upload_note, /added as 4 review pages: Home, Play, Reward, Capture/);
  const stored = new Set(r.data.screens.map((s) => s.current_version.stored_name));
  assert.equal(stored.size, 1, 'pages share one upload');
  const tokens = new Set(r.data.screens.map((s) => s.current_version.site_token));
  assert.equal(tokens.size, 4, 'each page has its own link');
  let page = await fetch(`${base}/sites/${r.data.screens[1].current_version.site_token}/play.html`);
  assert.match(await page.text(), /play v1/);

  // new version uploaded on one page updates all four, and adds pages that are new in the zip
  const play = r.data.screens[1];
  const zip2 = site('v2');
  const { unzipSync } = await import('fflate');
  const withNew = zipSync({ ...unzipSync(zip2), 'TRINAX GO! - Website 3/interact.html': strToU8('<html>interact</html>') });
  fd = new FormData();
  fd.append('file', new Blob([withNew], { type: 'application/zip' }), 'TRINAX v2.zip');
  r = await api('POST', `/api/projects/${projectId}/screens/${play.id}/versions`, fd);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.screens.length, 5);
  assert.deepEqual(r.data.screens.map((s) => s.versions.length), [2, 2, 2, 2, 1]);
  assert.equal(r.data.screens[4].title, 'Interact');
  assert.match(r.data.upload_note, /updated .*Home.*; added new page Interact/);
  page = await fetch(`${base}/sites/${r.data.screens[1].current_version.site_token}/play.html`);
  assert.match(await page.text(), /play v2/);

  // deleting one page keeps the shared files for the others
  r = await api('DELETE', `/api/projects/${projectId}/screens/${r.data.screens[0].id}`);
  page = await fetch(`${base}/sites/${r.data.screens[0].current_version.site_token}/play.html`);
  assert.equal(page.status, 200);
});

test('a page added later on its own uses the images and pages of the earlier upload', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  await api('POST', '/api/auth/register', { email: 'later@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Trinax', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken } = r.data.project;
  const nav = '<a href="index.html">Home</a><a href="play.html">Play</a><a href="about.html">About</a>';
  const zip = zipSync({
    'site/index.html': strToU8(`<html><body>${nav}<img src="images/hero.png"></body></html>`),
    'site/play.html': strToU8(`<html><body>${nav}<img src="images/play.png"></body></html>`),
    'site/images/hero.png': new Uint8Array([137, 80, 78, 71, 1]),
    'site/images/play.png': new Uint8Array([137, 80, 78, 71, 2]),
  });
  let fd = new FormData();
  fd.append('file', new Blob([zip], { type: 'application/zip' }), 'site.zip');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.data.screens.length, 2);
  const firstUpload = r.data.screens[0].current_version.stored_name;

  // client submits round 1, then the agency adds the forgotten About page on its own
  for (const s of r.data.screens) {
    await api('POST', `/api/share/${shareToken}/screens/${s.id}/reviewed`, { author_name: 'Jane' }, { agency: false });
  }
  await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
  fd = new FormData();
  fd.append('file', new Blob([`<html><body>${nav}<img src="images/play.png"><img src="images/about.png"></body></html>`], { type: 'text/html' }), 'about.html');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const about = r.data.screens.at(-1);
  assert.equal(about.current_version.entry, 'about.html');
  assert.equal(about.current_version.asset_base, firstUpload, 'linked to the earlier upload');
  assert.equal(about.current_version.site_group, r.data.screens[0].current_version.site_group, 'same page group');
  assert.deepEqual(r.data.upload_warning.files, ['images/about.png'], 'only the truly missing image is reported');
  assert.deepEqual(r.data.upload_warning.pages, [], 'links to Home and Play resolve to the earlier upload');
  assert.match(r.data.upload_note, /About added for round 2\. The client already submitted round 1; .*Reopen round 1/);
  assert.equal(about.current_version.round, 2);

  // reopening round 1 lets the client review the forgotten page there; it is relabelled as round 1
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'reopen' });
  assert.equal(r.data.project.stage, 'review');
  assert.equal(r.data.project.current_round, 1);
  assert.equal(r.data.screens.at(-1).current_version.round, 1);
  let sub = await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
  assert.equal(sub.status, 409, 'Jane still has to review About');
  await api('POST', `/api/share/${shareToken}/screens/${about.id}/reviewed`, { author_name: 'Jane' }, { agency: false });
  sub = await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
  assert.equal(sub.data.project.stage, 'revising', 'only the new page needed reviewing');

  let res = await fetch(`${base}/sites/${about.current_version.site_token}/~desktop/images/play.png`);
  assert.equal(res.status, 200, 'shared image served from the earlier upload');
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [137, 80, 78, 71, 2]);
  res = await fetch(`${base}/sites/${about.current_version.site_token}/~desktop/play.html`);
  assert.match(await res.text(), /images\/play\.png/, 'other pages reachable through the menu');

  // a later full zip including about.html updates the About page instead of adding a duplicate
  const zip2 = zipSync({
    'site/index.html': strToU8(`<html><body>${nav}v2</body></html>`),
    'site/play.html': strToU8(`<html><body>${nav}v2</body></html>`),
    'site/about.html': strToU8(`<html><body>${nav}about v2</body></html>`),
  });
  fd = new FormData();
  fd.append('file', new Blob([zip2], { type: 'application/zip' }), 'site-v2.zip');
  r = await api('POST', `/api/projects/${projectId}/screens/${r.data.screens[0].id}/versions`, fd);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.screens.length, 3, 'no duplicate About page');
  assert.deepEqual(r.data.screens.map((s) => s.versions.length), [2, 2, 2]);

  // deleting Home keeps the earlier upload that About's first version still relies on
  await api('DELETE', `/api/projects/${projectId}/screens/${r.data.screens[0].id}`);
  res = await fetch(`${base}/sites/${about.current_version.site_token}/images/play.png`);
  assert.equal(res.status, 200);
});

test('agency can delete several pages, or all of them, in one go', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  await api('POST', '/api/auth/register', { email: 'bulk@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Wrong upload', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken } = r.data.project;
  const zip = zipSync({
    'site/index.html': strToU8('<html><body><a href="a.html">A</a><a href="b.html">B</a></body></html>'),
    'site/a.html': strToU8('<html>a</html>'),
    'site/b.html': strToU8('<html>b</html>'),
  });
  let fd = new FormData();
  fd.append('file', new Blob([zip], { type: 'application/zip' }), 'site.zip');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  fd = new FormData();
  fd.append('file', pdfBlob(), 'extra.pdf');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.data.screens.length, 4);
  const [home, a, b, pdf] = r.data.screens;
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Jane' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Jane', screen_id: a.id, kind: 'love', x: 0.1, y: 0.1 }, { agency: false });

  r = await api('POST', `/api/projects/${projectId}/screens/bulk-delete`, { ids: [] });
  assert.equal(r.status, 400);
  r = await api('POST', `/api/projects/${projectId}/screens/bulk-delete`, { ids: [a.id, b.id, 999999] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.screens.map((s) => s.id), [home.id, pdf.id]);
  assert.equal(r.data.comments.length, 0, 'comments on deleted pages go too');
  let page = await fetch(`${base}/sites/${home.current_version.site_token}/index.html`);
  assert.equal(page.status, 200, 'shared zip kept for the remaining page');

  // another agency cannot touch these pages
  const otherCookie = cookie;
  await api('POST', '/api/auth/register', { email: 'bulk2@studio.test', name: 'Other', password: 'password1' });
  r = await api('POST', `/api/projects/${projectId}/screens/bulk-delete`, { all: true });
  assert.equal(r.status, 404);
  cookie = otherCookie;

  r = await api('POST', `/api/projects/${projectId}/screens/bulk-delete`, { all: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.screens.length, 0);
  assert.match(r.data.events[0].message, /All 2 pages removed/);
  page = await fetch(`${base}/sites/${home.current_version.site_token}/index.html`);
  assert.equal(page.status, 404, 'files removed once no page uses them');
});

test('dropping the revised zip on the pages list updates the existing pages for the next round', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  await api('POST', '/api/auth/register', { email: 'redrop@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Trinax', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken } = r.data.project;
  const nav = '<a href="play.html">Play</a><a href="about.html">About</a>';
  const site = (label, extra = {}) =>
    zipSync({
      'TRINAX GO - Website/index.html': strToU8(`<html><body>${nav}home ${label}</body></html>`),
      'TRINAX GO - Website/play.html': strToU8(`<html><body>${nav}play ${label}</body></html>`),
      'TRINAX GO - Website/about.html': strToU8(`<html><body>${nav}about ${label}</body></html>`),
      ...extra,
    });
  const drop = async (zip, name) => {
    const fd = new FormData();
    fd.append('title', 'TRINAX GO - Website');
    fd.append('file', new Blob([zip], { type: 'application/zip' }), name);
    return api('POST', `/api/projects/${projectId}/screens`, fd);
  };
  r = await drop(site('v1'), 'TRINAX GO - Website.zip');
  assert.equal(r.data.screens.length, 3);
  const ids = r.data.screens.map((s) => s.id);
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Jane' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Jane', screen_id: ids[0], kind: 'love', x: 0.5, y: 0.5 }, { agency: false });
  for (const id of ids) await api('POST', `/api/share/${shareToken}/screens/${id}/reviewed`, { author_name: 'Jane' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'next_round' });
  assert.equal(r.data.project.current_round, 2);

  r = await drop(site('v2', { 'TRINAX GO - Website/contact.html': strToU8('<html>contact</html>') }), 'TRINAX GO - Website.zip');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.screens.map((s) => s.title), ['Home', 'Play', 'About', 'Contact'], 'no duplicates');
  assert.deepEqual(r.data.screens.slice(0, 3).map((s) => s.id), ids, 'same pages, so round 1 comments stay with them');
  assert.deepEqual(r.data.screens.map((s) => s.current_version.round), [2, 2, 2, 2]);
  assert.deepEqual(r.data.screens.map((s) => s.versions.length), [2, 2, 2, 1]);
  assert.match(r.data.upload_note, /New round 2 version from .*: updated Home, Play, About; added new page Contact/);
  assert.equal(r.data.comments.length, 1);
  const page = await fetch(`${base}/sites/${r.data.screens[1].current_version.site_token}/play.html`);
  assert.match(await page.text(), /play v2/);

  // a single page dropped on its own also updates the matching page
  const fd = new FormData();
  fd.append('title', 'About');
  fd.append('file', new Blob([`<html><body>${nav}about v3</body></html>`], { type: 'text/html' }), 'about.html');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.data.screens.length, 4);
  assert.equal(r.data.screens[2].versions.length, 3);
});

test('feedback exports as one Word document or printable page, page by page', async () => {
  const { unzipSync, strFromU8 } = await import('fflate');
  await api('POST', '/api/auth/register', { email: 'export@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Trinax', client_name: 'Acme', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken, team_token: teamToken } = r.data.project;
  for (const title of ['Home', 'Play', 'About']) {
    const fd = new FormData();
    fd.append('title', title);
    fd.append('file', pdfBlob(), `${title}.pdf`);
    r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  }
  const [home, , about] = r.data.screens;
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Jane' }, { agency: false });
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAEklEQVR4nGP4z8DwnwEJMJAmAADKBQL+zG2qVQAAAABJRU5ErkJggg==',
    'base64',
  );
  const fd = new FormData();
  for (const [k, v] of Object.entries({ author_name: 'Jane', screen_id: about.id, kind: 'change', body: 'Swap the <hero> photo', x: 0.5, y: 0.5 })) fd.append(k, String(v));
  fd.append('images', new Blob([png], { type: 'image/png' }), 'shot.png');
  await api('POST', `/api/share/${shareToken}/comments`, fd, { agency: false });
  await api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Jane', screen_id: home.id, kind: 'love', body: 'Great colours', x: 0.1, y: 0.1 }, { agency: false });

  let res = await fetch(`${base}/api/projects/${projectId}/export?format=docx&round=1`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="Trinax round 1 feedback\.docx"/);
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  const xml = strFromU8(files['word/document.xml']);
  const text = xml.replace(/<[^>]+>/g, '');
  assert.ok(text.indexOf('Page 1: Home') < text.indexOf('Page 2: Play'));
  assert.ok(text.indexOf('Page 2: Play') < text.indexOf('No feedback on this page.'));
  assert.ok(text.indexOf('Great colours') < text.indexOf('Page 3: About'), 'comments sit under their page');
  assert.ok(text.indexOf('Page 3: About') < text.indexOf('Swap the &lt;hero&gt; photo'));
  assert.ok(Object.keys(files).some((f) => f.startsWith('word/media/')), 'screenshot embedded');

  res = await fetch(`${base}/api/team/${teamToken}/export?format=html&round=all`);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /Page 3: About[\s\S]*Swap the &lt;hero&gt; photo[\s\S]*data:image\/png;base64,/);
  assert.match(html, /2 comments: 1 change request, 0 questions, 1 positive/);

  res = await fetch(`${base}/api/projects/${projectId}/export?format=html&open=1`, { headers: { cookie } });
  const open = await res.text();
  assert.doesNotMatch(open, /Great colours/, 'only open change requests and questions');
  res = await fetch(`${base}/api/projects/${projectId}/export?format=html`);
  assert.equal(res.status, 401, 'agency sign-in needed');
});

test('exports say where each comment is: section and element, worked out for older comments too', async () => {
  await api('POST', '/api/auth/register', { email: 'where@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Where', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken } = r.data.project;
  const html = `<html><body><div id="app">
    <header><nav><a href="/">Logo</a></nav></header>
    <main>
      <section class="hero"><h1>Play. Win. Repeat.</h1><img src="hero.png" alt="Kids playing"></section>
      <section id="our-games"><h2>Our games</h2><p>Pick one</p><button><span>Play now</span></button></section>
    </main>
    <footer><p>© Trinax</p></footer>
  </div><script>1</script></body></html>`;
  const fd = new FormData();
  fd.append('title', 'Home');
  fd.append('file', new Blob([html], { type: 'text/html' }), 'index.html');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  const screenId = r.data.screens[0].id;
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Jane' }, { agency: false });
  const comment = (body, anchor) =>
    api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Jane', screen_id: screenId, kind: 'change', body, x: 0.5, y: 0.5, device: 'desktop', anchor: JSON.stringify(anchor) }, { agency: false });
  // left before the helper recorded locations: only the element selector is known
  await comment('Bigger button', { page: 'index.html', selector: '#app > main:nth-of-type(1) > section:nth-of-type(2) > button:nth-of-type(1) > span:nth-of-type(1)', fx: 0.5, fy: 0.5, px: 700, py: 1830, vw: 1440 });
  await comment('Different photo', { page: 'index.html', selector: '#app > main:nth-of-type(1) > section:nth-of-type(1) > img:nth-of-type(1)', fx: 0.5, fy: 0.5, px: 700, py: 400, vw: 1440 });
  // recorded by the helper on click
  r = await comment('Footer text', { page: 'index.html', selector: 'footer', fx: 0.5, fy: 0.5, px: 700, py: 3000, vw: 1440, where: { section: 0, sections: 2, sectionName: 'Footer', element: 'the text “© Trinax”' } });
  const [c1, c2, c3] = r.data.comments;
  assert.equal(c1.location, undefined, 'clients do not get the team-only location');

  r = await api('GET', `/api/projects/${projectId}`);
  assert.deepEqual(r.data.comments.map((c) => c.location), [
    'Section 2 of 2 “Our games” → the “Play now” button · about 1,850px from the top',
    'Section 1 of 2 “Play. Win. Repeat.” → the image “Kids playing” · about 400px from the top',
    'Footer → the text “© Trinax” · about 3,000px from the top',
  ]);
  assert.ok(c2 && c3);

  const res = await fetch(`${base}/api/projects/${projectId}/export?format=html`, { headers: { cookie } });
  assert.match(await res.text(), /Where:<\/strong> Section 2 of 2 “Our games” → the “Play now” button/);
});

test('agency can close a round the client never submitted, or set the round by hand', async () => {
  await api('POST', '/api/auth/register', { email: 'rounds@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Rounds', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken } = r.data.project;
  const upload = async (screenId) => {
    const fd = new FormData();
    fd.append('title', 'Home');
    fd.append('file', pdfBlob(), 'home.pdf');
    return api('POST', screenId ? `/api/projects/${projectId}/screens/${screenId}/versions` : `/api/projects/${projectId}/screens`, fd);
  };
  r = await upload();
  const screenId = r.data.screens[0].id;
  // round 1 submitted normally, round 2 opened
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Jane' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/screens/${screenId}/reviewed`, { author_name: 'Jane' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
  await upload(screenId);
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'next_round' });
  assert.equal(r.data.project.current_round, 2);
  await api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Jane', screen_id: screenId, kind: 'change', body: 'Bigger logo', x: 0.1, y: 0.1 }, { agency: false });

  // the client never presses Submit for round 2: the agency closes it for them
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'close_round' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.project.stage, 'revising');
  assert.equal(r.data.project.current_round, 2);
  assert.equal(r.data.comments.filter((c) => c.round === 2).length, 1, 'their comments are kept');
  assert.match(r.data.events[0].message, /Round 2 closed by Studio on the client’s behalf/);
  r = await api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Jane', screen_id: screenId, kind: 'love', x: 0.1, y: 0.1 }, { agency: false });
  assert.equal(r.status, 409, 'round is locked for the client');
  r = await upload(screenId);
  assert.equal(r.data.screens[0].current_version.round, 3, 'uploads now go to round 3');
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'next_round' });
  assert.equal(r.data.project.current_round, 3);
  assert.equal(r.data.project.stage, 'review');

  // manual override, e.g. going back to round 2 with the client reviewing
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'set_round', round: 4, stage: 'review' });
  assert.equal(r.status, 400);
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'set_round', round: 2, stage: 'review' });
  assert.equal(r.data.project.current_round, 2);
  assert.equal(r.data.project.stage, 'review');
  assert.equal(r.data.screens[0].current_version.round, 2, 'the latest upload is shown as round 2');
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'set_round', round: 2, stage: 'revising' });
  assert.equal(r.data.project.stage, 'revising');
  assert.match(r.data.events[0].message, /Round set to 2 \(client submitted, team revising\)/);
});

test('script that builds image tags is not reported as missing files', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  await api('POST', '/api/auth/register', { email: 'script@studio.test', name: 'Studio', password: 'password1' });
  const r0 = await api('POST', '/api/projects', { name: 'Bareness', notify_emails: 'pm@studio.test' });
  const projectId = r0.data.project.id;
  const page = (extra = '') => `<html><body><a href="faq.html">FAQ</a><img src="img/a.jpg">${extra}<script>
    cards.forEach(function (c, i) { el.innerHTML += '<img src='+c.dataset.i+' data-src="'+i+'">'; });
    thumb.src = "img/"+name+".jpg"; link.href='#'+i;
  </script></body></html>`;
  const zip = zipSync({
    'Bareness UI/index.html': strToU8(page('<img src="img/missing.png">')),
    'Bareness UI/faq.html': strToU8(page()),
    'Bareness UI/img/a.jpg': new Uint8Array([255, 216, 255]),
  });
  const fd = new FormData();
  fd.append('file', new Blob([zip], { type: 'application/zip' }), 'Bareness UI.zip');
  const r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.upload_warning?.files, ['img/missing.png'], 'only the real missing image');
});

test('paths in a script in assets/js are checked from the page, not the script folder', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  await api('POST', '/api/auth/register', { email: 'tily@studio.test', name: 'Studio', password: 'password1' });
  const r0 = await api('POST', '/api/projects', { name: 'Tily', notify_emails: 'pm@studio.test' });
  const projectId = r0.data.project.id;
  const page = '<html><body><a href="shop.html">Shop</a><script src="assets/js/app.js"></script></body></html>';
  const zip = zipSync({
    'TILY TEA UI/index.html': strToU8(page),
    'TILY TEA UI/shop.html': strToU8(page),
    'TILY TEA UI/assets/js/app.js': strToU8(
      `logo.src = "assets/img/logo.png"; const products = ["p-honey.webp", "p-gone.webp"];
       img.src = "assets/img/" + products[0]; nav.innerHTML = '<a href="shop.html">Shop</a><a href="blog.html">Blog</a>';`,
    ),
    'TILY TEA UI/assets/img/logo.png': new Uint8Array([137, 80, 78, 71]),
    'TILY TEA UI/assets/img/p-honey.webp': new Uint8Array([82, 73, 70, 70]),
  });
  const fd = new FormData();
  fd.append('file', new Blob([zip], { type: 'application/zip' }), 'TILY TEA UI.zip');
  const r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.upload_warning?.files, ['p-gone.webp'], 'only the image that really is not in the zip');
  assert.deepEqual(r.data.upload_warning?.pages, ['blog.html'], 'menu link checked from the page folder');
});

test('upload problems explain themselves instead of a bare "Something went wrong"', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  await api('POST', '/api/auth/register', { email: 'clash@studio.test', name: 'Studio', password: 'password1' });
  const r0 = await api('POST', '/api/projects', { name: 'Clash', notify_emails: 'pm@studio.test' });
  // "images" is both a file and a folder
  const zip = zipSync({ 'site/index.html': strToU8('<html></html>'), 'site/images': strToU8('x'), 'site/images/a.png': new Uint8Array([1]) });
  const fd = new FormData();
  fd.append('file', new Blob([zip], { type: 'application/zip' }), 'site.zip');
  const r = await api('POST', `/api/projects/${r0.data.project.id}/screens`, fd);
  assert.equal(r.status, 400);
  assert.match(r.data.error, /a file and a folder with the same name/);
  const health = await api('GET', '/api/health');
  assert.ok(health.data.storage.free_gb >= 0, 'health reports free storage');
});

test('team replies: important flag, client confirms reading, a changed reply is unread again', async () => {
  await api('POST', '/api/auth/register', { email: 'replies@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Replies', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken } = r.data.project;
  const fd = new FormData();
  fd.append('title', 'Home');
  fd.append('file', pdfBlob(), 'home.pdf');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Kei' }, { agency: false });
  r = await api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Kei', screen_id: r.data.screens[0].id, kind: 'question', body: 'Static or toggle?', x: 0.5, y: 0.5 }, { agency: false });
  const id = r.data.comments[0].id;

  r = await api('PATCH', `/api/projects/${projectId}/comments/${id}`, { status: 'wontfix', agency_reply: 'It is a key, not tabs.', reply_important: true });
  let c = r.data.comments[0];
  assert.equal(c.reply_important, 1);
  assert.ok(c.replied_at);
  assert.equal(c.reply_seen_at, null);

  r = await api('POST', `/api/share/${shareToken}/replies/seen`, { author_name: 'Kei', ids: [id] }, { agency: false });
  c = r.data.comments[0];
  assert.ok(c.reply_seen_at, 'client confirmed reading');
  assert.equal(c.reply_seen_by, 'Kei');
  assert.equal(r.data.project.team_token, undefined, 'still the client view');

  r = await api('PATCH', `/api/projects/${projectId}/comments/${id}`, { status: 'done' });
  assert.ok(r.data.comments[0].reply_seen_at, 'a status change alone keeps it read');
  r = await api('PATCH', `/api/projects/${projectId}/comments/${id}`, { agency_reply: 'Updated: the other cards now link to their sections.' });
  assert.equal(r.data.comments[0].reply_seen_at, null, 'a changed reply is new again');
  r = await api('PATCH', `/api/projects/${projectId}/comments/${id}`, { agency_reply: '' });
  assert.equal(r.data.comments[0].reply_important, 0, 'no reply, nothing important');
});

test('client answers the team’s question; the team sees it highlighted until marked seen', async () => {
  await api('POST', '/api/auth/register', { email: 'answers@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Answers', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken, team_token: teamToken } = r.data.project;
  const fd = new FormData();
  fd.append('title', 'Corporate orders');
  fd.append('file', pdfBlob(), 'corp.pdf');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  await api('POST', `/api/share/${shareToken}/join`, { name: 'pearline' }, { agency: false });
  r = await api('POST', `/api/share/${shareToken}/comments`, { author_name: 'pearline', screen_id: r.data.screens[0].id, kind: 'change', body: 'Is the paper bag free?', x: 0.5, y: 0.5 }, { agency: false });
  const id = r.data.comments[0].id;

  r = await api('POST', `/api/share/${shareToken}/comments/${id}/answer`, { author_name: 'pearline', body: 'Free?' }, { agency: false });
  assert.equal(r.status, 409, 'nothing to answer before the team replies');
  await api('PATCH', `/api/projects/${projectId}/comments/${id}`, { agency_reply: 'It is a S$1.50 add-on. Should it be free for corporate orders?' });
  r = await api('POST', `/api/share/${shareToken}/comments/${id}/answer`, { author_name: 'pearline', body: '' }, { agency: false });
  assert.equal(r.status, 400);
  r = await api('POST', `/api/share/${shareToken}/comments/${id}/answer`, { author_name: 'pearline', body: 'Yes, free for corporate orders.' }, { agency: false });
  let c = r.data.comments[0];
  assert.equal(c.client_reply, 'Yes, free for corporate orders.');
  assert.equal(c.client_reply_by, 'pearline');
  assert.ok(c.reply_seen_at, 'answering counts as having read the reply');

  r = await api('GET', '/api/projects');
  assert.equal(r.data.projects.find((p) => p.id === projectId).new_answer_count, 1);
  r = await api('GET', `/api/projects/${projectId}`);
  assert.equal(r.data.comments[0].client_reply_seen_at, null);
  assert.match(r.data.events[0].message, /pearline answered the team’s reply on Corporate orders/);

  r = await api('PATCH', `/api/team/${teamToken}/comments/${id}`, { client_reply_seen: true });
  assert.ok(r.data.comments[0].client_reply_seen_at, 'marked seen from the team link');
  r = await api('GET', '/api/projects');
  assert.equal(r.data.projects.find((p) => p.id === projectId).new_answer_count, 0);

  const exp = await fetch(`${base}/api/team/${teamToken}/export?format=html`);
  assert.match(await exp.text(), /pearline answered:<\/strong> Yes, free for corporate orders\./);

  // a changed answer is new again
  r = await api('POST', `/api/share/${shareToken}/comments/${id}/answer`, { author_name: 'pearline', body: 'Actually, free only above 10 boxes.' }, { agency: false });
  r = await api('GET', `/api/projects/${projectId}`);
  assert.equal(r.data.comments[0].client_reply_seen_at, null);
});

test('prospect preview links: no comments, name collected, expire within 60 days or when turned off', async () => {
  await api('POST', '/api/auth/register', { email: 'preview@studio.test', name: 'Hub Solutions', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'TILY TEA', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken } = r.data.project;
  let fd = new FormData();
  fd.append('title', 'Home');
  fd.append('file', new Blob(['<html><body><h1>Tea</h1><img src="/img/a.png"></body></html>'], { type: 'text/html' }), 'index.html');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  fd = new FormData();
  fd.append('title', 'Brochure');
  fd.append('file', pdfBlob(), 'brochure.pdf');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Client' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Client', screen_id: r.data.screens[0].id, kind: 'change', body: 'Secret client feedback', x: 0.5, y: 0.5 }, { agency: false });

  r = await api('POST', `/api/projects/${projectId}/previews`, { days: 61 });
  assert.equal(r.status, 400, 'at most 60 days');
  r = await api('POST', `/api/projects/${projectId}/previews`, { days: 60, label: 'Long' });
  assert.equal(r.status, 200);
  const long = r.data.links[0];
  const longDays = (Date.parse(`${long.expires_at.replace(' ', 'T')}Z`) - Date.now()) / 864e5;
  assert.ok(longDays > 59.9 && longDays <= 60, `expires in 60 days (${longDays})`);
  r = await api('POST', `/api/projects/${projectId}/previews`, { days: 5, label: 'Acme' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const link = r.data.links[0];
  assert.equal(link.label, 'Acme');
  const days = (Date.parse(`${link.expires_at.replace(' ', 'T')}Z`) - Date.now()) / 864e5;
  assert.ok(days > 4.9 && days <= 5, `expires in 5 days (${days})`);

  r = await api('GET', `/api/preview/${link.token}`, undefined, { agency: false });
  assert.equal(r.status, 200);
  const text = JSON.stringify(r.data);
  assert.doesNotMatch(text, /Secret client feedback|share_token|team_token|notify_emails|stored_name/, 'no comments or private fields');
  assert.equal(r.data.screens.length, 2);
  const [home, brochure] = r.data.screens;
  assert.match(home.current_version.site_token, new RegExp(`^pv\\.${link.token}\\.\\d+$`));

  r = await api('POST', `/api/preview/${link.token}/view`, { name: '' }, { agency: false });
  assert.equal(r.status, 400);
  r = await api('POST', `/api/preview/${link.token}/view`, { name: 'Jamie Tan' }, { agency: false });
  assert.equal(r.status, 200);
  r = await api('GET', `/api/projects/${projectId}/previews`);
  assert.deepEqual(r.data.links[0].views.map((v) => v.name), ['Jamie Tan']);

  let page = await fetch(`${base}/sites/${home.current_version.site_token}/index.html`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), new RegExp(`src="/sites/pv\\.${link.token}\\.\\d+/img/a\\.png"`), 'assets stay behind the preview link');
  page = await fetch(`${base}/api/preview/${link.token}/versions/${brochure.current_version.id}/file`);
  assert.equal(page.status, 200);

  // turned off: the API and the design pages stop working
  r = await api('DELETE', `/api/projects/${projectId}/previews/${link.id}`);
  assert.ok(r.data.links[0].revoked_at);
  r = await api('GET', `/api/preview/${link.token}`, undefined, { agency: false });
  assert.equal(r.status, 410);
  page = await fetch(`${base}/sites/${home.current_version.site_token}/index.html`);
  assert.equal(page.status, 410);

  // expired
  r = await api('POST', `/api/projects/${projectId}/previews`, { days: 1 });
  const second = r.data.links[0];
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(path.join(dir, 'test.db'));
  raw.prepare(`UPDATE preview_links SET expires_at = datetime('now', '-1 minute') WHERE id = ?`).run(second.id);
  raw.close();
  r = await api('GET', `/api/preview/${second.token}`, undefined, { agency: false });
  assert.equal(r.status, 410);
  assert.match(r.data.error, /expired/);
});

test('the upload’s own scripts load in CORS mode so their errors are readable; other sites’ scripts are untouched', async () => {
  await api('POST', '/api/auth/register', { email: 'cors@studio.test', name: 'Studio', password: 'password1' });
  const r0 = await api('POST', '/api/projects', { name: 'Cors', notify_emails: 'pm@studio.test' });
  const fd = new FormData();
  fd.append('title', 'Home');
  fd.append(
    'file',
    new Blob(['<html><head><script src="assets/app.js"></script><script src="/js/root.js"></script><script src="https://spd.org.sg/x.js"></script><script type="module" src="m.js" crossorigin="use-credentials"></script></head><body></body></html>'], { type: 'text/html' }),
    'index.html',
  );
  const r = await api('POST', `/api/projects/${r0.data.project.id}/screens`, fd);
  const res = await fetch(`${base}/sites/${r.data.screens[0].current_version.site_token}/index.html`);
  const html = await res.text();
  assert.match(html, /<script crossorigin="anonymous" src="assets\/app\.js">/);
  assert.match(html, /<script crossorigin="anonymous" src="\/sites\/[^"]+\/js\/root\.js">/);
  assert.match(html, /<script src="https:\/\/spd\.org\.sg\/x\.js">/, 'external script left alone');
  assert.match(html, /<script type="module" src="m\.js" crossorigin="use-credentials">/, 'existing crossorigin kept');
});

test('after approval the team can still upload changes: kept as after-approval versions, approval stays', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  await api('POST', '/api/auth/register', { email: 'late@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Late change', notify_emails: 'pm@studio.test', max_rounds: 1 });
  const { id: projectId, share_token: shareToken } = r.data.project;
  const site = (v) => zipSync({ 's/index.html': strToU8(`<html>home ${v}<a href="about.html">About</a></html>`), 's/about.html': strToU8(`<html>about ${v}</html>`) });
  const drop = (zip, url = `/api/projects/${projectId}/screens`) => {
    const fd = new FormData();
    fd.append('file', new Blob([zip], { type: 'application/zip' }), 'site.zip');
    return api('POST', url, fd);
  };
  r = await drop(site('v1'));
  const [home, about] = r.data.screens;
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Jane' }, { agency: false });
  for (const s of r.data.screens) await api('POST', `/api/share/${shareToken}/screens/${s.id}/reviewed`, { author_name: 'Jane' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
  await drop(site('final'));
  await api('POST', `/api/projects/${projectId}/advance`, { action: 'send_final' });
  r = await api('POST', `/api/share/${shareToken}/approve`, { author_name: 'Jane' }, { agency: false });
  assert.equal(r.data.project.stage, 'approved');

  // the client asks for one more change: drop the new zip, it updates the same pages
  r = await drop(site('late'));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.project.stage, 'approved', 'approval stays');
  assert.equal(r.data.screens.length, 2, 'no duplicate pages');
  assert.deepEqual(r.data.screens.map((s) => s.current_version.after_approval), [1, 1]);
  assert.deepEqual(r.data.screens.map((s) => s.versions.length), [3, 3], 'earlier versions kept for the record');
  assert.match(r.data.upload_note, /New after-approval update from site\.zip: updated Home, About/);
  const page = await fetch(`${base}/sites/${r.data.screens[0].current_version.site_token}/index.html`);
  assert.match(await page.text(), /home late/);
  r = await api('GET', `/api/share/${shareToken}`, undefined, { agency: false });
  assert.equal(r.data.screens[0].current_version.after_approval, 1, 'client sees the update');

  // approved pages stay; a page added after approval can be removed again
  r = await api('DELETE', `/api/projects/${projectId}/screens/${home.id}`);
  assert.equal(r.status, 409);
  const fd = new FormData();
  fd.append('title', 'Oops');
  fd.append('file', pdfBlob(), 'oops.pdf');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  const oops = r.data.screens.at(-1);
  assert.equal(oops.current_version.after_approval, 1);
  r = await api('DELETE', `/api/projects/${projectId}/screens/${oops.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.data.screens.length, 2);
  assert.ok(about);
});

test('client review link shows who viewed it; the agency’s own signed-in visits are not counted', async () => {
  await api('POST', '/api/auth/register', { email: 'viewers@studio.test', name: 'Hub Solutions', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Viewers', notify_emails: 'pm@studio.test' });
  const { id: projectId, share_token: shareToken } = r.data.project;
  r = await api('GET', `/api/projects/${projectId}`);
  assert.deepEqual(r.data.share_viewers, { names: [], visits: 0, last: null });

  await api('POST', `/api/share/${shareToken}/join`, { name: 'Kumar' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/visit`, { name: 'Kumar' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/join`, { name: 'jane' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/visit`, { name: 'Jane' }, { agency: false });
  // the agency opening its own link while signed in
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Susan' });

  r = await api('GET', `/api/projects/${projectId}`);
  assert.deepEqual(r.data.share_viewers.names, ['Jane', 'Kumar'], 'latest first, one entry per person');
  assert.equal(r.data.share_viewers.visits, 4);
  assert.ok(r.data.share_viewers.last);
  r = await api('GET', `/api/share/${shareToken}`, undefined, { agency: false });
  assert.equal(r.data.share_viewers, undefined, 'clients don’t see who else viewed');

  // same for preview links
  r = await api('POST', `/api/projects/${projectId}/previews`, { days: 1 });
  const link = r.data.links[0];
  await api('POST', `/api/preview/${link.token}/view`, { name: 'Susan' });
  await api('POST', `/api/preview/${link.token}/view`, { name: 'Prospect' }, { agency: false });
  r = await api('GET', `/api/projects/${projectId}/previews`);
  assert.deepEqual(r.data.links[0].views.map((v) => v.name), ['Prospect']);
});

test('an expired or turned-off preview link can be extended, keeping the same address', async () => {
  await api('POST', '/api/auth/register', { email: 'extend@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Extend', notify_emails: 'pm@studio.test' });
  const projectId = r.data.project.id;
  r = await api('POST', `/api/projects/${projectId}/previews`, { days: 1, label: 'Acme' });
  const link = r.data.links[0];
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(path.join(dir, 'test.db'));
  raw.prepare(`UPDATE preview_links SET expires_at = datetime('now', '-2 days') WHERE id = ?`).run(link.id);
  raw.close();
  r = await api('GET', `/api/preview/${link.token}`, undefined, { agency: false });
  assert.equal(r.status, 410);
  assert.match(r.data.error, /expired on \d{1,2} \w{3} \d{4}/);
  r = await api('GET', `/api/preview/${link.token.slice(0, -3)}`, undefined, { agency: false });
  assert.equal(r.status, 404, 'a cut-off link says so');
  assert.match(r.data.error, /whole link was copied/);

  r = await api('POST', `/api/projects/${projectId}/previews/${link.id}/extend`, { days: 61 });
  assert.equal(r.status, 400, 'still at most 60 days');
  r = await api('POST', `/api/projects/${projectId}/previews/${link.id}/extend`, { days: 45 });
  assert.equal(r.status, 200, '45 days is fine');
  r = await api('POST', `/api/projects/${projectId}/previews/${link.id}/extend`, { days: 3 });
  assert.equal(r.status, 200);
  const extended = r.data.links[0];
  assert.equal(extended.token, link.token, 'same address');
  const days = (Date.parse(`${extended.expires_at.replace(' ', 'T')}Z`) - Date.now()) / 864e5;
  assert.ok(days > 2.9 && days <= 3, `3 days from now (${days})`);
  r = await api('GET', `/api/preview/${link.token}`, undefined, { agency: false });
  assert.equal(r.status, 200, 'works again');

  const res = await fetch(`${base}/api/preview/${link.token}`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  await api('DELETE', `/api/projects/${projectId}/previews/${link.id}`);
  r = await api('GET', `/api/preview/${link.token}`, undefined, { agency: false });
  assert.match(r.data.error, /turned off/);
  r = await api('POST', `/api/projects/${projectId}/previews/${link.id}/extend`, { days: 5 });
  assert.equal(r.data.links[0].revoked_at, null, 'extending turns it back on');
  r = await api('GET', `/api/projects/${projectId}`);
  assert.match(r.data.events[0].message, /Preview link for Acme extended by 5 days/);
});

test('extended support round: opened after the final, client must accept the terms before commenting', async () => {
  await api('POST', '/api/auth/register', { email: 'extra@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Extra', notify_emails: 'pm@studio.test', max_rounds: 3 });
  const { id: projectId, share_token: shareToken } = r.data.project;
  const upload = (screenId) => {
    const fd = new FormData();
    fd.append('title', 'Home');
    fd.append('file', pdfBlob(), 'home.pdf');
    return api('POST', screenId ? `/api/projects/${projectId}/screens/${screenId}/versions` : `/api/projects/${projectId}/screens`, fd);
  };
  r = await upload();
  const screenId = r.data.screens[0].id;
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Jane' }, { agency: false });

  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'extend_round' });
  assert.equal(r.status, 409, 'not while included rounds remain');

  for (let round = 1; round <= 3; round++) {
    await api('POST', `/api/share/${shareToken}/screens/${screenId}/reviewed`, { author_name: 'Jane' }, { agency: false });
    await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
    await upload(screenId);
    if (round < 3) await api('POST', `/api/projects/${projectId}/advance`, { action: 'next_round' });
  }
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'send_final' });
  assert.equal(r.data.project.stage, 'final');

  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'extend_round', terms: 'No revisions after round 4.' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.project.stage, 'review');
  assert.equal(r.data.project.current_round, 4);
  assert.equal(r.data.project.max_rounds, 4);
  assert.equal(r.data.project.included_rounds, 3);
  assert.equal(r.data.project.extended_terms, 'No revisions after round 4.');
  assert.equal(r.data.screens[0].current_version.round, 4, 'the final upload is what round 4 reviews');
  assert.match(r.data.events[0].message, /Extended support round \(round 4\) opened/);

  const comment = () => api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Jane', screen_id: screenId, kind: 'change', body: 'One more thing', x: 0.5, y: 0.5 }, { agency: false });
  r = await comment();
  assert.equal(r.status, 409, 'terms first');
  r = await api('POST', `/api/share/${shareToken}/accept-terms`, { author_name: 'Jane' }, { agency: false });
  assert.equal(r.data.project.terms_ack_round, 4);
  assert.equal(r.data.project.terms_ack_by, 'Jane');
  r = await comment();
  assert.equal(r.status, 200);
  assert.equal(r.data.comments.at(-1).round, 4);

  // round 4 finishes like the last round: submit, then send the final again
  await api('POST', `/api/share/${shareToken}/screens/${screenId}/reviewed`, { author_name: 'Jane' }, { agency: false });
  r = await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
  assert.equal(r.data.project.stage, 'revising');
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'next_round' });
  assert.equal(r.status, 409, 'no automatic round 5');
  await upload(screenId);
  await api('POST', `/api/projects/${projectId}/advance`, { action: 'send_final' });
  r = await api('POST', `/api/share/${shareToken}/approve`, { author_name: 'Jane' }, { agency: false });
  assert.equal(r.data.project.stage, 'approved');

  // even after approval another extended round can be opened; the approval is set aside and terms asked again
  r = await api('POST', `/api/projects/${projectId}/advance`, { action: 'extend_round' });
  assert.equal(r.data.project.current_round, 5);
  assert.equal(r.data.project.included_rounds, 3);
  assert.equal(r.data.project.approved_by, null);
  assert.equal(r.data.project.terms_ack_round, null);
  assert.match(r.data.project.extended_terms, /no further revisions/);
  assert.match(r.data.events[0].message, /after approval by Jane/);
});

test('AI design review: page outline with numbered sections goes to the model; results are stored and rated', async () => {
  await api('POST', '/api/auth/register', { email: 'ai@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('POST', '/api/projects', { name: 'Acme Corp', client_name: 'Acme', notify_emails: 'pm@studio.test' });
  const projectId = r.data.project.id;
  const html = `<html><head><title>Acme · Engineering services</title></head><body>
    <header><nav><a href="index.html">Home</a><a href="services.html">Services</a><a href="contact.html">Contact</a></nav></header>
    <main>
      <section><h1>Engineering that keeps plants running</h1><p>We design, maintain and upgrade industrial systems for manufacturers across Asia.</p><a class="btn" href="contact.html">Request a consultation</a></section>
      <section id="clients"><h2>Trusted by</h2><img src="a.png" alt="Shell"><img src="b.png"></section>
      <section><h2>Get in touch</h2><form><label for="n">Your name</label><input id="n"><input name="email" placeholder="Work email"><button>Send</button></form></section>
    </main>
    <footer><p>© Acme Pte Ltd · 1 Example Road, Singapore</p><a href="privacy.html">Privacy</a></footer>
  </body></html>`;
  const fd = new FormData();
  fd.append('title', 'Home');
  fd.append('file', new Blob([html], { type: 'text/html' }), 'index.html');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  const screenId = r.data.screens[0].id;

  r = await api('GET', '/api/ai/status');
  assert.equal(r.data.configured, true);
  assert.ok(r.data.industries.some((i) => i.key === 'corporate'));
  await api('PUT', '/api/ai/principles', { principles: 'One primary action per section.' });

  aiReply = {
    summary: 'Clear hero; proof is thin.',
    page_goal: 'Get qualified enquiries.',
    sections: [{ section: 1, name: 'Hero', purpose: 'Say what Acme does', rationale: 'Leads with the outcome buyers care about.' }],
    checklist: [
      { id: 'value-prop', status: 'met', note: 'Section 1 states it.' },
      { id: 'made-up', status: 'met', note: 'Not a real item.' },
    ],
    findings: [
      { severity: 'low', category: 'seo', section: 0, title: 'No meta description', detail: 'Missing.', recommendation: 'Add one.' },
      { severity: 'high', category: 'trust', section: 2, title: 'One logo is not proof', detail: 'Only one client logo.', recommendation: 'Add a case study.' },
    ],
    flow: 'Hero to proof to contact.',
  };
  r = await api('POST', `/api/projects/${projectId}/screens/${screenId}/ai-review`, { industry: 'corporate', brief: 'B2B buyers in manufacturing.' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const reviewId = r.data.review.id;
  assert.equal(r.data.review.status, 'running');

  // what the model was given
  const text = aiCalls.at(-1).content.map((c) => c.text ?? '').join('\n');
  assert.match(aiCalls.at(-1).system, /Do not invent statistics/);
  assert.match(text, /Corporate \/ B2B business website/);
  assert.match(text, /B2B buyers in manufacturing/);
  assert.match(text, /One primary action per section/);
  assert.match(text, /Meta description: \(missing\)/);
  assert.match(text, /\[Header\][\s\S]*link "Services" → services\.html/);
  assert.match(text, /\[Section 1 of 3 "Engineering that keeps plants running"\][\s\S]*link "Request a consultation" → contact\.html/);
  assert.match(text, /\[Section 2 of 3 "Trusted by"\][\s\S]*Images: 2 \(alt text: "Shell"\); 1 without an alt attribute/);
  assert.match(text, /Form: 2 field\(s\): Your name, Work email/);
  assert.match(text, /\[Footer\]/);
  assert.match(text, /- value-prop: /);

  // finished in the background
  await new Promise((resolve) => setTimeout(resolve, 50));
  r = await api('GET', `/api/projects/${projectId}/ai-reviews/${reviewId}`);
  const review = r.data.review;
  assert.equal(review.status, 'done');
  assert.equal(review.input_tokens, 1200);
  assert.deepEqual(review.result.findings.map((f) => f.severity), ['high', 'low'], 'most important first');
  assert.ok(!review.result.checklist.some((c) => c.id === 'made-up'), 'unknown checklist items dropped');
  assert.equal(review.result.checklist.find((c) => c.id === 'value-prop').status, 'met');
  assert.equal(review.result.checklist.find((c) => c.id === 'proof').status, 'not_applicable', 'skipped items filled in');

  r = await api('POST', `/api/projects/${projectId}/ai-reviews/${reviewId}/rate`, { key: 'finding:0', verdict: 'useful' });
  assert.deepEqual(r.data.review.ratings, { 'finding:0': 'useful' });
  r = await api('GET', `/api/projects/${projectId}/ai-reviews`);
  assert.equal(r.data.industry, 'corporate');
  assert.equal(r.data.brief, 'B2B buyers in manufacturing.');

  // a failed call is stored as an error, not left running
  aiReply = new Error('overloaded');
  r = await api('POST', `/api/projects/${projectId}/screens/${screenId}/ai-review`, {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  r = await api('GET', `/api/projects/${projectId}/ai-reviews/${r.data.review.id}`);
  assert.equal(r.data.review.status, 'error');
  assert.match(r.data.review.error, /overloaded/);

  // clients can't reach it
  r = await api('GET', `/api/projects/${projectId}/ai-reviews`, undefined, { agency: false });
  assert.equal(r.status, 401);
});

test('impact dashboard counts rounds, comments, AI reviews and exports, and estimates hours saved', async () => {
  await api('POST', '/api/auth/register', { email: 'impact@studio.test', name: 'Studio', password: 'password1' });
  let r = await api('GET', '/api/impact');
  assert.equal(r.data.totals.projects, 0);
  assert.equal(r.data.settings.compile_min_per_round, 60, 'defaults');

  r = await api('POST', '/api/projects', { name: 'Impact', notify_emails: 'pm@studio.test', max_rounds: 1 });
  const { id: projectId, share_token: shareToken } = r.data.project;
  const fd = new FormData();
  fd.append('title', 'Home');
  fd.append('file', new Blob(['<html><body><main><section><h1>Hi</h1></section></main></body></html>'], { type: 'text/html' }), 'index.html');
  r = await api('POST', `/api/projects/${projectId}/screens`, fd);
  const screenId = r.data.screens[0].id;
  await api('POST', `/api/share/${shareToken}/join`, { name: 'Jane' }, { agency: false });
  for (const kind of ['change', 'change', 'love']) {
    await api('POST', `/api/share/${shareToken}/comments`, { author_name: 'Jane', screen_id: screenId, kind, body: 'x', x: 0.5, y: 0.5 }, { agency: false });
  }
  r = await api('GET', `/api/projects/${projectId}`);
  await api('PATCH', `/api/projects/${projectId}/comments/${r.data.comments[0].id}`, { status: 'done' });
  await api('POST', `/api/share/${shareToken}/screens/${screenId}/reviewed`, { author_name: 'Jane' }, { agency: false });
  await api('POST', `/api/share/${shareToken}/submit`, { author_name: 'Jane' }, { agency: false });
  await api('POST', `/api/projects/${projectId}/advance`, { action: 'send_final' });
  await api('POST', `/api/share/${shareToken}/approve`, { author_name: 'Jane' }, { agency: false });
  aiReply = { summary: 's', page_goal: 'g', sections: [], checklist: [], findings: [{ severity: 'low', category: 'seo', section: 0, title: 't', detail: 'd', recommendation: 'r' }], flow: 'f' };
  r = await api('POST', `/api/projects/${projectId}/screens/${screenId}/ai-review`, { industry: 'corporate' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await api('POST', `/api/projects/${projectId}/ai-reviews/${r.data.review.id}/rate`, { key: 'finding:0', verdict: 'useful' });
  await fetch(`${base}/api/projects/${projectId}/export?format=html`, { headers: { cookie } });

  r = await api('PUT', '/api/impact/settings', { compile_min_per_round: 90, team_size: 2, baseline_rounds_per_project: 4, junk: 1, locate_min_per_comment: -5 });
  const t = r.data.totals;
  assert.equal(r.data.settings.compile_min_per_round, 90);
  assert.equal(r.data.settings.locate_min_per_comment, 2, 'invalid values fall back to the default');
  assert.equal(r.data.settings.junk, undefined);
  assert.equal(t.projects, 1);
  assert.equal(t.projects_approved, 1);
  assert.equal(t.rounds_submitted, 1);
  assert.equal(t.comments, 3);
  assert.equal(t.change_requests, 2);
  assert.equal(t.change_requests_handled, 1);
  assert.equal(t.avg_rounds_per_approved_project, 1);
  assert.ok(t.avg_turnaround_days !== null && t.avg_turnaround_days >= 0, 'submit → final sent measured');
  assert.equal(t.ai_reviews, 1);
  assert.equal(t.ai_findings, 1);
  assert.equal(t.ai_useful_rate, 100);
  assert.equal(t.ai_project_adoption, 100);
  assert.equal(t.exports, 1);
  // 3 comments × 2 + 1 round × 90 + 1 review × 45 + 1 export × 45 = 186 min
  assert.equal(t.hours_saved, 3.1);
  assert.equal(t.hours_saved_per_person, 1.6);
  assert.equal(r.data.months.length, 1);
  assert.equal(r.data.projects[0].handled_pct, 50);

  const csv = await fetch(`${base}/api/impact.csv`, { headers: { cookie } });
  const text = await csv.text();
  assert.match(text, /^Month,Rounds submitted,Client comments/);
  assert.match(text, /\n\d{4}-\d{2},1,3,[\d.]*,1,1,3\.1/);
  r = await api('GET', '/api/impact', undefined, { agency: false });
  assert.equal(r.status, 401);
});
