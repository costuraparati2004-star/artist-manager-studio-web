/* Artist Manager Studio — puente web.
   Reemplaza las funciones que en la app de Windows usaban Electron (window.amsMusic / window.amsDesktop).
   Los selectores de archivos normales (portafolio, comisiones, respaldos) usan el del navegador. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };

  /* ---------- Biblioteca de música (IndexedDB propia, separada de los datos de la app) ---------- */
  var MDB = 'ams-music-web', MSTORE = 'tracks', urls = {};
  function openMusicDB() {
    return new Promise(function (res, rej) {
      var r = indexedDB.open(MDB, 1);
      r.onupgradeneeded = function () { r.result.createObjectStore(MSTORE, { keyPath: 'id' }); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function tx(db, mode, fn) {
    return new Promise(function (res, rej) {
      var t = db.transaction(MSTORE, mode), out = fn(t.objectStore(MSTORE));
      t.oncomplete = function () { res(out && out.result !== undefined ? out.result : undefined); };
      t.onerror = function () { rej(t.error); };
    });
  }
  function pickFiles(accept, multiple) {
    return new Promise(function (resolve) {
      var i = document.createElement('input');
      i.type = 'file'; i.accept = accept; i.multiple = !!multiple; i.style.display = 'none';
      i.addEventListener('change', function () { var f = Array.from(i.files || []); i.remove(); resolve(f); });
      i.addEventListener('cancel', function () { i.remove(); resolve([]); });
      document.body.appendChild(i); i.click();
    });
  }
  var AUDIO = '.mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,.wma,.aiff,.aif,audio/*';

  var pdfjsPromise = null;
  function loadPdfjs() {
    if (!pdfjsPromise) pdfjsPromise = import('./vendor/pdf.min.mjs').then(function (m) {
      m.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', document.baseURI).href;
      return m;
    });
    return pdfjsPromise;
  }
  function toBase64(buf) {
    var b = new Uint8Array(buf), s = '', k = 0x8000;
    for (var i = 0; i < b.length; i += k) s += String.fromCharCode.apply(null, b.subarray(i, i + k));
    return btoa(s);
  }

  window.amsMusic = {
    list: async function () {
      var db = await openMusicDB();
      var rows = await tx(db, 'readonly', function (s) { return s.getAll(); });
      return (rows || []).sort(function (a, b) { return a.addedAt - b.addedAt; }).map(function (t) {
        if (!urls[t.id]) urls[t.id] = URL.createObjectURL(t.blob);
        return { id: t.id, name: t.name, fileName: t.fileName, url: urls[t.id] };
      });
    },
    add: async function () {
      var files = await pickFiles(AUDIO, true);
      if (!files.length) return { count: 0 };
      var db = await openMusicDB();
      var known = new Set((await tx(db, 'readonly', function (s) { return s.getAll(); })).map(function (t) { return t.sourceKey; }));
      var count = 0;
      for (var f of files) {
        var key = f.name + '|' + f.size;
        if (known.has(key)) continue;
        var dot = f.name.lastIndexOf('.');
        var rec = {
          id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9),
          name: dot > 0 ? f.name.slice(0, dot) : f.name, fileName: f.name,
          sourceKey: key, addedAt: Date.now(), blob: f
        };
        await tx(db, 'readwrite', function (s) { return s.put(rec); });
        known.add(key); count++;
      }
      return { count: count };
    },
    remove: async function (id) {
      var db = await openMusicDB();
      await tx(db, 'readwrite', function (s) { return s.delete(id); });
      if (urls[id]) { URL.revokeObjectURL(urls[id]); delete urls[id]; }
      return true;
    },
    openExternal: async function (url) {
      var u = new URL(url);
      if (u.protocol !== 'https:' || ['open.spotify.com', 'accounts.spotify.com'].indexOf(u.hostname) < 0) throw new Error('Destino externo no permitido');
      window.open(u.href, '_blank', 'noopener');
      return true;
    },
    readVgenInvoice: async function () {
      var f = (await pickFiles('.pdf,application/pdf', false))[0];
      if (!f) return { canceled: true };
      if (f.size > 20 * 1024 * 1024) return { error: 'El PDF supera el límite de 20 MB.' };
      var buf = await f.arrayBuffer();
      try {
        var pdfjs = await loadPdfjs();
        var doc = await pdfjs.getDocument({ data: new Uint8Array(buf.slice(0)), isEvalSupported: false }).promise;
        var text = '';
        for (var n = 1; n <= doc.numPages; n++) {
          var c = await (await doc.getPage(n)).getTextContent();
          text += c.items.map(function (i) { return (i.str || '') + (i.hasEOL ? '\n' : ' '); }).join('') + '\n';
        }
        return { canceled: false, name: f.name, type: 'application/pdf', size: buf.byteLength, base64: toBase64(buf), text: text.slice(0, 120000) };
      } catch (e) {
        return { error: 'No se pudo leer el texto del PDF. ' + (e && e.message || '') };
      }
    },
    translateText: async function (text, target) {
      text = String(text || '').trim(); target = String(target || 'es');
      if (!text) return { error: 'Selecciona primero el texto que quieres traducir.' };
      if (text.length > 5000) return { error: 'El texto seleccionado es demasiado largo. El límite es de 5.000 caracteres.' };
      var get = async function (url) {
        var ac = new AbortController(), to = setTimeout(function () { ac.abort(); }, 18000);
        try { var r = await fetch(url, { signal: ac.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
        finally { clearTimeout(to); }
      };
      try {
        var g = new URL('https://translate.googleapis.com/translate_a/single');
        g.searchParams.set('client', 'gtx'); g.searchParams.set('sl', 'en'); g.searchParams.set('tl', target);
        g.searchParams.set('dt', 't'); g.searchParams.set('q', text);
        var d = await get(g);
        var t = Array.isArray(d && d[0]) ? d[0].map(function (p) { return (p && p[0]) || ''; }).join('') : '';
        if (t.trim()) return { translated: t, source: 'en', target: target, provider: 'google' };
        throw new Error('vacío');
      } catch (e1) {
        try {
          var m = new URL('https://api.mymemory.translated.net/get');
          m.searchParams.set('q', text); m.searchParams.set('langpair', 'en|' + target);
          var d2 = await get(m);
          var t2 = String(d2 && d2.responseData && d2.responseData.translatedText || '').trim();
          if (!t2 || String(d2.responseStatus) !== '200') throw new Error('inválida');
          return { translated: t2, source: 'en', target: target, provider: 'mymemory' };
        } catch (e2) {
          return { error: 'No se pudo conectar con los servicios de traducción. Comprueba tu conexión e inténtalo otra vez.' };
        }
      }
    }
  };

  /* ---------- Factura PDF: el navegador abre "Guardar como PDF" ---------- */
  function printHTML(html) {
    return new Promise(function (resolve) {
      var f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
      f.onload = function () {
        setTimeout(function () {
          try { f.contentWindow.focus(); f.contentWindow.print(); } catch (e) {}
          setTimeout(function () { f.remove(); resolve(); }, 1500);
        }, 400);
      };
      f.srcdoc = html; document.body.appendChild(f);
    });
  }

  window.amsDesktop = {
    saveInvoicePdf: async function (html) {
      if (typeof html !== 'string' || html.length > 5000000) return { error: 'El contenido de la factura no es válido o es demasiado grande.' };
      await printHTML(html); return { canceled: false };
    },
    /* selectLocalFiles se omite a propósito: así la app usa el selector de archivos nativo del navegador. */
  };

  /* ---------- PWA: instalable y funciona sin conexión ---------- */
  if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () {}); });
  }
  /* Pedir al navegador que no borre los datos locales */
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
})();
