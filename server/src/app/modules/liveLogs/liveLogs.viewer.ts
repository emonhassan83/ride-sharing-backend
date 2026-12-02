// Minimal live viewer served by GET /api/internal/logs/stream to browser tabs.
// No data is embedded: the page only opens an EventSource to the same URL.
export const renderLiveLogViewer = (nonce: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>SplitRide Live Logs</title>
<style>
  body { margin: 0; background: #0d1117; color: #c9d1d9; font: 13px/1.5 ui-monospace, Menlo, Consolas, monospace; }
  header { position: sticky; top: 0; display: flex; gap: 12px; align-items: center; padding: 8px 16px; background: #161b22; border-bottom: 1px solid #30363d; }
  #status { font-weight: 600; }
  .on { color: #3fb950; } .off { color: #f85149; } .wait { color: #d29922; }
  label, button { color: #c9d1d9; font: inherit; }
  button { background: #21262d; border: 1px solid #30363d; border-radius: 4px; padding: 2px 8px; cursor: pointer; }
  #log { padding: 8px 16px; white-space: pre-wrap; word-break: break-word; }
  .INFO { color: #58a6ff; } .WARN { color: #d29922; } .ERROR { color: #f85149; }
  .dim { color: #8b949e; }
</style>
</head>
<body>
<header>
  <strong>SplitRide Live Logs</strong>
  <span id="status" class="wait">connecting…</span>
  <label><input type="checkbox" id="follow" checked> follow</label>
  <button id="clear" type="button">clear</button>
</header>
<div id="log"></div>
<script nonce="${nonce}">
(function () {
  var MAX_LINES = 2000;
  var logEl = document.getElementById('log');
  var statusEl = document.getElementById('status');
  var followEl = document.getElementById('follow');
  document.getElementById('clear').onclick = function () { logEl.textContent = ''; };

  var params = new URLSearchParams(location.search);
  var qs = params.get('token') ? '?token=' + encodeURIComponent(params.get('token')) : '';
  var source = new EventSource(location.pathname + qs);

  function pad(n) { return String(n).padStart(2, '0'); }
  function setStatus(text, cls) { statusEl.textContent = text; statusEl.className = cls; }

  source.onopen = function () { setStatus('live', 'on'); };
  source.onerror = function () {
    setStatus(source.readyState === EventSource.CLOSED ? 'disconnected (check token / admin role, then reload)' : 'reconnecting…',
      source.readyState === EventSource.CLOSED ? 'off' : 'wait');
  };
  source.addEventListener('log', function (event) {
    var e; try { e = JSON.parse(event.data); } catch (_) { return; }
    var d = new Date(e.ts);
    var level = String(e.level || 'info').toUpperCase();
    var line = document.createElement('div');
    var time = document.createElement('span');
    time.className = 'dim';
    time.textContent = '[' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '] ';
    var lvl = document.createElement('span');
    lvl.className = level;
    lvl.textContent = level.padEnd(5) + ' ';
    var text = e.method
      ? e.method + ' ' + e.endpoint + ' ' + e.statusCode
      : '[' + e.service + '] ' + e.message;
    var extra = [];
    if (e.durationMs !== undefined) extra.push(e.durationMs + 'ms');
    if (e.requestId) extra.push('req=' + e.requestId);
    if (e.error && e.error.message) extra.push(e.error.name + ': ' + e.error.message);
    var tail = document.createElement('span');
    tail.className = 'dim';
    tail.textContent = extra.length ? '  ' + extra.join('  ') : '';
    line.appendChild(time); line.appendChild(lvl); line.appendChild(document.createTextNode(text)); line.appendChild(tail);
    logEl.appendChild(line);
    while (logEl.childNodes.length > MAX_LINES) logEl.removeChild(logEl.firstChild);
    if (followEl.checked) window.scrollTo(0, document.body.scrollHeight);
  });
})();
</script>
</body>
</html>`;
