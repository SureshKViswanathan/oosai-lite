#!/usr/bin/env node
/**
 * Local Zero-Internet Demo & Test Site for Universal Voice Typing & Radiology E2E
 * Served both by `npm run start:lan` (default DEMO_PORT=4202) and by `tests/e2e/universal-e2e.test.mjs`.
 * Serves:
 *   - / & /controls   : plain textarea, text input, contenteditable div,
 *                       simulated React-controlled textarea (_valueTracker),
 *                       and a rich-text editor inside a same-origin <iframe>
 *   - /iframe-editor  : same-origin iframe containing a contenteditable rich editor
 *   - /radiology      : mock Hospital Radiology PACS Reporting page (Findings + Impression)
 *   - /public         : simulated public website (demonstrates inertness when opened via an
 *                       unlisted public host alias not on the allow list)
 */

import http from 'node:http';
import { URL } from 'node:url';

function escHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderNavBar(activePath, { dark = false, downloadPortalUrl = '' } = {}) {
  const links = [
    { href: '/controls', label: 'Test Controls' },
    { href: '/radiology', label: 'Radiology PACS Mock' },
    { href: '/iframe-editor', label: 'Iframe Editor' },
    { href: '/public', label: 'Simulated Public Site' },
  ];
  const bg = dark ? '#1e293b' : '#ffffff';
  const border = dark ? '#334155' : '#cbd5e1';
  const text = dark ? '#cbd5e1' : '#334155';
  const activeBg = dark ? '#0284c7' : '#0f172a';
  const activeColor = '#ffffff';

  const navItems = links
    .map((item) => {
      const isActive = item.href === activePath;
      const style = isActive
        ? `background:${activeBg};color:${activeColor};font-weight:700;`
        : `color:${text};`;
      return `<a href="${item.href}" style="text-decoration:none;padding:4px 10px;border-radius:6px;font-size:12.5px;${style}">${item.label}</a>`;
    })
    .join('');

  const portalLink = downloadPortalUrl
    ? `<a href="${escHtml(downloadPortalUrl)}" style="margin-left:auto;text-decoration:none;font-size:12px;color:${dark ? '#7dd3fc' : '#0369a1'};font-weight:600;">&larr; LAN Downloads Portal</a>`
    : '';

  return `<nav aria-label="Demo Pages" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;background:${bg};border:1px solid ${border};border-radius:10px;padding:8px 10px;margin-bottom:16px;">${navItems}${portalLink}</nav>`;
}

