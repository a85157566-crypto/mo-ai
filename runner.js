/* Mo AI — in-browser code runner.
 *
 * Python runs on Pyodide (WebAssembly), downloaded from jsDelivr the first time
 * someone clicks Run. JavaScript runs in a sandboxed iframe. Nothing runs on a
 * server, nothing costs money, and the code never touches this page: both
 * sandboxes are opaque-origin iframes, so a snippet cannot read the API key
 * this app keeps in localStorage.
 *
 * Exposes window.MoRunner:
 *   renderBlock(lang, escapedCode) -> html for one code block
 *   run(button)                    -> run the block that owns the button
 *   stop()                         -> stop the run in progress
 *   restore()                      -> repaint saved outputs after a re-render
 */
(function () {
  'use strict';

  var PY_VERSION = '0.29.5';
  var PY_BASE = 'https://cdn.jsdelivr.net/pyodide/v' + PY_VERSION + '/full/';

  var JS_TIMEOUT_MS = 8000;
  var PY_TIMEOUT_MS = 45000;

  var LANGS = {
    python: 'python', py: 'python', python3: 'python',
    js: 'js', javascript: 'js', node: 'js', nodejs: 'js', mjs: 'js'
  };

  var results = Object.create(null);
  var queue = [];
  var active = null;
  var seq = 0;
  var py = { frame: null, ready: false, waiting: null };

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
    var kind = langKind(lang);
    var label = String(lang || '').toLowerCase().replace(/^language-/, '').trim() || 'code';
    var head = '<div class="code-head"><span class="code-lang">' + label + '</span>' +
      (kind ? '<button type="button" class="code-run" data-action="runCode">\u25B6 Run</button>' : '') +
      '</div>';
    return '<div class="code-block" data-code-kind="' + kind + '">' + head +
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

  function paint(block, r) {
    if (!block) return;
    var out = block.querySelector('.code-out');
    if (!out) return;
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
      var s = document.createElement('div');
      s.className = 'code-out-text code-out-dim';
      s.textContent = r.status || '(no output)';
      out.appendChild(s);
    }
    var btn = block.querySelector('.code-run');
    if (btn) {
      var running = r.state === 'running';
      btn.textContent = running ? '\u25A0 Stop' : '\u25B6 Run';
      btn.setAttribute('data-action', running ? 'stopCode' : 'runCode');
      btn.classList.toggle('running', running);
    }
  }

  function setResult(run, patch) {
    var r = results[run.key] || { state: 'running', status: '', text: '', error: '' };
    for (var k in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) r[k] = patch[k];
    }
    results[run.key] = r;
    if (!run.block || !document.contains(run.block)) run.block = findBlock(run.key);
    paint(run.block, r);
    return r;
  }

  function finish(run) {
    if (run.timer) clearTimeout(run.timer);
    run.timer = null;
    if (run.frame && run.frame.parentNode) run.frame.parentNode.removeChild(run.frame);
    run.frame = null;
    if (active === run) active = null;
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
    var job = {
      key: key, kind: kind, code: code, block: block,
      id: 'moairun' + (++seq), frame: null, timer: null
    };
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
    if (job.kind === 'python' && py.frame && py.frame.parentNode) {
      py.frame.parentNode.removeChild(py.frame);
    }
    if (job.kind === 'python') {
      py.frame = null;
      py.ready = false;
      py.waiting = null;
    }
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
      setResult(job, { state: 'done', status: '', error: 'Timed out after ' + (JS_TIMEOUT_MS / 1000) + 's. The code may be stuck in a loop, or it has a syntax error that stopped it before it ran.' });
      finish(job);
    }, JS_TIMEOUT_MS);
  }

  /* ── Python: one long-lived sandboxed iframe, Pyodide loaded once ────── */

  var HARNESS = '<!doctype html><html><head><meta charset="utf-8"></head><body><script>' +
    'var pyodide=null,cur=null;' +
    'function send(o){o.moaiPy=1;parent.postMessage(o,"*");}' +
    'window.addEventListener("message",function(e){var d=e.data||{};if(d.moaiPyRun!==1)return;go(d);});' +
    'async function go(d){' +
    'cur=d.id;' +
    'try{' +
    'if(!pyodide){' +
    'send({kind:"status",id:d.id,text:"Loading Python 3 (first run only, about 10 MB)\u2026"});' +
    'await new Promise(function(res,rej){var s=document.createElement("script");s.src="' + PY_BASE + 'pyodide.js";s.onload=res;s.onerror=function(){rej(new Error("Could not download Pyodide from cdn.jsdelivr.net \u2014 check the connection and try again."));};document.head.appendChild(s);});' +
    'pyodide=await loadPyodide({indexURL:"' + PY_BASE + '"});' +
    'pyodide.setStdout({batched:function(t){send({kind:"out",id:cur,text:t+"\\n"});}});' +
    'pyodide.setStderr({batched:function(t){send({kind:"err",id:cur,text:t+"\\n"});}});' +
    '}' +
    'send({kind:"status",id:d.id,text:"Running\u2026"});' +
    'var res=await pyodide.runPythonAsync(d.code);' +
    'if(res!==undefined&&res!==null){send({kind:"out",id:cur,text:String(res)+"\\n"});}' +
    'send({kind:"done",id:cur});' +
    '}catch(err){send({kind:"err",id:cur,text:(err&&(err.message||err.toString()))||"Error"});send({kind:"done",id:cur,failed:1});}' +
    '}' +
    'send({kind:"ready"});' +
    '<\/script></body></html>';

  function pyFrame() {
    if (py.frame && py.frame.parentNode) return py.frame;
    var f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-scripts');
    f.setAttribute('aria-hidden', 'true');
    f.style.cssText = 'position:absolute;width:0;height:0;border:0;left:-9999px;top:0;';
    document.body.appendChild(f);
    f.srcdoc = HARNESS;
    py.frame = f;
    py.ready = false;
    return f;
  }

  function startPython(job) {
    var f = pyFrame();
    setResult(job, { state: 'running', status: py.ready ? 'Running\u2026' : 'Starting the Python sandbox\u2026', text: '', error: '' });
    var post = function () {
      try {
        f.contentWindow.postMessage({ moaiPyRun: 1, id: job.id, code: job.code }, '*');
      } catch (e) {
        setResult(job, { state: 'done', status: '', error: 'Could not start the Python sandbox. Reload the page and try again.' });
        finish(job);
      }
    };
    if (py.ready) {
      post();
    } else {
      // The harness announces itself with {kind:'ready'} once its listener is
      // installed; the message handler below calls this then. If that message
      // is somehow missed, post anyway after a few seconds.
      py.waiting = post;
      setTimeout(function () {
        if (py.waiting === post) {
          py.waiting = null;
          post();
        }
      }, 6000);
    }
    job.timer = setTimeout(function () {
      if (active !== job) return;
      setResult(job, { state: 'done', status: '', error: 'Timed out after ' + Math.round(PY_TIMEOUT_MS / 1000) + 's.' });
      stop();
    }, PY_TIMEOUT_MS);
  }

  window.addEventListener('message', function (e) {
    var d = e.data || {};
    var job = active;
    if (!job) return;
    if (d.moaiJs && d.id === job.id && e.source === (job.frame && job.frame.contentWindow)) {
      setResult(job, { state: 'done', status: '', text: d.out || '', error: d.err || '' });
      finish(job);
      return;
    }
    if (d.moaiPy && e.source === (py.frame && py.frame.contentWindow)) {
      if (d.kind === 'ready') {
        py.ready = true;
        var waiting = py.waiting;
        py.waiting = null;
        if (waiting) waiting();
        return;
      }
      if (d.id !== job.id || job.kind !== 'python') return;
      var r = results[job.key] || { state: 'running', status: '', text: '', error: '' };
      if (d.kind === 'status') {
        r.status = d.text || '';
        results[job.key] = r;
        paint(job.block, r);
      } else if (d.kind === 'out') {
        r.text = (r.text || '') + (d.text || '');
        r.status = '';
        results[job.key] = r;
        paint(job.block, r);
      } else if (d.kind === 'err') {
        r.error = (r.error || '') + (d.text || '');
        r.status = '';
        results[job.key] = r;
        paint(job.block, r);
      } else if (d.kind === 'done') {
        setResult(job, { state: 'done', status: '', error: r.error || (d.failed ? 'The code failed.' : '') });
        finish(job);
      }
    }
  });

  /* ── Restore outputs after the message list re-renders ──────────────── */

  function restore() {
    var keys = Object.keys(results);
    if (!keys.length) return;
    var blocks = document.querySelectorAll('.code-block');
    for (var i = 0; i < blocks.length; i++) {
      var key = hash(codeOf(blocks[i]));
      if (results[key]) paint(blocks[i], results[key]);
    }
  }

  window.MoRunner = {
    renderBlock: renderBlock,
    run: run,
    stop: stop,
    restore: restore
  };
})();
