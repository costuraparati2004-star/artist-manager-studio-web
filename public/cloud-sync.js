/* Artist Manager Studio — sincronización con la base de datos de Netlify.
   La app sigue guardando en este dispositivo (funciona sin conexión) y copia cada cambio a la nube.
   Si no hay servidor (por ejemplo, abierta desde un archivo), sigue funcionando solo en local. */
(function () {
  'use strict';
  var STORES = ['commissions', 'clients', 'payments', 'files', 'paymentAudit', 'expenses', 'revisions', 'adoptables', 'personalNotes', 'personalTemplates'];
  var META_KEY = 'AMS_SYNC_META', PASS_KEY = 'AMS_SYNC_PASS', SET_KEY = 'settings/main', CHUNK = 3 * 1024 * 1024, BIG = 300000;
  var meta; try { meta = JSON.parse(localStorage.getItem(META_KEY) || '{}'); } catch (e) { meta = {}; }
  meta.v = meta.v || {}; meta.dirty = meta.dirty || {}; meta.sig = meta.sig || {};
  var enabled = false, flushing = false, timer = null, badge = null;
  var save = function () { try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch (e) {} };

  /* ---------- Indicador de estado ---------- */
  function say(text, kind) {
    if (!badge) {
      badge = document.createElement('div');
      badge.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:9998;padding:6px 11px;border-radius:999px;font:12px system-ui,sans-serif;background:rgba(20,22,30,.92);color:#dfe3ee;border:1px solid rgba(255,255,255,.14);pointer-events:none';
      document.body.appendChild(badge);
    }
    badge.textContent = text;
    badge.style.color = kind === 'err' ? '#ff9b9b' : kind === 'ok' ? '#9be7b0' : '#dfe3ee';
  }
  function overlay(text) {
    var o = document.getElementById('amsCloudOverlay');
    if (!text) { if (o) o.remove(); return; }
    if (!o) {
      o = document.createElement('div'); o.id = 'amsCloudOverlay';
      o.style.cssText = 'position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:rgba(11,13,18,.94);color:#e8ebf3;font:15px system-ui,sans-serif;text-align:center;padding:24px';
      document.body.appendChild(o);
    }
    o.textContent = text;
  }
  function askPassword(msg) {
    return new Promise(function (resolve) {
      var o = document.createElement('div'); o.id = 'amsPw';
      o.style.cssText = 'position:fixed;inset:0;z-index:10000;display:grid;place-items:center;background:rgba(11,13,18,.96);font:15px system-ui,sans-serif;color:#e8ebf3';
      o.innerHTML = '<div style="display:flex;flex-direction:column;gap:12px;width:min(340px,86vw)"><strong style="font-size:18px">Artist Manager Studio</strong>' +
        '<span id="amsPwMsg" style="opacity:.8">' + (msg || 'Escribe tu contraseña para abrir tu base de datos.') + '</span>' +
        '<input type="password" autocomplete="current-password" required style="padding:11px;border-radius:10px;border:1px solid #3a4052;background:#161a24;color:#fff;font-size:15px">' +
        '<button type="button" id="amsPwGo" style="padding:11px;border:0;border-radius:10px;background:#7c6cff;color:#fff;font-size:15px;cursor:pointer">Entrar</button>' +
        '<button type="button" id="amsPwSkip" style="padding:8px;border:0;background:none;color:#9aa3b8;cursor:pointer">Usar solo en este dispositivo</button></div>';
      document.body.appendChild(o);
      var i = o.querySelector('input'); i.focus();
      var go = function () { if (!i.value) return; o.remove(); resolve(i.value); };
      o.querySelector('#amsPwGo').addEventListener('click', go);
      i.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
      o.querySelector('#amsPwSkip').addEventListener('click', function () { o.remove(); resolve(null); });
    });
  }

  /* ---------- Llamadas a la API ---------- */
  async function api(op, params, init) {
    for (var tries = 0; tries < 4; tries++) {
      var q = new URLSearchParams(Object.assign({ op: op }, params || {}));
      var r;
      try {
        r = await fetch('/api/sync?' + q, Object.assign({}, init, { headers: Object.assign({ 'x-ams-key': localStorage.getItem(PASS_KEY) || '' }, (init && init.headers) || {}) }));
      } catch (e) { var err = new Error('offline'); err.offline = true; throw err; }
      if (r.status === 401) {
        var pw = await askPassword(tries ? 'Contraseña incorrecta. Inténtalo de nuevo.' : '');
        if (pw === null) { var e2 = new Error('skip'); e2.skip = true; throw e2; }
        localStorage.setItem(PASS_KEY, pw); continue;
      }
      if (r.status === 404 && op === 'ping') { var e3 = new Error('nobackend'); e3.nobackend = true; throw e3; }
      if (r.status === 503) { var j = await r.json().catch(function () { return {}; }); var e4 = new Error(j.message || 'Servidor sin configurar'); e4.config = true; throw e4; }
      if (!r.ok && r.status !== 404) { var e5 = new Error('HTTP ' + r.status); throw e5; }
      return r;
    }
    throw new Error('auth');
  }
  var apiJson = async function (op, p, i) { return (await api(op, p, i)).json(); };

  /* ---------- Acceso directo a IndexedDB de la app ---------- */
  var rawGet = function (s, id) { return new Promise(function (res, rej) { var r = db.transaction(s).objectStore(s).get(id); r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; }); };
  var rawAll = function (s) { return new Promise(function (res, rej) { var r = db.transaction(s).objectStore(s).getAllKeys(); r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; }); };
  var rawPut = function (s, v) { return new Promise(function (res, rej) { var r = db.transaction(s, 'readwrite').objectStore(s).put(v); r.onsuccess = function () { res(); }; r.onerror = function () { rej(r.error); }; }); };
  var rawDel = function (s, id) { return new Promise(function (res, rej) { var r = db.transaction(s, 'readwrite').objectStore(s).delete(id); r.onsuccess = function () { res(); }; r.onerror = function () { rej(r.error); }; }); };

  /* ---------- Archivos grandes: se suben/bajan por trozos ---------- */
  async function upload(base, data) {
    var total = Math.max(1, Math.ceil(data.size / CHUNK));
    for (var n = 0; n < total; n++) {
      await api('blob', { k: base, n: n }, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: data.slice(n * CHUNK, (n + 1) * CHUNK) });
    }
    return total;
  }
  async function download(base, total, type) {
    var parts = [];
    for (var n = 0; n < total; n++) {
      var r = await api('blob', { k: base, n: n }); if (r.status === 404) throw new Error('Falta un trozo del archivo en la nube');
      parts.push(await r.arrayBuffer());
    }
    return new Blob(parts, { type: type || '' });
  }

  /* ---------- Subir un registro ---------- */
  async function pushRecord(k) {
    var i = k.indexOf('/'), store = k.slice(0, i), id = k.slice(i + 1), body, rec;
    if (k === SET_KEY) body = localStorage.getItem(SETTINGS_KEY) || '{}';
    else {
      rec = await rawGet(store, id);
      if (!rec) { await apiJson('del', { k: k }, { method: 'DELETE' }); delete meta.v[k]; return; }
      var out = {};
      for (var f in rec) {
        var val = rec[f], isBlob = val instanceof Blob, isBig = typeof val === 'string' && val.length > BIG;
        if (!isBlob && !isBig) { out[f] = val; continue; }
        var data = isBlob ? val : new Blob([val]);
        var base = k + '|' + f, sig = (isBlob ? 'b' : 's') + data.size + ':' + (data.type || '') + ':' + (val.lastModified || '');
        var chunks = Math.max(1, Math.ceil(data.size / CHUNK));
        if (meta.sig[base] !== sig) { chunks = await upload(base, data); meta.sig[base] = sig; save(); }
        out[f] = { __ams: isBlob ? 'blob' : 'str', size: data.size, type: data.type || '', chunks: chunks, name: val.name || null, lastModified: val.lastModified || null };
      }
      body = JSON.stringify(out);
    }
    var res = await apiJson('put', { k: k }, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: body });
    meta.v[k] = res.v;
  }

  async function flush() {
    if (!enabled || flushing) return; flushing = true;
    try {
      var keys = Object.keys(meta.dirty), done = 0;
      for (var n = 0; n < keys.length; n++) {
        var k = keys[n], op = meta.dirty[k];
        say('☁ Guardando en la nube… (' + (n + 1) + '/' + keys.length + ')');
        if (op === 'del') { await apiJson('del', { k: k }, { method: 'DELETE' }); delete meta.v[k]; }
        else await pushRecord(k);
        if (meta.dirty[k] === op) delete meta.dirty[k]; save(); done++;
      }
      say('☁ Sincronizado', 'ok');
    } catch (e) {
      if (e.offline) say('☁ Sin conexión: tus cambios están guardados aquí y se subirán después');
      else if (e.skip) { enabled = false; say('Solo en este dispositivo'); }
      else { say('☁ Error al sincronizar: ' + e.message, 'err'); console.error(e); }
      clearTimeout(timer); timer = setTimeout(flush, 60000);
    } finally { flushing = false; }
  }
  function mark(k, op) { meta.dirty[k] = op; save(); if (!enabled) return; clearTimeout(timer); timer = setTimeout(flush, 1500); }

  /* ---------- Bajar datos de la nube (al abrir la app) ---------- */
  async function pull() {
    var list = (await apiJson('list')).items, remote = {};
    list.forEach(function (x) { remote[x.k] = x.v; });
    if (!meta.init) {                       // primera vez en este dispositivo: lo local se sube
      for (var s = 0; s < STORES.length; s++) (await rawAll(STORES[s])).forEach(function (id) { if (!(STORES[s] + '/' + id in meta.v)) meta.dirty[STORES[s] + '/' + id] = 'put'; });
      if (localStorage.getItem(SETTINGS_KEY) && !remote[SET_KEY]) meta.dirty[SET_KEY] = 'put';
      meta.init = Date.now(); save();
    }
    var todo = Object.keys(remote).filter(function (k) { return !meta.dirty[k] && meta.v[k] !== remote[k]; });
    for (var n = 0; n < todo.length; n++) {
      var k = todo[n]; overlay('Sincronizando con la nube… ' + (n + 1) + ' de ' + todo.length);
      var r = await api('get', { k: k }); if (r.status === 404) continue;
      var j = await r.json();
      if (k === SET_KEY) { localStorage.setItem(SETTINGS_KEY, j.data); loadSettings(); meta.v[k] = j.v; continue; }
      var rec = JSON.parse(j.data), i = k.indexOf('/'), store = k.slice(0, i);
      for (var f in rec) {
        var m = rec[f]; if (!m || !m.__ams) continue;
        var b = await download(k + '|' + f, m.chunks, m.type);
        rec[f] = m.__ams === 'str' ? await b.text() : (m.name ? new File([b], m.name, { type: m.type, lastModified: m.lastModified || Date.now() }) : b);
        meta.sig[k + '|' + f] = (m.__ams === 'blob' ? 'b' : 's') + m.size + ':' + (m.type || '') + ':' + (m.lastModified || '');
      }
      await rawPut(store, rec); meta.v[k] = j.v; save();
    }
    for (var key in meta.v) if (!(key in remote) && !meta.dirty[key] && key !== SET_KEY) {  // borrado en otro dispositivo
      var ix = key.indexOf('/'); await rawDel(key.slice(0, ix), key.slice(ix + 1)); delete meta.v[key];
    }
    save();
  }

  /* ---------- Arranque: la app lo llama justo después de abrir su base local ---------- */
  window.amsCloudBoot = async function () {
    if (location.protocol.indexOf('http') !== 0) return;
    try {
      await api('ping');
      overlay('Conectando con tu base de datos…');
      enabled = true; await pull();
    } catch (e) {
      enabled = false;
      if (e.nobackend) say('Solo en este dispositivo (sin base de datos en el servidor)');
      else if (e.skip) say('Solo en este dispositivo');
      else if (e.offline) { enabled = true; say('☁ Sin conexión: usando los datos guardados en este dispositivo'); }
      else { say('☁ ' + e.message, 'err'); console.error(e); if (e.config) alert(e.message); }
    } finally { overlay(''); }
    var oPut = window.put, oDel = window.del, oSave = window.saveSettings;
    window.put = async function (s, v) { await oPut(s, v); if (STORES.indexOf(s) >= 0 && v && v.id != null) mark(s + '/' + v.id, 'put'); };
    window.del = async function (s, id) { await oDel(s, id); if (STORES.indexOf(s) >= 0) mark(s + '/' + id, 'del'); };
    window.saveSettings = function () { oSave.apply(this, arguments); mark(SET_KEY, 'put'); };
    if (enabled) { flush(); window.addEventListener('online', flush); }
  };
})();
