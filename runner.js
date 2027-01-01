/* Mo AI — in-browser code runner and lazy libraries.
 *
 * Same pieces as Muhammad AI, same pinned versions, all loaded on demand:
 *   Python    Pyodide 314.0.8 in a module worker (killed on timeout)
 *   JS        a sandboxed iframe
 *   Code      highlight.js 11.9.0
 *   Diagrams  Mermaid 12.4.1
 *   Maths     KaTeX 0.16.11
 *   PDFs      pdf.js 3.11.174
 *
 * Nothing runs on a server and nothing costs money. Code runs in a worker or a
 * sandboxed iframe, so a snippet cannot touch this page or read the API key it
 * keeps in localStorage. Libraries load only when a reply actually needs them.
 *
 * Exposes window.MoRunner:
 *   renderBlock(lang, escapedCode)  html for one fenced code block
 *   run(button) / stop()            start or stop the block's code
 *   enhance()                       highlight + maths + restore, call after render
 *   restore()                       repaint saved output
 *   pdfText(file)                   Promise<string>, text of a PDF file
 */
(function () {
  'use strict';

  var PYODIDE_VERSION = '314.0.8';
  var PYODIDE_BASE = 'https://cdn.jsdelivr.net/pyodide/v' + PYODIDE_VERSION + '/full/';
  var HIGHLIGHT_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js';
  var MERMAID_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/mermaid/12.4.1/mermaid.min.js';
  var KATEX_CSS = 'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css';
  var KATEX_SRC = 'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js';
  var PDFJS_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
  var PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  var JS_TIMEOUT_MS = 8000;
  var PY_LOAD_TIMEOUT_MS = 90000;
  var PY_EXEC_TIMEOUT_MS = 15000;

  var LANGS = {
    python: 'python', py: 'python', python3: 'python',
    js: 'js', javascript: 'js', node: 'js', nodejs: 'js', mjs: 'js'
  };

  var results = Object.create(null);
  var queue = [];
  var active = null;
  var seq = 0;
  var pyw = null;

  /* ── helpers ─────────────────────────────────────────────────────────── */

  var loading = Object.create(null);
  function loadScript(src) {
    if (loading[src]) return loading[src];
    loading[src] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
    return loading[src];
  }

  function hash(code) {
    var h = 5381;
    for (var i = 0; i < code.length; i++) h = ((h * 33) ^ code.charCodeAt(i)) >>> 0;
    return h.toString(36) + '_' + code.length;
  }

  function langKind(raw) {
    var l = String(raw || '').toLowerCase().replace(/^language-/, '').trim();
    return LANGS[l] || '';
  }

  function renderBlock(lang, escapedCode) {
    var label = String(lang || '').toLowerCase().replace(/^language-/, '').trim() || 'code';
    var kind = langKind(label);
    var head = '<div class="code-head"><span class="code-lang">' + label + '</span>' +
      (kind ? '<button type="button" class="code-run" data-action="runCode">\u25B6 Run</button>' : '') +
      '</div>';
    return '<div class="code-block" data-code-kind="' + kind + '" data-lang="' + label + '">' + head +
      '<pre><code>' + escapedCode + '</code></pre><div class="code-out" hidden></div></div>';
  }

  function codeOf(block) {
    var el = block && block.querySelector('pre code');
    return el ? el.textContent : '';
  }

  function findBlock(key) {
    var blocks = document.querySelectorAll('.code-block');
    for (var i = 0; i < blocks.length; i++) {
      if (hash(codeOf(blocks[i])) === key) return blocks[i];
    }
    return null;
  }

  function sig(r) {
    return [r.state, r.status || '', (r.text || '').length, (r.error || '').length].join('|');
  }

  function paint(block, r) {
    if (!block) return;
    var out = block.querySelector('.code-out');
    if (!out) return;
    var s = sig(r);
    if (out.getAttribute('data-sig') === s) return;
    out.setAttribute('data-sig', s);
    out.hidden = false;
    out.innerHTML = '';
    var text = r.text || '';
    var err = r.error || '';
    if (text) {
      var t = document.createElement('div');
      t.className = 'code-out-text';
      t.textContent = text;
      out.appendChild(t);
    }
    if (err) {
      var e = document.createElement('div');
      e.className = 'code-out-err';
      e.textContent = err;
      out.appendChild(e);
    }
    if (!text && !err) {
      var d = document.createElement('div');
      d.className = 'code-out-text code-out-dim';
      d.textContent = r.status || '(no output)';
      out.appendChild(d);
    }
    var btn = block.querySelector('.code-run');
    if (btn) {
      var running = r.state === 'running';
      btn.textContent = running ? '\u25A0 Stop' : '\u25B6 Run';
      btn.setAttribute('data-action', running ? 'stopCode' : 'runCode');
      btn.classList.toggle('running', running);
    }
  }

  function setResult(job, patch) {
    var r = results[job.key] || { state: 'running', status: '', text: '', error: '' };
    for (var k in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) r[k] = patch[k];
    }
    results[job.key] = r;
    if (!job.block || !document.contains(job.block)) job.block = findBlock(job.key);
    paint(job.block, r);
    return r;
  }

  function finish(job, patch) {
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    if (job.frame && job.frame.parentNode) job.frame.parentNode.removeChild(job.frame);
    job.frame = null;
    setResult(job, Object.assign({ state: 'done', status: '' }, patch || {}));
    if (active === job) active = null;
    pump();
  }

  function run(btn) {
    var block = btn.closest('.code-block');
    if (!block) return;
    var kind = block.getAttribute('data-code-kind');
    var code = codeOf(block);
    if (!kind || !code) return;
    var key = hash(code);
    var prev = results[key];
    if (prev && prev.state === 'running') return;
    var job = { key: key, kind: kind, code: code, block: block, id: 'moairun' + (++seq), frame: null, timer: null };
    results[key] = { state: 'running', status: 'Running\u2026', text: '', error: '' };
    paint(block, results[key]);
    queue.push(job);
    pump();
  }

  function pump() {
    if (active) return;
    var job = queue.shift();
    if (!job) return;
    active = job;
    if (job.kind === 'python') startPython(job);
    else startJs(job);
  }

  function stop() {
    var job = active;
    if (!job) return;
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    if (job.frame && job.frame.parentNode) job.frame.parentNode.removeChild(job.frame);
    job.frame = null;
    if (job.kind === 'python') pyKill();
    active = null;
    setResult(job, { state: 'done', status: '', error: 'Stopped.' });
    pump();
  }

  /* ── JavaScript: one throwaway sandboxed iframe per run ──────────────── */

  function startJs(job) {
    var frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:absolute;width:0;height:0;border:0;left:-9999px;top:0;';
    var id = JSON.stringify(job.id);
    var code = String(job.code).replace(/<\/script/gi, '<\\/script');
    frame.srcdoc = '<!doctype html><html><head><meta charset="utf-8"></head><body><script>' +
      'var __done=false,__out=[],__err=[];' +
      'function __send(out,err){if(__done)return;__done=true;parent.postMessage({moaiJs:1,id:' + id + ',out:out,err:err},"*");}' +
      'function __fmt(v){try{if(typeof v==="string")return v;if(v instanceof Error)return v.stack||String(v);if(typeof v==="undefined")return "undefined";if(typeof v==="function")return String(v);if(typeof v==="object"&&v!==null)return JSON.stringify(v);}catch(e){}return String(v);}' +
      'window.onerror=function(m,s,l,c,e){__send(__out.join("\\n"),(e&&(e.stack||e.message))||m||"Error");return true;};' +
      'console.log=function(){__out.push(Array.prototype.map.call(arguments,__fmt).join(" "));};' +
      'console.info=console.log;console.debug=console.log;console.warn=console.log;' +
      'console.error=function(){__err.push(Array.prototype.map.call(arguments,__fmt).join(" "));};' +
      '<\/script><script>' +
      'try{' + code + '\n}catch(e){__send(__out.join("\\n"),(e&&(e.stack||e.message))||String(e));}' +
      'if(!__done)__send(__out.join("\\n"),__err.join("\\n"));' +
      '<\/script></body></html>';
    document.body.appendChild(frame);
    job.frame = frame;
    job.timer = setTimeout(function () {
      if (active !== job) return;
      finish(job, { error: 'Timed out after ' + (JS_TIMEOUT_MS / 1000) + 's. The code may be stuck in a loop, or a syntax error stopped it before it ran.' });
    }, JS_TIMEOUT_MS);
  }

  /* ── Python: Pyodide in a module worker, exactly like Muhammad AI ────── */

  var PY_WORKER_SRC = [
    "import {loadPyodide} from '" + PYODIDE_BASE + "pyodide.mjs';",
    'let py = null;',
    'function clean(x) {',
    "  const raw = String((x && x.message) || x || '');",
    "  const lines = raw.trim().split('\\n');",
    '  const last = (lines[lines.length - 1] || "").trim();',
    '  let line = null;',
    '  const ms = raw.match(/File "<exec>", line (\\d+)/g);',
    '  if (ms && ms.length) { const q = ms[ms.length - 1].match(/line (\\d+)/); if (q) line = parseInt(q[1], 10); }',
    "  let type = ''; let msg = last;",
    "  const i = last.indexOf(':');",
    "  if (i > 0) { type = last.slice(0, i).trim(); msg = last.slice(i + 1).trim(); }",
    "  if (!type && x && x.type) type = String(x.type);",
    "  if (!type) type = 'Error';",
    '  return { type: type, msg: msg, line: line };',
    '}',
    'self.onmessage = async (e) => {',
    '  const m = e.data;',
    '  try {',
    '    if (!py) {',
    "      self.postMessage({ id: m.id, phase: 'load' });",
    '      py = await loadPyodide({ indexURL: ' + JSON.stringify(PYODIDE_BASE) + ' });',
    '    }',
    "    self.postMessage({ id: m.id, phase: 'run' });",
    "    let out = '';",
    "    py.setStdout({ batched: (s) => { out += s + '\\n'; } });",
    "    py.setStderr({ batched: (s) => { out += s + '\\n'; } });",
    '    let err = null;',
    '    try { await py.runPythonAsync(m.code); } catch (x) { err = clean(x); }',
    '    self.postMessage({ id: m.id, ok: true, out: out, err: err });',
    '  } catch (x) {',
    "    self.postMessage({ id: m.id, fatal: String((x && x.message) || x) });",
    '  }',
    '};'
  ].join('\n');

  function pyWorker() {
    if (pyw) return pyw;
    var url = URL.createObjectURL(new Blob([PY_WORKER_SRC], { type: 'text/javascript' }));
    pyw = { w: new Worker(url, { type: 'module' }), id: 0, ready: false };
    return pyw;
  }

  function pyKill() {
    if (pyw) { try { pyw.w.terminate(); } catch (e) {} }
    pyw = null;
  }

  function startPython(job) {
    if (/\binput\s*\(/.test(job.code)) {
      finish(job, { error: 'This code asks for keyboard input (input()), which the in-browser runner cannot supply. Put the value directly in the code and run it again.' });
      return;
    }
    var p = pyWorker();
    var id = ++p.id;
    var settled = false;
    var loadTimer = null;
    var execTimer = null;

    var onMsg = function (e) {
      var d = e.data || {};
      if (d.id !== id || settled) return;
      if (d.phase === 'load') {
        setResult(job, { state: 'running', status: 'Loading Python (first run only, about 10 MB)\u2026' });
        return;
      }
      if (d.phase === 'run') {
        p.ready = true;
        if (loadTimer) clearTimeout(loadTimer);
        loadTimer = null;
        setResult(job, { state: 'running', status: 'Running\u2026' });
        execTimer = setTimeout(function () {
          if (settled) return;
          settled = true;
          pyKill();
          try { p.w.removeEventListener('message', onMsg); } catch (err) {}
          finish(job, { error: 'Stopped after ' + Math.round(PY_EXEC_TIMEOUT_MS / 1000) + 's. The code looks stuck in a loop (while True?) or is doing very heavy work.' });
        }, PY_EXEC_TIMEOUT_MS);
        return;
      }
      settled = true;
      if (loadTimer) clearTimeout(loadTimer);
      if (execTimer) clearTimeout(execTimer);
      try { p.w.removeEventListener('message', onMsg); } catch (err) {}
      if (d.fatal) {
        pyKill();
        finish(job, { error: 'The Python engine did not start (' + d.fatal + '). Check the connection and try again.' });
        return;
      }
      var errText = '';
      if (d.err) {
        errText = (d.err.type || 'Error') + (d.err.msg ? ': ' + d.err.msg : '');
        if (d.err.line) errText += ' (line ' + d.err.line + ')';
      }
      finish(job, { text: d.out || '', error: errText });
    };

    p.w.addEventListener('message', onMsg);
    p.w.onerror = function (e) {
      if (settled) return;
      settled = true;
      pyKill();
      finish(job, { error: 'The Python engine failed: ' + ((e && e.message) || 'worker error') });
    };
    setResult(job, { state: 'running', status: p.ready ? 'Running\u2026' : 'Starting Python\u2026', text: '', error: '' });
    try {
      p.w.postMessage({ id: id, code: job.code });
    } catch (err) {
      settled = true;
      finish(job, { error: 'Could not send the code to the Python engine.' });
      return;
    }
    loadTimer = setTimeout(function () {
      if (settled) return;
      settled = true;
      pyKill();
      finish(job, { error: 'Python took more than ' + Math.round(PY_LOAD_TIMEOUT_MS / 1000) + 's to load. Check the connection and try again.' });
    }, PY_LOAD_TIMEOUT_MS);
  }

  window.addEventListener('message', function (e) {
    var d = e.data || {};
    var job = active;
    if (!job) return;
    if (d.moaiJs && d.id === job.id && e.source === (job.frame && job.frame.contentWindow)) {
      finish(job, { text: d.out || '', error: d.err || '' });
    }
  });

  /* ── highlight.js (11.9.0) ───────────────────────────────────────────── */

  function applyHighlight() {
    var pending = document.querySelectorAll('.code-block pre code:not([data-hl])');
    if (!pending.length) return;
    if (window.hljs) { highlightAll(pending); return; }
    loadScript(HIGHLIGHT_SRC).then(function () {
      highlightAll(document.querySelectorAll('.code-block pre code:not([data-hl])'));
    }).catch(function () {
      Array.prototype.forEach.call(pending, function (el) { el.setAttribute('data-hl', '1'); });
    });
  }

  function highlightAll(els) {
    Array.prototype.forEach.call(els, function (el) {
      el.setAttribute('data-hl', '1');
      var block = el.closest('.code-block');
      var lang = block ? (block.getAttribute('data-lang') || '').toLowerCase() : '';
      try {
        if (lang && window.hljs.getLanguage(lang)) {
          el.innerHTML = window.hljs.highlight(el.textContent, { language: lang, ignoreIllegals: true }).value;
        } else {
          el.innerHTML = window.hljs.highlightAuto(el.textContent).value;
        }
      } catch (e) { /* keep the plain text */ }
    });
  }

  /* ── KaTeX (0.16.11) ─────────────────────────────────────────────────── */

  var katexPromise = null;
  function loadKatex() {
    if (katexPromise) return katexPromise;
    katexPromise = new Promise(function (resolve) {
      try {
        if (!document.getElementById('katex-css')) {
          var link = document.createElement('link');
          link.id = 'katex-css';
          link.rel = 'stylesheet';
          link.href = KATEX_CSS;
          document.head.appendChild(link);
        }
      } catch (e) {}
      loadScript(KATEX_SRC).then(function () { resolve(window.katex || null); }).catch(function () { resolve(null); });
    });
    return katexPromise;
  }

  function renderMath() {
    var pending = document.querySelectorAll('.mx[data-tex]:not([data-kx])');
    if (!pending.length) return;
    Array.prototype.forEach.call(pending, function (el) { el.setAttribute('data-kx', 'pending'); });
    loadKatex().then(function (k) {
      Array.prototype.forEach.call(pending, function (el) {
        var tex = el.getAttribute('data-tex') || '';
        if (!k) { el.setAttribute('data-kx', '1'); el.textContent = tex; return; }
        try {
          k.render(tex, el, { throwOnError: true, displayMode: el.hasAttribute('data-dm') });
          el.setAttribute('data-kx', '1');
        } catch (e) {
          el.setAttribute('data-kx', '1');
          el.setAttribute('data-kxerr', '1');
          el.textContent = tex;
        }
      });
    });
  }

  /* ── Mermaid (12.4.1) ────────────────────────────────────────────────── */

  var mermaidPromise = null;
  function loadMermaid() {
    if (mermaidPromise) return mermaidPromise;
    mermaidPromise = loadScript(MERMAID_SRC).then(function () {
      if (!window.mermaid) return null;
      try {
        window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'dark', fontFamily: 'inherit' });
      } catch (e) {}
      return window.mermaid;
    }).catch(function () { return null; });
    return mermaidPromise;
  }

  function renderDiagrams() {
    var blocks = document.querySelectorAll('.code-block[data-lang="mermaid"]:not([data-mm])');
    if (!blocks.length) return;
    loadMermaid().then(function (mm) {
      if (!mm) return;
      Array.prototype.forEach.call(blocks, function (block) {
        if (block.getAttribute('data-mm')) return;
        block.setAttribute('data-mm', '1');
        var src = codeOf(block);
        var id = 'moaimm' + Math.random().toString(36).slice(2);
        mm.render(id, src).then(function (res) {
          var box = document.createElement('div');
          box.className = 'mermaid-box';
          box.innerHTML = res.svg;
          var svg = box.querySelector('svg');
          if (svg) {
            svg.removeAttribute('height');
            svg.style.maxWidth = '100%';
            svg.style.height = 'auto';
          }
          var toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'code-toggle';
          toggle.textContent = 'Show code';
          block.classList.add('code-collapsed');
          toggle.addEventListener('click', function () {
            block.classList.toggle('code-collapsed');
            toggle.textContent = block.classList.contains('code-collapsed') ? 'Show code' : 'Hide code';
          });
          if (block.parentNode) {
            block.parentNode.insertBefore(box, block);
            block.parentNode.insertBefore(toggle, block);
          }
        }).catch(function () {
          block.removeAttribute('data-mm');
          var stray = document.getElementById(id);
          if (stray && stray.parentNode) stray.parentNode.removeChild(stray);
        });
      });
    });
  }

  /* ── pdf.js (3.11.174) ───────────────────────────────────────────────── */

  function pdfText(file) {
    var ready = window.pdfjsLib ? Promise.resolve() : loadScript(PDFJS_SRC).then(function () {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    });
    return ready.then(function () {
      return file.arrayBuffer();
    }).then(function (buf) {
      return window.pdfjsLib.getDocument({ data: buf }).promise;
    }).then(function (doc) {
      var pages = Math.min(doc.numPages, 120);
      var out = '';
      var chain = Promise.resolve();
      for (var i = 1; i <= pages && out.length < 90000; i++) {
        (function (n) {
          chain = chain.then(function () {
            if (out.length >= 90000) return null;
            return doc.getPage(n).then(function (page) { return page.getTextContent(); }).then(function (c) {
              out += '\n[page ' + n + ']\n' + c.items.map(function (x) { return x.str; }).join(' ');
            });
          });
        })(i);
      }
      return chain.then(function () {
        var text = out.slice(0, 90000);
        if (doc.numPages > pages) text += '\n[Only the first ' + pages + ' pages were read]';
        return text;
      });
    });
  }

  /* ── restore + enhance ───────────────────────────────────────────────── */

  function restore() {
    var keys = Object.keys(results);
    if (!keys.length) return;
    var blocks = document.querySelectorAll('.code-block');
    for (var i = 0; i < blocks.length; i++) {
      var key = hash(codeOf(blocks[i]));
      if (results[key]) paint(blocks[i], results[key]);
    }
  }

  function enhance() {
    applyHighlight();
    renderMath();
    restore();
  }

  var fastTimer = null;
  var slowTimer = null;
  function schedule() {
    clearTimeout(fastTimer);
    clearTimeout(slowTimer);
    fastTimer = setTimeout(enhance, 150);
    slowTimer = setTimeout(renderDiagrams, 900);
  }

  try {
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', schedule);
  else schedule();

  window.MoRunner = {
    renderBlock: renderBlock,
    run: run,
    stop: stop,
    restore: restore,
    enhance: enhance,
    pdfText: pdfText
  };
})();