function renderControlsHtml(downloadPortalUrl) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Universal Dictation Controls Test Harness</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 820px; margin: 24px auto; padding: 0 16px; background: #f8fafc; color: #0f172a; }
    .box { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 14px; margin-bottom: 14px; }
    label { display: block; font-weight: 700; font-size: 13px; margin-bottom: 6px; }
    textarea, input[type="text"] { width: 100%; box-sizing: border-box; padding: 8px; border: 1px solid #94a3b8; border-radius: 6px; font-size: 14px; }
    .ce { min-height: 70px; padding: 8px; border: 1px solid #94a3b8; border-radius: 6px; background: #fff; font-size: 14px; }
    iframe { width: 100%; height: 140px; border: 1px solid #94a3b8; border-radius: 6px; }
    .meta { font-size: 12px; color: #475569; margin-top: 6px; }
  </style>
</head>
<body>
  ${renderNavBar('/controls', { downloadPortalUrl })}
  <h1>Universal Dictation Test Controls</h1>

  <div class="box">
    <label for="plain-textarea">1. Plain Textarea</label>
    <textarea id="plain-textarea" rows="3" placeholder="Plain textarea..."></textarea>
  </div>

  <div class="box">
    <label for="plain-input">2. Plain Text Input</label>
    <input id="plain-input" type="text" placeholder="Plain text input..." />
  </div>

  <div class="box">
    <label for="plain-ce">3. ContentEditable Rich Editor</label>
    <div id="plain-ce" class="ce" contenteditable="true" role="textbox" aria-multiline="true"></div>
  </div>

  <div class="box">
    <label for="react-textarea">4. Framework-Controlled Textarea (Simulated React _valueTracker)</label>
    <textarea id="react-textarea" rows="3" placeholder="React controlled textarea..."></textarea>
    <div class="meta">
      React State Mirror: <code id="react-state-mirror"></code> |
      onChange count: <span id="react-change-count">0</span>
    </div>
  </div>

  <div class="box">
    <label for="rich-iframe">5. Same-Origin Iframe Rich-Text Editor</label>
    <iframe id="rich-iframe" src="/iframe-editor" title="Embedded Rich Text Editor"></iframe>
  </div>

  <script>
    // Simulate React 16+ controlled textarea value tracking:
    // React overrides the element instance's .value setter so direct el.value = '...' updates _valueTracker
    // silently and causes React to ignore synthetic 'input' events UNLESS the caller uses native setter +
    // _valueTracker.setValue(prev) or browser execCommand('insertText')!
    (() => {
      const ta = document.getElementById('react-textarea');
      const mirror = document.getElementById('react-state-mirror');
      const countEl = document.getElementById('react-change-count');
      const nativeDesc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      let trackedValue = '';
      let reactState = '';
      let changeCount = 0;

      ta._valueTracker = {
        getValue() { return trackedValue; },
        setValue(v) { trackedValue = String(v); },
      };

      Object.defineProperty(ta, 'value', {
        configurable: true,
        enumerable: true,
        get() { return nativeDesc.get.call(this); },
        set(v) {
          trackedValue = String(v);
          nativeDesc.set.call(this, v);
        },
      });

      ta.addEventListener('input', () => {
        const current = nativeDesc.get.call(ta);
        if (current !== trackedValue) {
          trackedValue = current;
          reactState = current;
          changeCount += 1;
          mirror.textContent = reactState;
          countEl.textContent = String(changeCount);
        }
      });
    })();
  </script>
</body>
</html>`;
}

function renderIframeEditorHtml(downloadPortalUrl) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Standalone &amp; Embedded Rich Editor</title>
  <style>
    body { margin: 0; padding: 10px; font-family: system-ui, sans-serif; background: #fff; color: #0f172a; }
    body.standalone { max-width: 820px; margin: 24px auto; padding: 0 16px; background: #f8fafc; }
    .standalone-only { display: none; }
    body.standalone .standalone-only { display: block; }
    .editor-card { background: #fff; }
    body.standalone .editor-card { border: 1px solid #cbd5e1; border-radius: 10px; padding: 14px; }
    #iframe-editor-body { min-height: 95px; outline: none; font-size: 14px; line-height: 1.5; }
    body.standalone #iframe-editor-body { min-height: 160px; padding: 10px; border: 1px solid #94a3b8; border-radius: 6px; }
    #iframe-editor-body:empty::before { content: attr(data-placeholder); color: #94a3b8; pointer-events: none; }
    .hint { font-size: 12.5px; color: #475569; margin: 0 0 10px; }
  </style>
</head>
<body>
  <div class="standalone-only">
    ${renderNavBar('/iframe-editor', { downloadPortalUrl })}
    <h1 style="margin:0 0 6px;font-size:22px;">Standalone Iframe Rich-Text Editor</h1>
    <p class="hint">This <code>contenteditable</code> rich editor is also embedded inside <a href="/controls">/controls</a> as a same-origin <code>&lt;iframe&gt;</code>. Click inside the box below and press <b>Alt+Shift+V</b> or click <b>Dictate</b>.</p>
  </div>
  <div class="editor-card">
    <div id="iframe-editor-body" contenteditable="true" role="textbox" aria-multiline="true" data-placeholder="Click here and dictate into this rich-text editor..."></div>
  </div>
  <script>
    (() => {
      try {
        if (window.self === window.top) document.body.classList.add('standalone');
      } catch {}
    })();
  </script>
</body>
</html>`;
}

function renderRadiologyHtml(downloadPortalUrl) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Hospital PACS Radiology Reporting Workstation</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 900px; margin: 24px auto; padding: 0 16px; background: #0f172a; color: #f8fafc; }
    .hdr { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #334155; padding-bottom: 12px; margin-bottom: 18px; gap: 10px; flex-wrap: wrap; }
    .pill { background: #0c4a6e; color: #7dd3fc; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 14px; margin-bottom: 14px; }
    label { display: block; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; font-weight: 700; margin-bottom: 6px; }
    textarea { width: 100%; box-sizing: border-box; min-height: 120px; background: #020617; color: #f8fafc; border: 1px solid #475569; border-radius: 8px; padding: 10px; font-size: 14px; line-height: 1.5; }
    .ce { min-height: 90px; background: #020617; color: #f8fafc; border: 1px solid #475569; border-radius: 8px; padding: 10px; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  ${renderNavBar('/radiology', { dark: true, downloadPortalUrl })}
  <div class="hdr">
    <div>
      <h1 style="margin:0;font-size:20px;">PACS Radiology Reporting</h1>
      <div style="font-size:12.5px;color:#94a3b8;margin-top:4px;">Study: CT Chest w/ Contrast &bull; Accession: RAD-2026-4410</div>
    </div>
    <span class="pill" id="secCtxBadge"></span>
  </div>

  <div class="card">
    <label for="rad-findings">Findings</label>
    <textarea id="rad-findings" placeholder="Click here and press Alt+Shift+V or Dictate..."></textarea>
  </div>

  <div class="card">
    <label for="rad-impression">Impression (Rich Editor)</label>
    <div id="rad-impression" class="ce" contenteditable="true" role="textbox" aria-multiline="true"></div>
  </div>

  <script>
    document.getElementById('secCtxBadge').textContent =
      'isSecureContext=' + String(window.isSecureContext) + ' | pageMediaDevices=' + String(Boolean(navigator.mediaDevices));
  </script>
</body>
</html>`;
}

function renderPublicHtml(downloadPortalUrl) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Simulated Public Website (Site-Boundary Inertness Test)</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 820px; margin: 24px auto; padding: 0 16px; background: #f8fafc; color: #0f172a; line-height: 1.55; }
    .box { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 14px; margin-bottom: 14px; }
    .notice { border-radius: 10px; padding: 14px; margin-bottom: 16px; border: 1px solid #f59e0b; background: #fffbeb; color: #78350f; }
    .notice.inert { border-color: #16a34a; background: #f0fdf4; color: #14532d; }
    textarea { width: 100%; box-sizing: border-box; padding: 8px; border: 1px solid #94a3b8; border-radius: 6px; font-size: 14px; }
    code { background: rgba(15, 23, 42, 0.08); padding: 1px 5px; border-radius: 4px; font-size: 12.5px; }
    pre { background: #0f172a; color: #e2e8f0; padding: 10px 12px; border-radius: 8px; overflow-x: auto; font-size: 12px; }
  </style>
</head>
<body>
  ${renderNavBar('/public', { downloadPortalUrl })}
  <h1>Simulated Public News Portal</h1>

  <div id="public-host-notice" class="notice">
    <strong id="public-host-heading">Checking hostname boundary...</strong>
    <div id="public-host-body" style="margin-top:6px;font-size:13.5px;"></div>
  </div>

  <div class="box">
    <label for="public-box" style="display:block;font-weight:700;font-size:13px;margin-bottom:6px;">Public Comment Box</label>
    <textarea id="public-box" rows="4" cols="50" placeholder="Public internet field..."></textarea>
  </div>

  <script>
    (() => {
      const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const host = (location.hostname || '').toLowerCase().replace(/^\\[|\\]$/g, '');
      const port = location.port ? ':' + location.port : '';

      const isPrivateIpv4 = (h) => {
        const m = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(h);
        if (!m) return false;
        const octets = m.slice(1).map(Number);
        if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
        const [a, b] = octets;
        return (
          a === 10 ||
          a === 127 ||
          (a === 192 && b === 168) ||
          (a === 172 && b >= 16 && b <= 31) ||
          (a === 169 && b === 254)
        );
      };

      const isPrivateIp =
        host === 'localhost' ||
        host === '::1' ||
        isPrivateIpv4(host) ||
        (host.includes(':') && (
          /^f[cd][0-9a-f]{2}:/i.test(host) ||
          /^fe[89ab][0-9a-f]:/i.test(host) ||
          (/^::ffff:/i.test(host) && isPrivateIpv4(host.slice(7)))
        )) ||
        host.endsWith('.local') ||
        host.endsWith('.intranet') ||
        host.endsWith('.lan') ||
        host.endsWith('.internal') ||
        (!host.includes('.') && /[a-z]/.test(host) && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host));

      const box = document.getElementById('public-host-notice');
      const heading = document.getElementById('public-host-heading');
      const body = document.getElementById('public-host-body');
      const safeHost = esc(host);

      if (isPrivateIp) {
        heading.textContent = 'Simulated Public Site — Currently Opened via Intranet Host (' + host + ')';
        const aliasUrl = esc('http://public-news.example.com' + port + '/public');
        body.innerHTML =
          '<p style="margin:0 0 8px;">Because <code>' + safeHost + '</code> is a private intranet / loopback address, ' +
          'OOSAI-Lite treats this tab as an allowed hospital intranet site &mdash; so the floating <b>Dictate</b> pill ' +
          '<b>will</b> appear here.</p>' +
          '<p style="margin:0 0 6px;">To verify <b>100% public-site inertness</b> (zero overlay injected, ' +
          '<code>SITE_NOT_ALLOWED</code> on hotkey/toolbar click), use either method:</p>' +
          '<ol style="margin:0;padding-left:20px;">' +
          '<li><b>Offline / LAN host alias:</b> Map an unlisted public hostname to this server (add <code>' + safeHost + ' public-news.example.com</code> to <code>/etc/hosts</code>, or launch Chrome with <code>--host-resolver-rules="MAP public-news.example.com ' + safeHost + '"</code>) and open <code>' + aliasUrl + '</code>.</li>' +
          '<li><b>Any real public website:</b> Open any public internet page not in <code>allowedDomains</code> (for example <code>https://example.com</code>) and confirm no floating pill loads and clicking the toolbar icon refuses dictation.</li>' +
          '</ol>';
      } else {
        box.classList.add('inert');
        heading.textContent = 'Unlisted Public Host (' + host + ') — Extension Must Stay 100% Inert';
        body.innerHTML =
          '<p style="margin:0;"><code>' + safeHost + '</code> is a non-intranet public hostname not on <code>allowedDomains</code>. ' +
          'Verify that <b>no floating Dictate pill</b> is injected on this page and that pressing <b>Alt+Shift+V</b> or clicking ' +
          'the toolbar icon refuses dictation (<code>SITE_NOT_ALLOWED</code>).</p>';
      }
    })();
  </script>
</body>
</html>`;
}

export function createUniversalTestSite({ host = '0.0.0.0', port = 0, downloadPortalUrl = '' } = {}) {
  let currentPortalUrl = String(downloadPortalUrl || '');
  let controlsHtml = '';
  let iframeEditorHtml = '';
  let radiologyHtml = '';
  let publicHtml = '';

  const rebuildPages = () => {
    controlsHtml = renderControlsHtml(currentPortalUrl);
    iframeEditorHtml = renderIframeEditorHtml(currentPortalUrl);
    radiologyHtml = renderRadiologyHtml(currentPortalUrl);
    publicHtml = renderPublicHtml(currentPortalUrl);
  };
  rebuildPages();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const p = url.pathname;

    if (p === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    let html = null;
    if (p === '/' || p === '/controls') html = controlsHtml;
    else if (p === '/iframe-editor') html = iframeEditorHtml;
    else if (p === '/radiology') html = radiologyHtml;
    else if (p === '/public') html = publicHtml;

    if (html === null) {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end('Not found. Try /controls, /radiology, /iframe-editor, or /public');
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(html);
  });

  return {
    server,
    setDownloadPortalUrl(nextUrl) {
      currentPortalUrl = String(nextUrl || '');
      rebuildPages();
    },
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.removeListener('error', onError);
          const boundPort = server.address()?.port ?? port;
          resolve({ host, port: boundPort, url: `http://127.0.0.1:${boundPort}` });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
