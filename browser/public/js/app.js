(function () {
  'use strict';

  var KEY = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13, ESC: 27, BACKSPACE: 8, PAGE_UP: 33, PAGE_DOWN: 34, SPACE: 32 };
  var LISTS = [
    { id: 'tvhd', label: 'HD' },
    { id: 'tvsd', label: 'SD' },
    { id: 'radio', label: 'Radio' }
  ];
  var EPG_MAX_AGE = 120000;
  var OVERLAY_MS = 5000;
  var RECONNECT_MS = 20000;  // so lange ohne Fortschritt, dann Sender neu starten
  var MAX_RETRIES = 3;

  var $ = function (id) { return document.getElementById(id); };
  var video = $('video');
  var stage = $('stage');

  // Über http gibt es kein crypto.randomUUID; die Kennung unterscheidet nur die Browserfenster
  var clientId = Date.now().toString(36) + Math.random().toString(36).slice(2);

  function load(key, fallback) {
    try {
      var v = localStorage.getItem('kabelbox.' + key);
      return v === null ? fallback : JSON.parse(v);
    } catch (e) { return fallback; }
  }

  function save(key, value) {
    try { localStorage.setItem('kabelbox.' + key, JSON.stringify(value)); } catch (e) { /* ignorieren */ }
  }

  var state = {
    listId: load('listId', 'tvhd'),
    channels: {},          // listId -> [{name, url}]
    index: 0,
    playToken: 0,
    retries: 0,
    hls: null,
    playing: false,
    epg: {},               // listId -> { channels: {url: [jetzt, danach]}, fetched }
    epgDetail: {},         // url -> { events, fetched }
    listOpen: false,
    overlayListId: null,
    overlayIndex: 0
  };

  // ---------- Hilfsfunktionen ----------

  function show(el, on) { el.classList.toggle('hidden', !on); }

  function fmtTime(ms) {
    var d = new Date(ms);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  function progressOf(ev) {
    var p = (Date.now() - ev.start) / (ev.end - ev.start);
    return Math.max(0, Math.min(1, p)) * 100;
  }

  function listLabel(id) {
    for (var i = 0; i < LISTS.length; i++) if (LISTS[i].id === id) return LISTS[i].label;
    return id;
  }

  // Auf dem Handy hochkant bleibt die Senderliste immer offen
  function listIsFixed() {
    return window.matchMedia('(max-width: 760px) and (orientation: portrait)').matches;
  }

  function b64url(s) {
    var bytes = new TextEncoder().encode(s);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fetchJson(url, options) {
    return fetch(url, options).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (!r.ok) throw new Error(body.error || 'HTTP ' + r.status);
        return body;
      });
    });
  }

  function postJson(url, body) {
    return fetchJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }

  // ---------- Programmführer ----------

  function loadEpg(listId) {
    var cached = state.epg[listId];
    if (cached && Date.now() - cached.fetched < EPG_MAX_AGE) return;
    fetchJson('/api/epg/' + listId).then(function (r) {
      var channels = r.channels || {};
      // Solange der Server noch einliest, bald wieder nachfragen
      var fetched = Object.keys(channels).length && !r.scanning ? Date.now() : Date.now() - EPG_MAX_AGE + 20000;
      state.epg[listId] = { channels: channels, fetched: fetched };
      if (state.listOpen && state.overlayListId === listId) refreshNowLines();
      if (listId === state.listId) renderInfoEpg();
    }).catch(function () { /* ohne EPG weiter */ });
  }

  // Jetzt/Danach eines Senders; ist "jetzt" schon vorbei, rückt "danach" nach
  function nowNext(listId, url) {
    var e = state.epg[listId] && state.epg[listId].channels[url];
    if (!e) return null;
    var now = e[0];
    var next = e[1];
    if (now && now.end <= Date.now() && next) { now = next; next = null; }
    return now ? { now: now, next: next } : null;
  }

  // ---------- Senderlisten ----------

  function loadList(listId) {
    if (state.channels[listId]) return Promise.resolve(state.channels[listId]);
    return fetchJson('/api/channels/' + listId).then(function (r) {
      if (!r.channels.length) throw new Error('Senderliste ist leer');
      state.channels[listId] = r.channels;
      return r.channels;
    });
  }

  // ---------- Senderlogos ----------
  // Wie in der webOS-App: "ZDFneo HD" -> "zdfneo", passt nichts, fallen hinten Wörter weg.

  var LOGO_ALIAS = {
    erste: 'das-erste', ardhd: 'das-erste',
    pro7: 'pro-sieben', pro7maxx: 'pro-sieben-maxx',
    rtl2: 'rtl-zwei', rtlnitro: 'nitro', superrtl: 'rtl-super', rtlsuper: 'rtl-super',
    kabel1: 'kabel-eins', kabel1doku: 'kabel-eins-doku', kabel1classics: 'kabel-eins-classics',
    servustv: 'servus-tv-deutchland', servustvdeutschland: 'servus-tv-deutchland',
    euronews: 'euronews-deutsch', eurosport: 'eurosport-1', hse24: 'hse', qvc2: 'qvc-zwei',
    ndrfshh: 'ndr-hamburg', ndrfsmv: 'ndr-mecklenburg-vorpommern', ndrfssh: 'ndr-schleswig-holstein',
    mdrsachsenanhalt: 'mdr-sachsen-anhalt', mdrthuringen: 'mdr-thuringen',
    welttv: 'welt', ntvhd: 'ntv', dmf: 'deutsches-musik-fernsehen'
  };

  var logoIndex = null;

  function logoKeyFor(name) {
    if (!logoIndex) {
      logoIndex = {};
      (window.KABELTV_LOGOS || []).forEach(function (k) { logoIndex[k.replace(/-/g, '')] = k; });
    }
    var words = String(name || '').toLowerCase()
      .replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
      .replace(/\+/g, ' plus ')
      .split(/[^a-z0-9]+/)
      .filter(function (w) { return w && !/^(hd|sd|uhd|4k)$/.test(w); });
    for (var n = words.length; n > 0; n--) {
      var c = words.slice(0, n).join('');
      if (LOGO_ALIAS[c]) return LOGO_ALIAS[c];
      if (logoIndex[c]) return logoIndex[c];
    }
    return null;
  }

  function logoUrl(name) {
    var key = logoKeyFor(name);
    return key ? 'logos/' + key + '.png' : null;
  }

  // Bild setzen; fehlt das Logo, greift der Ersatz
  function setLogo(img, name, onMissing) {
    var src = logoUrl(name);
    img.onerror = null;
    if (!src) {
      img.removeAttribute('src');
      show(img, false);
      onMissing(true);
      return;
    }
    img.onerror = function () { show(img, false); onMissing(true); };
    img.src = src;
    show(img, true);
    onMissing(false);
  }

  // ---------- Wiedergabe ----------

  function destroyPlayer() {
    if (state.hls) { state.hls.destroy(); state.hls = null; }
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  function setLoading(ch) {
    if (!ch) { show($('status'), false); return; }
    $('status-text').textContent = 'Starte ' + ch.name + ' …';
    setLogo($('status-logo'), ch.name, function (missing) {
      $('status-name').textContent = missing ? ch.name : '';
      show($('status-name'), missing);
    });
    show($('status'), true);
  }

  function setRadio(ch) {
    show($('radio'), !!ch);
    if (!ch) return;
    $('radio-name').textContent = ch.name;
    setLogo($('radio-logo'), ch.name, function (missing) { show($('radio-icon'), missing); });
  }

  function showError(title, text) {
    $('error-title').textContent = title;
    $('error-text').textContent = text;
    show($('error'), true);
  }

  function hideError() { show($('error'), false); }

  function startVideo() {
    var pr = video.play();
    if (!pr || !pr.catch) return;
    pr.catch(function (e) {
      if (e.name !== 'NotAllowedError') return;
      // Browser erlauben Ton erst nach einer Bedienung: stumm starten und Knopf anbieten
      video.muted = true;
      syncVolumeUi();
      show($('unmute'), true);
      video.play().catch(function () { /* erst nach Klick möglich */ });
    });
  }

  function attachPlayer(playlist, token) {
    if (window.Hls && window.Hls.isSupported()) {
      var hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: false,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 10,
        maxBufferLength: 20,
        backBufferLength: 10,
        manifestLoadingMaxRetry: 4,
        levelLoadingMaxRetry: 4,
        fragLoadingMaxRetry: 4
      });
      state.hls = hls;
      var mediaRecovered = false;
      hls.on(window.Hls.Events.ERROR, function (ev, data) {
        if (!data.fatal || token !== state.playToken) return;
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
          mediaRecovered = true;
          hls.recoverMediaError();
          return;
        }
        retryPlayback(token, data.details);
      });
      hls.loadSource(playlist);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.MANIFEST_PARSED, function () { startVideo(); });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = playlist; // Safari spielt HLS selbst
      startVideo();
    } else {
      showError('Wiedergabe nicht möglich', 'Dieser Browser kann kein HLS abspielen.');
      setLoading(null);
    }
  }

  // Sitzung abgelaufen, Server neu gestartet oder Netz weg: ein paarmal neu starten
  function retryPlayback(token, why) {
    if (token !== state.playToken) return;
    if (state.retries >= MAX_RETRIES) {
      destroyPlayer();
      setLoading(null);
      showError('Wiedergabe abgebrochen', String(why || 'Unbekannter Fehler'));
      return;
    }
    state.retries++;
    setTimeout(function () {
      if (token === state.playToken) play(state.listId, state.index, true);
    }, 1500);
  }

  function play(listId, index, isRetry) {
    var list = state.channels[listId];
    if (!list || !list.length) return;
    index = (index + list.length) % list.length;

    state.playToken++;
    var token = state.playToken;
    if (!isRetry) state.retries = 0;
    destroyPlayer();
    state.listId = listId;
    state.index = index;
    state.playing = false;
    lastPos = 0;
    lastMove = Date.now();
    save('listId', listId);
    save('last.' + listId, index);

    var ch = list[index];
    hideError();
    setRadio(listId === 'radio' ? ch : null);
    setLoading(ch);
    loadEpg(listId);
    wakeOverlay();
    renderInfo();
    if (state.listOpen) { renderChannelRows(); }

    postJson('/api/play', { url: ch.url, client: clientId }).then(function (r) {
      if (token !== state.playToken) return;
      attachPlayer(r.playlist, token);
    }).catch(function (e) {
      if (token !== state.playToken) return;
      setLoading(null);
      showError('Sender lässt sich nicht starten', e.message);
    });
  }

  function zap(delta) {
    if (state.channels[state.listId]) play(state.listId, state.index + delta);
  }

  video.addEventListener('playing', function () {
    state.playing = true;
    setLoading(null);
  });

  // Hänger: Läuft die Zeit lange nicht weiter, Sender neu starten
  var lastPos = 0;
  var lastMove = Date.now();
  setInterval(function () {
    if (video.paused || !state.playing) { lastMove = Date.now(); return; }
    if (video.currentTime > lastPos + 0.01) {
      lastPos = video.currentTime;
      lastMove = Date.now();
      state.retries = 0;
    } else if (Date.now() - lastMove > RECONNECT_MS) {
      lastMove = Date.now();
      retryPlayback(state.playToken, 'Der Stream hängt.');
    }
  }, 1000);

  // Tuner sofort freigeben, wenn das Fenster zugeht
  window.addEventListener('pagehide', function () {
    var body = new Blob([JSON.stringify({ client: clientId })], { type: 'application/json' });
    if (navigator.sendBeacon) navigator.sendBeacon('/api/stop', body);
  });

  // ---------- Infoleiste ----------

  var overlayTimer = null;
  var tunerTimer = null;

  function renderInfo() {
    var ch = (state.channels[state.listId] || [])[state.index];
    if (!ch) return;
    $('info-num').textContent = state.index + 1;
    $('info-name').textContent = ch.name;
    $('info-list').textContent = listLabel(state.listId);
    $('info-clock').textContent = fmtTime(Date.now());
    document.title = ch.name + ' – KabelBox TV';
    renderInfoEpg();
  }

  function renderInfoEpg() {
    var ch = (state.channels[state.listId] || [])[state.index];
    var nn = ch && nowNext(state.listId, ch.url);
    show($('info-epg'), !!nn);
    if (!nn) return;
    $('info-now-time').textContent = fmtTime(nn.now.start) + ' – ' + fmtTime(nn.now.end);
    $('info-now-title').textContent = nn.now.title;
    $('info-now-progress').style.width = progressOf(nn.now) + '%';
    $('info-next-time').textContent = nn.next ? fmtTime(nn.next.start) : '';
    $('info-next-title').textContent = nn.next ? nn.next.title : '';
  }

  // Belegte/freie Tuner der FRITZ!Box (zählt auch andere Geräte mit)
  function updateTuners() {
    var el = $('info-tuners');
    fetchJson('/tuners').then(function (tu) {
      if (!tu.total) throw new Error('keine Angabe');
      el.textContent = 'Tuner ' + tu.used + '/' + tu.total;
      el.className = 'badge ' + (tu.free === 0 ? 'full' : tu.free === 1 ? 'low' : 'ok');
    }).catch(function () { show(el, false); });
  }

  function wakeOverlay() {
    var wasIdle = stage.classList.contains('idle');
    stage.classList.remove('idle');
    if (wasIdle || !tunerTimer) {
      renderInfo();
      updateTuners();
      clearInterval(tunerTimer);
      tunerTimer = setInterval(updateTuners, 5000);
    }
    clearTimeout(overlayTimer);
    overlayTimer = setTimeout(sleepOverlay, OVERLAY_MS);
  }

  function sleepOverlay() {
    stage.classList.add('idle');
    clearInterval(tunerTimer);
    tunerTimer = null;
  }

  stage.addEventListener('mousemove', wakeOverlay);
  stage.addEventListener('touchstart', wakeOverlay, { passive: true });
  stage.addEventListener('click', function (e) {
    if (e.target !== video && e.target !== $('radio')) return;
    if (state.listOpen && !listIsFixed()) closeChannels();
  });
  video.addEventListener('dblclick', toggleFullscreen);

  // ---------- Ton und Vollbild ----------

  function syncVolumeUi() {
    var silent = video.muted || video.volume === 0;
    $('btn-mute').textContent = silent ? '🔇' : '🔊';
    $('volume').value = video.muted ? 0 : video.volume;
    if (!silent) show($('unmute'), false);
  }

  function setMuted(muted) {
    video.muted = muted;
    save('muted', muted);
    if (!muted) show($('unmute'), false);
    syncVolumeUi();
  }

  function changeVolume(v) {
    video.volume = Math.max(0, Math.min(1, v));
    save('volume', video.volume);
    setMuted(video.volume === 0);
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) { document.exitFullscreen(); return; }
    if (stage.requestFullscreen) { stage.requestFullscreen().catch(function () { /* nicht erlaubt */ }); return; }
    // iPhone kann Vollbild nur am Video selbst
    if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
  }

  video.volume = load('volume', 1);
  video.muted = load('muted', false);
  syncVolumeUi();

  $('btn-mute').addEventListener('click', function () { setMuted(!video.muted); });
  $('volume').addEventListener('input', function (e) { changeVolume(Number(e.target.value)); });
  $('unmute').addEventListener('click', function () { setMuted(false); video.play().catch(function () {}); });
  $('btn-fs').addEventListener('click', toggleFullscreen);
  $('btn-next').addEventListener('click', function () { zap(1); });
  $('btn-prev').addEventListener('click', function () { zap(-1); });
  $('btn-list').addEventListener('click', function () {
    if (state.listOpen) { if (!listIsFixed()) closeChannels(); } else openChannels();
  });
  $('error-retry').addEventListener('click', function () { play(state.listId, state.index); });

  // ---------- Nummerneingabe ----------

  var numBuf = '';
  var numTimer = null;

  function digit(d) {
    numBuf = (numBuf + d).slice(-3);
    $('numinput').textContent = numBuf;
    show($('numinput'), true);
    clearTimeout(numTimer);
    numTimer = setTimeout(commitNumber, 1500);
  }

  function commitNumber() {
    clearTimeout(numTimer);
    var n = parseInt(numBuf, 10);
    numBuf = '';
    show($('numinput'), false);
    var list = state.channels[state.listId] || [];
    if (n >= 1 && n <= list.length) play(state.listId, n - 1);
  }

  // ---------- Senderliste ----------

  function openChannels() {
    state.listOpen = true;
    state.overlayListId = state.listId;
    state.overlayIndex = state.index;
    show($('channels'), true);
    $('channels').classList.remove('show-detail');
    renderChannels();
    loadEpg(state.overlayListId);
  }

  function closeChannels() {
    state.listOpen = false;
    show($('channels'), false);
  }

  function renderTabs() {
    var tabs = $('tabs');
    tabs.innerHTML = '';
    LISTS.forEach(function (l) {
      var tab = document.createElement('button');
      tab.type = 'button';
      tab.tabIndex = -1;
      tab.className = 'tab' + (l.id === state.overlayListId ? ' active' : '');
      tab.textContent = l.label;
      tab.addEventListener('click', function () { switchOverlayList(l.id); });
      tabs.appendChild(tab);
    });
  }

  function renderChannels() {
    renderTabs();
    var ul = $('channel-list');
    ul.innerHTML = '';
    var list = state.channels[state.overlayListId];
    if (!list) {
      var li = document.createElement('li');
      li.className = 'message';
      li.textContent = 'Lade …';
      ul.appendChild(li);
      return;
    }
    list.forEach(function (ch, i) {
      var li = document.createElement('li');
      var num = document.createElement('span');
      num.className = 'num';
      num.textContent = i + 1;
      li.appendChild(num);

      var src = logoUrl(ch.name);
      if (src) {
        var img = document.createElement('img');
        img.className = 'logo';
        img.alt = '';
        img.loading = 'lazy';
        img.src = src;
        li.appendChild(img);
      } else {
        var none = document.createElement('span');
        none.className = 'logo-empty';
        li.appendChild(none);
      }

      var col = document.createElement('div');
      col.className = 'ch';
      var name = document.createElement('div');
      name.className = 'ch-name';
      name.textContent = ch.name;
      var nowLine = document.createElement('div');
      nowLine.className = 'ch-now';
      col.appendChild(name);
      col.appendChild(nowLine);
      li.appendChild(col);

      var more = document.createElement('button');
      more.type = 'button';
      more.className = 'ch-more';
      more.textContent = 'i';
      more.setAttribute('aria-label', 'Programm von ' + ch.name);
      more.addEventListener('click', function (e) {
        e.stopPropagation();
        state.overlayIndex = i;
        updateSelection();
        $('channels').classList.add('show-detail');
      });
      li.appendChild(more);

      li.addEventListener('click', function () {
        state.overlayIndex = i;
        pickFromList(state.overlayListId, i);
      });
      li.addEventListener('mouseenter', function () {
        state.overlayIndex = i;
        updateSelection(true);
      });
      ul.appendChild(li);
    });
    renderChannelRows();
    refreshNowLines();
    updateSelection();
  }

  function renderChannelRows() {
    var items = $('channel-list').children;
    for (var i = 0; i < items.length; i++) {
      items[i].classList.toggle('playing', state.overlayListId === state.listId && i === state.index);
    }
    updateSelection(true);
  }

  // Laufenden Sender erneut gewählt: nur Liste schließen, Stream läuft weiter
  function pickFromList(listId, index) {
    if (!listIsFixed()) closeChannels();
    if (listId === state.listId && index === state.index && $('error').classList.contains('hidden')) return;
    play(listId, index);
  }

  function refreshNowLines() {
    var list = state.channels[state.overlayListId] || [];
    var items = $('channel-list').querySelectorAll('.ch-now');
    for (var i = 0; i < items.length && i < list.length; i++) {
      var nn = nowNext(state.overlayListId, list[i].url);
      items[i].textContent = nn ? fmtTime(nn.now.start) + '  ' + nn.now.title : '';
    }
  }

  function updateSelection(noScroll) {
    var items = $('channel-list').children;
    for (var i = 0; i < items.length; i++) items[i].classList.toggle('selected', i === state.overlayIndex);
    var sel = items[state.overlayIndex];
    if (sel && !noScroll) sel.scrollIntoView({ block: 'nearest' });
    scheduleDetail();
  }

  function switchOverlayList(listId) {
    state.overlayListId = listId;
    state.overlayIndex = listId === state.listId ? state.index : 0;
    renderChannels();
    loadEpg(listId);
    loadList(listId).then(function () {
      if (state.overlayListId === listId) renderChannels();
    }).catch(function (e) {
      var ul = $('channel-list');
      ul.innerHTML = '';
      var li = document.createElement('li');
      li.className = 'message';
      li.textContent = 'Fehler: ' + e.message;
      ul.appendChild(li);
    });
  }

  $('channels-close').addEventListener('click', closeChannels);
  $('epg-close').addEventListener('click', function () { $('channels').classList.remove('show-detail'); });

  // ---------- Programm des ausgewählten Senders ----------

  var detailTimer = null;
  var detailUrl = null;

  function scheduleDetail() {
    clearTimeout(detailTimer);
    var ch = (state.channels[state.overlayListId] || [])[state.overlayIndex];
    $('epg-channel').textContent = ch ? ch.name : '';
    if (!ch) { $('epg-events').innerHTML = ''; detailUrl = null; return; }
    if (ch.url === detailUrl) {
      var same = state.epgDetail[ch.url];
      if (same && Date.now() - same.fetched < EPG_MAX_AGE) return;
    }
    detailUrl = ch.url;
    var cached = state.epgDetail[ch.url];
    if (cached) renderDetail(cached.events);
    else $('epg-events').innerHTML = '';
    if (cached && Date.now() - cached.fetched < EPG_MAX_AGE) return;
    detailTimer = setTimeout(function () {
      fetchJson('/api/epg/channel/' + b64url(ch.url)).then(function (r) {
        var events = r.events || [];
        // leere Antwort nicht lange merken, der EPG kann gerade erst eingelesen werden
        state.epgDetail[ch.url] = { events: events, fetched: events.length ? Date.now() : Date.now() - EPG_MAX_AGE + 20000 };
        var cur = (state.channels[state.overlayListId] || [])[state.overlayIndex];
        if (state.listOpen && cur && cur.url === ch.url) renderDetail(events);
      }).catch(function () {
        renderDetail(null, 'Programm konnte nicht geladen werden.');
      });
    }, 250);
  }

  function renderDetail(events, message) {
    var box = $('epg-events');
    box.innerHTML = '';
    var now = Date.now();
    events = (events || []).filter(function (e) { return e.end > now; });
    if (!events.length) {
      var empty = document.createElement('div');
      empty.className = 'epg-empty';
      empty.textContent = message || 'Noch kein Programm eingelesen.';
      box.appendChild(empty);
      return;
    }
    var lastDay = new Date(now).toDateString();
    events.forEach(function (e) {
      var ev = document.createElement('div');
      ev.className = 'ev' + (e.start <= now ? ' now' : '');
      var head = document.createElement('div');
      head.className = 'ev-head';
      var time = document.createElement('span');
      time.className = 'ev-time';
      var day = new Date(e.start);
      var dayLabel = day.toDateString() !== lastDay ? day.toLocaleDateString('de-DE', { weekday: 'short' }) + ' ' : '';
      time.textContent = dayLabel + fmtTime(e.start);
      var title = document.createElement('span');
      title.className = 'ev-title';
      title.textContent = e.title;
      head.appendChild(time);
      head.appendChild(title);
      ev.appendChild(head);
      if (e.start <= now) {
        var bar = document.createElement('div');
        bar.className = 'progress';
        var fill = document.createElement('div');
        fill.style.width = progressOf(e) + '%';
        bar.appendChild(fill);
        ev.appendChild(bar);
      }
      if (e.text) {
        var text = document.createElement('div');
        text.className = 'ev-text';
        text.textContent = e.text;
        ev.appendChild(text);
      }
      box.appendChild(ev);
    });
  }

  // ---------- Tasten ----------

  function channelsKey(code) {
    var list = state.channels[state.overlayListId] || [];
    var idx = LISTS.map(function (l) { return l.id; }).indexOf(state.overlayListId);
    switch (code) {
      case KEY.UP: state.overlayIndex = Math.max(0, state.overlayIndex - 1); updateSelection(); break;
      case KEY.DOWN: state.overlayIndex = Math.min(list.length - 1, state.overlayIndex + 1); updateSelection(); break;
      case KEY.PAGE_UP: state.overlayIndex = Math.max(0, state.overlayIndex - 10); updateSelection(); break;
      case KEY.PAGE_DOWN: state.overlayIndex = Math.min(list.length - 1, state.overlayIndex + 10); updateSelection(); break;
      case KEY.LEFT: switchOverlayList(LISTS[(idx + LISTS.length - 1) % LISTS.length].id); break;
      case KEY.RIGHT: switchOverlayList(LISTS[(idx + 1) % LISTS.length].id); break;
      case KEY.OK:
        if (list.length) pickFromList(state.overlayListId, state.overlayIndex);
        break;
      case KEY.ESC: case KEY.BACKSPACE:
        if ($('channels').classList.contains('show-detail')) $('channels').classList.remove('show-detail');
        else if (!listIsFixed()) closeChannels();
        break;
      default: return false;
    }
    return true;
  }

  function tvKey(code, e) {
    if (code >= 48 && code <= 57) { digit(String(code - 48)); return true; }
    if (code >= 96 && code <= 105) { digit(String(code - 96)); return true; }
    switch (code) {
      case KEY.UP: case KEY.PAGE_UP: zap(1); break;
      case KEY.DOWN: case KEY.PAGE_DOWN: zap(-1); break;
      case KEY.OK:
        if (numBuf) commitNumber(); else openChannels();
        break;
      case KEY.LEFT: case KEY.RIGHT: openChannels(); break;
      case KEY.ESC:
        if (!$('error').classList.contains('hidden')) hideError();
        break;
      default:
        if (e.key === 'i') wakeOverlay();
        else return false;
    }
    return true;
  }

  document.addEventListener('keydown', function (e) {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.target && e.target.tagName === 'INPUT' && (e.keyCode === KEY.LEFT || e.keyCode === KEY.RIGHT)) return;
    var handled = true;
    if (e.key === 'f') toggleFullscreen();
    else if (e.key === 'm') setMuted(!video.muted);
    else if (e.key === '+') changeVolume(video.volume + 0.1);
    else if (e.key === '-') changeVolume(video.volume - 0.1);
    else if (state.listOpen) handled = channelsKey(e.keyCode);
    else handled = tvKey(e.keyCode, e);
    if (handled) {
      e.preventDefault();
      wakeOverlay();
    }
  });

  // Beim Drehen des Handys wird aus dem festen Bereich ein aufklappbares Fenster und umgekehrt
  function syncFixedList() {
    if (listIsFixed() && !state.listOpen && state.channels[state.listId]) openChannels();
  }
  window.addEventListener('resize', syncFixedList);

  // ---------- Start ----------

  function start() {
    var listId = LISTS.some(function (l) { return l.id === state.listId; }) ? state.listId : 'tvhd';
    setLoading({ name: 'KabelBox TV' });
    loadList(listId).then(function () {
      play(listId, load('last.' + listId, 0));
      syncFixedList();
    }).catch(function (e) {
      setLoading(null);
      showError('Keine Senderliste', 'Die FRITZ!Box antwortet nicht: ' + e.message);
    });
  }

  $('error-retry').addEventListener('click', function () {
    if (!state.channels[state.listId]) start();
  });

  start();
})();
