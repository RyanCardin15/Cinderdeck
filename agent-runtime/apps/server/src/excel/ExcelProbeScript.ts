// Dev-only probe served through the add-in's dev-server proxy. It never reads request
// bodies, headers or cookies, and runs commands only on a loopback page or one whose
// script tag carries data-cinderdeck-commands="allow".
// Keep this plain ES5 browser JavaScript with no template literals: it embeds verbatim.
export const EXCEL_PROBE_SCRIPT = String.raw`/* Cinderdeck Excel add-in probe (development only) */
(function () {
  "use strict";
  var g = typeof globalThis !== "undefined" ? globalThis : self;
  if (g.__cinderdeckProbe) return;
  var VERSION = 2;
  var perf = g.performance;
  var origin = perf && perf.timeOrigin ? perf.timeOrigin : Date.now() - (perf ? perf.now() : 0);
  function now() {
    if (!perf) return Date.now();
    var p = perf.now(), wall = Date.now();
    if (Math.abs(origin + p - wall) > 1000) origin = wall - p;
    return origin + p;
  }
  function at(relative) { return origin + relative; }
  var doc = typeof document !== "undefined" ? document : null;
  var script = doc ? doc.currentScript : null;
  var base = script && script.src ? new URL(".", script.src).href : new URL("/__cinderdeck/", g.location.href).href;
  var eventsEndpoint = base + "excel-probe/events", channelEndpoint = base + "excel-probe/channel";
  function newId() { return g.crypto && g.crypto.randomUUID ? g.crypto.randomUUID() : String(Math.random()).slice(2) + String(Date.now()); }
  var clientId = newId();
  var nativeFetch = typeof g.fetch === "function" ? g.fetch.bind(g) : null;
  var dropped = 0, armed = false, office = null, loadedAfter = perf ? perf.now() : null;
  var activeRuns = 0, pendingSyncs = 0, pendingRequests = 0, inflight = false, timer = null, timerAt = 0, backoff = 1000;
  var token = null, channelOn = false, channelBusy = false, channelFailures = 0, channelRetryAt = 0, channelGeneration = 0;
  var channelController = null, channelWatchdog = null;
  var results = [], flushWaiters = [], commandActive = false, reloadPending = false, api = null;
  // A fixed ring, so a chatty idle page never shifts or reallocates its buffer.
  var MAX_QUEUE = 2000, ring = new Array(MAX_QUEUE), ringHead = 0, queued = 0;

  // Commands run only for a page served from this Mac, or by explicit opt-in on the script tag.
  function loopback(host) { return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1"; }
  var commandsAllowed = false;
  try {
    commandsAllowed = loopback(String(g.location.hostname).toLowerCase()) ||
      !!(script && script.getAttribute && script.getAttribute("data-cinderdeck-commands") === "allow") ||
      !!(doc && doc.querySelector && doc.querySelector("script[data-cinderdeck-commands=\"allow\"]"));
  } catch (e) {}

  function push(event) {
    if (queued >= MAX_QUEUE) { ring[ringHead] = event; ringHead = (ringHead + 1) % MAX_QUEUE; dropped++; }
    else { ring[(ringHead + queued) % MAX_QUEUE] = event; queued++; }
    if (armed) soon(queued >= 200 ? 0 : 100);
  }
  function shift() {
    var event = ring[ringHead];
    ring[ringHead] = undefined;
    ringHead = (ringHead + 1) % MAX_QUEUE;
    queued--;
    return event;
  }
  // Puts an unsent batch back in front. What no longer fits is the oldest, and is dropped.
  function restore(events) {
    var skip = Math.max(0, events.length - (MAX_QUEUE - queued));
    dropped += skip;
    for (var i = events.length - 1; i >= skip; i--) {
      ringHead = (ringHead - 1 + MAX_QUEUE) % MAX_QUEUE;
      ring[ringHead] = events[i];
      queued++;
    }
  }
  function own(url) { return typeof url === "string" && url.indexOf("/__cinderdeck/") >= 0; }
  function clean(raw) {
    try { var u = new URL(String(raw), g.location.href); return u.protocol === "http:" || u.protocol === "https:" ? u.origin + u.pathname : u.protocol; }
    catch (e) { return ""; }
  }
  // Common credential forms never leave the page, whatever text they appear in.
  var secretKey = /^(?:(?:access|refresh|id|auth)[_-]?token|api[_-]?key|authorization|client[_-]?secret|password|cookie|token|secret)$/i;
  function scrub(value, limit) {
    return String(value).slice(0, limit * 2)
      .replace(/(\b(?:(?:access|refresh|id|auth)[_-]?token|api[_-]?key|authorization|client[_-]?secret|password|cookie|token|secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|Bearer\s+[^\s,;}]+|[^\s,;}"']+)/gi, "$1[redacted]")
      .replace(/(https?:\/\/[^\s"'<>?#]+)[?#][^\s"'<>]*/gi, "$1")
      .replace(/\bBearer\s+[^\s"',;}<>]+/gi, "Bearer [redacted]")
      .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted token]")
      .slice(0, limit);
  }
  function describe(value) {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "message" in value) return (value.name || "Error") + ": " + value.message + (value.code ? " (" + value.code + ")" : "");
    try { return JSON.stringify(value); } catch (e) { return String(value); }
  }
  function code(error) {
    if (!error) return "";
    var location = error.debugInfo && error.debugInfo.errorLocation ? " at " + error.debugInfo.errorLocation : "";
    return String(error.code || error.name || "Error") + location;
  }
  function settle(result, ok, failed) {
    return result && typeof result.then === "function" ? result.then(function (value) { ok(); return value; }, function (error) { failed(error); throw error; }) : (ok(), result);
  }
  // What Office.js recorded about a failed batch: the statement and where it ran.
  function debugOf(error) {
    try {
      if (!error || typeof error !== "object") return null;
      var info = error.debugInfo && typeof error.debugInfo === "object" ? error.debugInfo : null;
      if (!info && !error.code) return null;
      var out = { code: scrub(error.code || (info && info.code) || error.name || "Error", 160), message: scrub((info && info.message) || error.message || "", 2000) };
      if (info) {
        if (info.errorLocation) out.location = scrub(info.errorLocation, 500);
        if (info.statement) out.statement = scrub(info.statement, 600);
        if (info.surroundingStatements && info.surroundingStatements.length) {
          out.surrounding = [];
          for (var i = 0; i < info.surroundingStatements.length && i < 10; i++) out.surrounding.push(scrub(info.surroundingStatements[i], 400));
        }
        if (info.innerError && info.innerError.code) out.innerCode = scrub(info.innerError.code, 160);
      }
      return out;
    } catch (e) { return null; }
  }

  // The add-in's own call site of a sync: the first stack frame outside this probe and
  // Office.js, as function@origin+path:line:column. Bounded to 500 lookups a second.
  var OFFICE_FRAME = /appsforoffice\.microsoft\.com|\.cdn\.office\.net|officeapps\.live\.com|\/office(?:\.debug)?\.js|\/office-js\/|\/(?:excel|word|powerpoint|outlook|onenote|visio)-(?:mac|web|win32|ios|android)-[\d.]+(?:\.debug)?\.js|oteljs|o15apptofilemappingtable/i;
  var siteBudget = 500, siteWindow = 0;
  function siteUrl(raw) {
    try {
      var u = new URL(raw);
      if (u.protocol === "http:" || u.protocol === "https:") return (u.origin + u.pathname).slice(0, 200);
    } catch (e) {}
    return String(raw).split(/[?#]/)[0].slice(0, 200);
  }
  function parseFrame(line) {
    var text = String(line).replace(/^\s+|\s+$/g, ""), name = "", where = text, match;
    if (/^at\s/.test(text)) {
      // V8: "at name (url:line:column)" or "at url:line:column".
      var body = text.replace(/^at\s+/, "");
      match = /^(.*?)\s*\((.*)\)$/.exec(body);
      if (match) { name = match[1].replace(/^(?:async|new)\s+/, ""); where = match[2]; } else where = body;
    } else {
      // JavaScriptCore: "name@url:line:column", or a bare location.
      var split = text.indexOf("@");
      if (split >= 0) { name = text.slice(0, split); where = text.slice(split + 1); }
    }
    match = /^(.*):(\d+):(\d+)$/.exec(where);
    if (!match || !match[1] || match[1].indexOf("[native code]") >= 0) return "";
    if (own(match[1]) || match[1].indexOf("cinderdeck-excel-probe.js") >= 0 || OFFICE_FRAME.test(match[1])) return "";
    return name.slice(0, 80) + "@" + siteUrl(match[1]) + ":" + match[2] + ":" + match[3];
  }
  function callSite() {
    if (!armed) return "";
    var current = now();
    if (current - siteWindow >= 1000) { siteWindow = current; siteBudget = 500; }
    if (siteBudget <= 0) return "";
    siteBudget--;
    var stack = new Error().stack;
    if (typeof stack !== "string") return "";
    var lines = stack.split("\n");
    for (var i = 0; i < lines.length && i < 40; i++) {
      var site = parseFrame(lines[i]);
      if (site) return site;
    }
    return "";
  }

  // Office.js: request batches and their round trips to the host.
  var contexts = typeof WeakMap === "function" ? new WeakMap() : null, internalContexts = typeof WeakSet === "function" ? new WeakSet() : null;
  var rawExcelRun = null, runSequence = 0, officeHooked = false;
  function internalExcelRun(batch) {
    var runner = rawExcelRun || (g.Excel && g.Excel.run);
    if (typeof runner !== "function") return Promise.reject(problem("unsupported", "This page does not have the Excel Office.js runtime loaded."));
    activeRuns++;
    var finished = function () { activeRuns--; };
    try {
      return settle(runner.call(g.Excel, function (context) {
      try { if (internalContexts && context && typeof context === "object") internalContexts.add(context); } catch (e) {}
        return batch(context);
      }), finished, finished);
    } catch (error) { finished(); throw error; }
  }
  var extendedSet = false, extendedPrevious;
  // Statement-level error detail costs Office.js time, so it is on only while collecting.
  function applyExtended() {
    try {
      var config = g.OfficeExtension && g.OfficeExtension.config;
      if (!config) return;
      if (armed && !extendedSet) { extendedPrevious = config.extendedErrorLogging; config.extendedErrorLogging = true; extendedSet = true; }
      else if (!armed && extendedSet) { config.extendedErrorLogging = extendedPrevious; extendedSet = false; }
    } catch (e) {}
  }
  function lowerFirst(value) { var name = String(value || "method"); return (name.charAt(0).toLowerCase() + name.slice(1)).slice(0, 120); }
  // Reads the queued request without changing it. Office.js keeps it in private fields, so
  // an unfamiliar shape reports only a count.
  function describeActions(context) {
    if (!context || !("m_pendingRequest" in context)) return null;
    var request = context.m_pendingRequest;
    if (request === null || request === undefined) return { count: 0, summary: armed ? { total: 0, reads: 0, writes: 0, methods: 0, loadAll: 0, top: [] } : null };
    var list = request.m_actions || request._actions;
    if (!list || typeof list.length !== "number") return null;
    var total = list.length;
    if (!armed) return { count: total, summary: null };
    var summary = { total: total, reads: 0, writes: 0, methods: 0, loadAll: 0, top: [] }, names = {}, shaped = 0;
    var paths = request.m_referencedObjectPaths || request.m_instantiatedObjectPaths || null;
    for (var i = 0; i < total && i < 200; i++) {
      var action = list[i], info = action && (action.actionInfo || action.m_actionInfo), label = "";
      if (!info || typeof info.ActionType !== "number") continue;
      shaped++;
      if (info.ActionType === 2) {
        var query = info.QueryInfo;
        summary.reads++;
        var sel = query && query.Select, exp = query && query.Expand, wildcard = false;
        if (sel && sel.length) {
          for (var si = 0; si < sel.length; si++) if (/^(?:\*|\$all|.*\/\*)$/.test(String(sel[si]))) { wildcard = true; break; }
        }
        if (!query || wildcard || !((sel && sel.length) || (exp && exp.length))) summary.loadAll++;
        label = "load";
      } else if (info.ActionType === 3) {
        var operation = typeof action.operationType === "number" ? action.operationType : action.m_operationType;
        summary.methods++;
        if (action.isWriteOperation === true || (typeof operation === "number" && operation !== 1)) summary.writes++;
        label = lowerFirst(info.Name);
      } else if (info.ActionType === 4 || info.ActionType === 7) {
        summary.writes++;
        label = info.ActionType === 4 ? "set " + lowerFirst(info.Name) : "set";
      } else if (info.ActionType === 1 && paths) {
        var path = paths[info.ObjectPathId], pathInfo = path && (path.objectPathInfo || path.m_objectPathInfo);
        if (pathInfo && pathInfo.ObjectPathType === 3 && pathInfo.Name) { summary.methods++; label = lowerFirst(pathInfo.Name); }
      }
      if (label) names[label] = (names[label] || 0) + 1;
    }
    if (total && !shaped) return { count: total, summary: null };
    var keys = Object.keys(names).sort(function (a, b) { return names[b] - names[a] || (a < b ? -1 : 1); });
    for (var k = 0; k < keys.length && k < 8; k++) summary.top.push({ name: keys[k], count: names[keys[k]] });
    return { count: total, summary: summary };
  }
  function instrumentOffice() {
    var extension = g.OfficeExtension;
    var proto = extension && extension.ClientRequestContext && extension.ClientRequestContext.prototype;
    if (proto && typeof proto.sync === "function" && !proto.sync.__cinderdeck) {
      var sync = proto.sync;
      var wrappedSync = function () {
        var isInternal = false;
        try { isInternal = !!(internalContexts && internalContexts.has(this)); } catch (e) {}
        if (isInternal) return sync.apply(this, arguments);
        var described = null, site = "";
        try { described = describeActions(this); } catch (e) {}
        try { site = callSite(); } catch (e) {}
        var run = null;
        try { run = contexts ? contexts.get(this) : null; } catch (e) {}
        if (run) run.syncs++;
        var t0 = now();
        pendingSyncs++;
        var done = function (ok, error) {
          pendingSyncs = Math.max(0, pendingSyncs - 1);
          try {
            var event = { k: "sync", t0: t0, t1: now(), n: run ? "run " + run.id : "", ok: ok, x: ok ? "" : code(error) };
            if (run) event.r = run.id;
            if (described) { if (described.count) event.c = described.count; if (described.summary) event.a = described.summary; }
            if (site) event.st = site;
            if (!ok) { var debug = debugOf(error); if (debug) event.d = debug; }
            push(event);
          } catch (e) {}
        };
        var result;
        try { result = sync.apply(this, arguments); } catch (error) { done(false, error); throw error; }
        return settle(result, function () { done(true); }, function (error) { done(false, error); });
      };
      wrappedSync.__cinderdeck = true;
      proto.sync = wrappedSync;
    }
    ["Excel", "Word", "PowerPoint", "OneNote", "Visio"].forEach(function (host) {
      var ns = g[host];
      if (!ns || typeof ns.run !== "function" || ns.run.__cinderdeck) return;
      var run = ns.run;
      if (host === "Excel" && !rawExcelRun) rawExcelRun = run;
      var wrappedRun = function () {
        var args = Array.prototype.slice.call(arguments), index = args.length - 1, batch = args[index];
        if (typeof batch !== "function") return run.apply(this, arguments);
        activeRuns++;
        var info = { id: ++runSequence, syncs: 0 }, t0 = now();
        args[index] = function (context) {
          try { if (contexts && context && typeof context === "object") contexts.set(context, info); } catch (e) {}
          return batch.apply(this, arguments);
        };
        var finish = function (ok, error) {
          activeRuns--;
          try { push({ k: "run", t0: t0, t1: now(), n: host + " run " + info.id, r: info.id, c: info.syncs, ok: ok, x: ok ? "" : code(error) }); } catch (e) {}
        };
        var result;
        try { result = run.apply(this, args); } catch (error) { finish(false, error); throw error; }
        return settle(result, function () { finish(true); }, function (error) { finish(false, error); });
      };
      wrappedRun.__cinderdeck = true;
      try { ns.run = wrappedRun; } catch (e) {}
    });
    applyExtended();
    if (g.Office && typeof g.Office.onReady === "function" && !officeHooked) {
      officeHooked = true;
      try {
        g.Office.onReady().then(function (info) {
          var diagnostics = null;
          try { diagnostics = g.Office.context && g.Office.context.diagnostics; } catch (e) {}
          office = [info && info.host, (info && info.platform) || (diagnostics && diagnostics.platform), diagnostics && diagnostics.version].filter(Boolean).join(" ");
          push({ k: "ready", t: now(), x: office });
          instrumentOffice();
        });
      } catch (e) {}
    }
  }
  instrumentOffice();
  var officePolls = 0, officeTimer = setInterval(function () {
    instrumentOffice();
    if (++officePolls > 120) clearInterval(officeTimer);
  }, 250);

  // Network: status and failures from fetch/XHR; phases and sizes from Resource Timing.
  function pending(delta) { pendingRequests = Math.max(0, pendingRequests + delta); }
  if (nativeFetch) {
    g.fetch = function (input, init) {
      var url = typeof input === "string" ? input : input && input.url ? input.url : String(input);
      if (own(url)) return nativeFetch(input, init);
      var method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
      var t0 = now();
      pending(1);
      var request;
      try { request = nativeFetch(input, init); } catch (error) { pending(-1); throw error; }
      return request.then(function (response) {
        pending(-1);
        try { var length = Number(response.headers && response.headers.get ? response.headers.get("content-length") : NaN);
        push({ k: "fetch", t0: t0, t1: now(), n: clean(url), x: method, s: response.status, ok: response.ok, b: isFinite(length) && length >= 0 ? length : undefined });
        } catch (ignored) {}
        return response;
      }, function (error) {
        pending(-1);
        try { push({ k: "fetch", t0: t0, t1: now(), n: clean(url), x: method + " " + scrub(describe(error), 1000), s: 0, ok: false }); } catch (ignored) {}
        throw error;
      });
    };
  }
  if (typeof XMLHttpRequest === "function") {
    var open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__cinderdeck = { m: String(method).toUpperCase(), u: String(url) };
      return open.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      var info = this.__cinderdeck, xhr = this;
      if (info && !own(info.u)) {
        var t0 = now();
        pending(1);
        var done = false;
        var finish = function () {
          if (done) return;
          done = true;
          pending(-1);
          try { xhr.removeEventListener("loadend", finish); } catch (ignored) {}
          try {
          var length = Number(xhr.getResponseHeader && xhr.getResponseHeader("content-length"));
          push({ k: "xhr", t0: t0, t1: now(), n: clean(info.u), x: info.m, s: xhr.status, ok: xhr.status >= 200 && xhr.status < 400, b: isFinite(length) && length >= 0 ? length : undefined });
          } catch (ignored) {}
        };
        xhr.addEventListener("loadend", finish);
        try { return send.apply(this, arguments); } catch (error) { finish(); throw error; }
      }
      return send.apply(this, arguments);
    };
  }
  function phases(entry) {
    var part = function (label, a, b) { return a > 0 && b >= a ? label + "=" + Math.round(b - a) : ""; };
    return [
      entry.initiatorType || entry.entryType,
      part("dns", entry.domainLookupStart, entry.domainLookupEnd),
      part("connect", entry.connectStart, entry.connectEnd),
      part("tls", entry.secureConnectionStart, entry.connectEnd),
      part("ttfb", entry.requestStart, entry.responseStart),
      part("download", entry.responseStart, entry.responseEnd),
      entry.transferSize === 0 && entry.decodedBodySize > 0 ? "cache" : ""
    ].filter(Boolean).join(" ");
  }
  function observe(type, handle) {
    try {
      if (typeof PerformanceObserver !== "function") return false;
      new PerformanceObserver(function (list) { list.getEntries().forEach(handle); }).observe({ type: type, buffered: true });
      return true;
    } catch (e) { return false; }
  }
  try { if (perf && perf.setResourceTimingBufferSize) perf.setResourceTimingBufferSize(1000); } catch (e) {}
  observe("resource", function (entry) {
    if (own(entry.name)) return;
    push({ k: "resource", t0: at(entry.startTime), t1: at(entry.responseEnd || entry.startTime + entry.duration), n: clean(entry.name), x: phases(entry), b: entry.transferSize || 0 });
  });
  observe("navigation", function (entry) {
    var detail = [phases(entry), "domContentLoaded=" + Math.round(entry.domContentLoadedEventEnd), "load=" + Math.round(entry.loadEventEnd)].join(" ");
    push({ k: "navigation", t0: at(entry.startTime), t1: at(entry.loadEventEnd || entry.duration), n: clean(entry.name), x: detail, b: entry.transferSize || 0 });
  });
  observe("paint", function (entry) { push({ k: "paint", t: at(entry.startTime), n: entry.name }); });
  observe("mark", function (entry) { push({ k: "mark", t: at(entry.startTime), n: entry.name }); });
  observe("measure", function (entry) { push({ k: "measure", t0: at(entry.startTime), t1: at(entry.startTime + entry.duration), n: entry.name }); });
  var hasLongTasks = observe("longtask", function (entry) {
    if (armed && entry.duration > 50) push({ k: "jank", t0: at(entry.startTime), t1: at(entry.startTime + entry.duration), x: "longtask" });
  });

  // Console and failures. Blackbox this script in Web Inspector to keep original call sites.
  // Console capture must not execute user getters or toJSON hooks.
  function describeConsole(value) {
    if (value === null || typeof value !== "object") return typeof value === "function" ? "[Function]" : String(value);
    var budget = armed ? 48 : 8;
    function copy(input, depth) {
      if (input === null || typeof input !== "object") return typeof input === "function" ? "[Function]" : input;
      if (depth > 3 || budget <= 0) return "[Object]";
      if (typeof ArrayBuffer === "function" && ArrayBuffer.isView && ArrayBuffer.isView(input)) return "[ArrayBuffer view]";
      if (Array.isArray(input) && input.length > budget) return "[Array(" + input.length + ")]";
      var output = Array.isArray(input) ? [] : Object.create(null), keys = Object.keys(input);
      if (depth === 0 && Object.getOwnPropertyDescriptor(input, "message") && keys.indexOf("message") < 0) keys.unshift("message");
      for (var i = 0; i < keys.length && budget > 0; i++) {
        budget--;
        var key = keys[i], descriptor = Object.getOwnPropertyDescriptor(input, key);
        output[key] = secretKey.test(key) ? "[redacted]" : descriptor && "value" in descriptor ? copy(descriptor.value, depth+1) : "[Getter]";
      }
      return output;
    }
    return JSON.stringify(copy(value, 0));
  }
  ["log", "info", "warn", "error", "debug"].forEach(function (level) {
    var original = g.console && g.console[level];
    if (typeof original !== "function") return;
    g.console[level] = function () {
      try {
        push({ k: "console", t: now(), l: level, x: scrub(Array.prototype.slice.call(arguments, 0, 10).map(describeConsole).join(" "), 2000) });
      } catch (e) {}
      return original.apply(this, arguments);
    };
  });
  if (typeof g.addEventListener === "function") {
    g.addEventListener("error", function (event) {
      push({ k: "error", t: now(), x: scrub(describe(event.error || event.message), 2000), n: event.filename ? clean(event.filename) + ":" + event.lineno : "" });
    });
    g.addEventListener("unhandledrejection", function (event) { push({ k: "error", t: now(), x: "Unhandled rejection: " + scrub(describe(event.reason), 2000) }); });
  }

  // Main-thread stalls where there is no Long Tasks API (WebKit): timer drift beyond
  // 50 ms while visible.
  if (!hasLongTasks) {
    var tick = perf ? perf.now() : 0;
    setInterval(function () {
      if (!perf) return;
      var current = perf.now(), lag = current - tick - 100;
      if (armed && lag > 50 && (!doc || doc.visibilityState === "visible")) push({ k: "jank", t0: at(tick + 100), t1: at(current), x: "timer-drift" });
      tick = current;
    }, 100);
  }

  // Delivery. While a collector is armed, events leave shortly after they happen and a
  // heartbeat keeps delivery times current; idle pages only hold the channel open. Without
  // the channel the page polls instead.
  function envelope(events, droppedCount) {
    var message = {
      v: VERSION, sent: now(), dropped: droppedCount, events: events,
      client: { id: clientId, page: clean(g.location.href).slice(0, 512), title: doc ? String(doc.title).slice(0, 200) : "", office: office, loadedAfter: loadedAfter, pendingSyncs: pendingSyncs, pendingRequests: pendingRequests, visible: !doc || doc.visibilityState !== "hidden", commands: commandsAllowed, version: VERSION }
    };
    if (token) message.token = token;
    return message;
  }
  function post(url, body, keepalive, signal) {
    var options = { method: "POST", body: body, credentials: "omit", cache: "no-store", keepalive: !!keepalive, headers: { "content-type": "text/plain", "x-cinderdeck-probe": "1" } };
    if (signal) options.signal = signal;
    var call;
    try { call = nativeFetch(url, options); } catch (error) { return Promise.reject(error); }
    return call.then(function (response) {
      if (response.ok) return response.json();
      var failure = new Error(String(response.status));
      failure.reset = response.status === 409;
      throw failure;
    });
  }
  // Cinderdeck no longer recognizes this page's token: start over as a new client.
  function rotate() {
    clientId = newId();
    token = null;
    results = [];
    if (channelWatchdog !== null) { clearTimeout(channelWatchdog); channelWatchdog = null; }
    if (channelController) { try { channelController.abort(); } catch (e) {} channelController = null; }
    channelGeneration++;
    channelBusy = false;
    if (api) api.clientId = clientId;
    if (channelOn && !reloadPending) setTimeout(channel, 0);
  }
  function setArmed(next) {
    if (next === armed) return;
    armed = next;
    applyExtended();
    if (armed) soon(0);
  }
  function adopt(reply) {
    if (!reply) return;
    if (typeof reply.token === "string" && reply.token) token = reply.token;
    setArmed(!!reply.armed);
    if (reply.channel === true && !channelOn && now() >= channelRetryAt) { channelOn = true; channelFailures = 0; channel(); }
  }
  function soon(delay) {
    var due = Date.now() + delay;
    if (timer !== null && timerAt <= due) return;
    if (timer !== null) clearTimeout(timer);
    timerAt = due;
    timer = setTimeout(function () { timer = null; flush(); }, delay);
  }
  function schedule() {
    if (armed && queued) soon(queued >= 200 ? 0 : 100);
    else if (!channelOn) soon(armed ? 250 : backoff);
    else if (armed) soon(2000);
  }
  // JSON wire budgets are UTF-8 bytes. Count without allocating an encoded buffer.
  function bytesOf(text) {
    var bytes = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c < 128) bytes++;
      else if (c < 2048) bytes += 2;
      else if (c >= 55296 && c <= 56319 && text.charCodeAt(i+1) >= 56320 && text.charCodeAt(i+1) <= 57343) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }
  function takeBatch() {
    if (!armed || !queued) return [];
    var MAX_BATCH_BYTES = 400000;
    var batch = [], bytes = bytesOf(JSON.stringify(envelope([], dropped))) + 64;
    while (queued && batch.length < 500) {
      var next = ring[ringHead], encoded = "";
      try { encoded = JSON.stringify(next); } catch (e) { shift(); dropped++; continue; }
      var size = bytesOf(encoded);
      if (bytes + size + 1 > MAX_BATCH_BYTES) {
        if (batch.length) break;
        shift(); dropped++; continue;
      }
      batch.push(shift());
      bytes += size + 1;
    }
    return batch;
  }
  function flush(done) {
    if (inflight || !nativeFetch) { if (done) done(false, 0); return; }
    inflight = true;
    if (timer !== null) { clearTimeout(timer); timer = null; }
    var events = takeBatch(), reported = dropped;
    var message = envelope(events, reported), success = false;
    if (queued) message.backlog = true;
    var body = JSON.stringify(message);
    post(eventsEndpoint, body, bytesOf(body) < 60000).then(function (reply) {
      success = true;
      dropped = Math.max(0, dropped - reported);
      backoff = 1000;
      adopt(reply);
    }, function (error) {
      if (events.length) restore(events);
      if (error && error.reset) rotate();
      else { setArmed(false); backoff = Math.min(backoff * 2, 10000); }
    }).then(function () {
      inflight = false;
      if (done) done(success, events.length);
      var waiting = flushWaiters;
      flushWaiters = [];
      for (var i = 0; i < waiting.length; i++) waiting[i](success);
      schedule();
    });
  }
  // Resolves once everything queued at the call has been sent.
  function flushNow() {
    return new Promise(function (resolve, reject) {
      // Freeze the target count. New activity must not keep a flush alive forever.
      var remaining = queued;
      var attempt = function (ok) {
        if (ok === false) return reject(problem("flush_failed", "Telemetry delivery failed."));
        if (inflight) { flushWaiters.push(attempt); return; }
        flush(function (sent, count) {
          if (!sent || (!count && remaining > 0)) return reject(problem("flush_failed", "Telemetry delivery did not complete."));
          remaining -= count;
          if (remaining > 0) attempt();
          else resolve();
        });
      };
      attempt();
    });
  }
  function channel() {
    if (channelBusy || commandActive || !channelOn || !nativeFetch || reloadPending) return;
    channelBusy = true;
    var generation = ++channelGeneration, finished = false;
    var sending = results.splice(0, results.length);
    var message = envelope([], 0);
    message.results = sending;
    message.waitMs = 20000;
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    channelController = controller;
    var failed = function (error) {
      if (finished || generation !== channelGeneration) return;
      finished = true;
      clearTimeout(watchdog);
      if (channelWatchdog === watchdog) channelWatchdog = null;
      if (channelController === controller) channelController = null;
      channelBusy = false;
      results = sending.concat(results).slice(0, 16);
      if (error && error.reset) { rotate(); return; }
      channelFailures++;
      if (channelFailures >= 3) {
        // This dev server does not carry the channel: poll, and try it again later.
        channelOn = false;
        channelFailures = 0;
        channelRetryAt = now() + 30000;
        schedule();
        return;
      }
      setTimeout(channel, Math.min(500 * Math.pow(2, channelFailures), 10000));
    };
    var watchdog = setTimeout(function () {
      if (controller) controller.abort();
      failed(null);
    }, 30000);
    channelWatchdog = watchdog;
    post(channelEndpoint, JSON.stringify(message), false, controller ? controller.signal : null).then(function (reply) {
      if (finished || generation !== channelGeneration) return;
      finished = true;
      clearTimeout(watchdog);
      if (channelWatchdog === watchdog) channelWatchdog = null;
      if (channelController === controller) channelController = null;
      channelBusy = false;
      channelFailures = 0;
      adopt(reply);
      var commands = reply && reply.commands;
      if (commands && commands.length) runCommands(commands.slice(0, 4), 0);
      else channel();
    }, failed);
  }

  // Commands: a fixed set, one at a time, each bounded in time and size.
  function problem(code, message) { return { probe: true, code: code, message: message }; }
  function failure(error) {
    if (error && error.probe === true) return { code: error.code, message: error.message };
    if (error && error.name === "EvalError") return { code: "eval_blocked", message: "This page's Content Security Policy does not allow evaluating code. Add 'unsafe-eval' to script-src in the development build." };
    var debug = debugOf(error);
    var detail = debug && debug.location ? " at " + debug.location : "";
    return { code: String((error && error.code) || "failed").slice(0, 80), message: scrub(describe(error) + detail, 2000) };
  }
  function clampInt(value, minimum, maximum, fallback) {
    var number = Math.floor(Number(value));
    return isFinite(number) ? Math.max(minimum, Math.min(maximum, number)) : fallback;
  }
  function bounded(value) {
    var json;
    try { json = JSON.stringify(value); } catch (e) { throw problem("too_large", "The result could not be serialized."); }
    if (json !== undefined && bytesOf(json) > 200000) throw problem("too_large", "The result exceeded 200 KB. Narrow the request.");
    return value;
  }
  function execute(command, next) {
    var started = now(), finished = false, id = String(command && command.id), name = String(command && command.name);
    // A token refresh can restart polling while a timed-out Promise still owns the page.
    commandActive = true;
    var owner = clientId;
    var finish = function (ok, value, error) {
      if (finished) return;
      finished = true;
      var result = { id: id, ok: ok, ms: Math.round(now() - started) };
      if (ok) result.value = value; else result.error = error;
      commandActive = false;
      if (owner === clientId) results.push(result);
      next();
    };
    if (!commandsAllowed) return finish(false, null, problem("commands_disabled", "This page is not served from localhost, so it ignores commands. Tag the probe script with data-cinderdeck-commands=\"allow\" to opt in."));
    var handler = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : null;
    if (!handler) return finish(false, null, problem("unsupported", "This probe does not support the " + name + " command."));
    try {
      Promise.resolve(handler(command.args && typeof command.args === "object" ? command.args : {})).then(function (value) {
        var checked;
        try { checked = bounded(value); } catch (error) { return finish(false, null, failure(error)); }
        finish(true, checked);
      }, function (error) { finish(false, null, failure(error)); });
    } catch (error) { finish(false, null, failure(error)); }
  }
  function runCommands(list, index) {
    if (reloadPending) return deliverThenReload();
    if (index >= list.length) return channel();
    execute(list[index], function () { runCommands(list, index + 1); });
  }
  // The reload is acknowledged before it happens, so the caller is not left waiting.
  function deliverThenReload() {
    var message = envelope([], 0), reloaded = false;
    message.results = results.splice(0, results.length);
    message.waitMs = 0;
    var go = function () { if (reloaded) return; reloaded = true; try { g.location.reload(); } catch (e) {} };
    setTimeout(go, 1500);
    post(channelEndpoint, JSON.stringify(message), true).then(go, go);
  }

  function requireExcel() {
    if (!g.Excel || typeof g.Excel.run !== "function") throw problem("unsupported", "Excel.run is not available in this page. Open the add-in inside Excel and wait for Office.onReady.");
  }
  function supported(version) {
    try { return !!g.Office.context.requirements.isSetSupported("ExcelApi", version); } catch (e) { return false; }
  }
  var API_VERSIONS = ["1.19", "1.18", "1.17", "1.16", "1.15", "1.14", "1.13", "1.12", "1.11", "1.10", "1.9", "1.8", "1.7", "1.6", "1.5", "1.4", "1.3", "1.2", "1.1"];
  function apiVersion() {
    for (var i = 0; i < API_VERSIONS.length; i++) if (supported(API_VERSIONS[i])) return API_VERSIONS[i];
    return "";
  }
  function officeContext(key) {
    try {
      var context = g.Office && g.Office.context, diagnostics = context && context.diagnostics;
      return String((diagnostics && diagnostics[key]) || (context && context[key]) || "").slice(0, 100);
    } catch (e) { return ""; }
  }
  function documentName() {
    try {
      var url = String(g.Office.context.document.url || "");
      return url.split(/[\\\/]/).pop().slice(0, 500);
    } catch (e) { return ""; }
  }
  function short(value, limit) { return value === null || value === undefined ? "" : String(value).slice(0, limit || 500); }
  function cell(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") return isFinite(value) ? value : String(value);
    if (typeof value === "boolean") return value;
    return String(value).slice(0, 1000);
  }
  function cellText(value) { return value === null || value === undefined ? "" : String(value).slice(0, 1000); }
  function sheetOf(address) {
    var bang = address.lastIndexOf("!");
    return bang > 0 ? address.slice(0, bang).replace(/^'|'$/g, "").replace(/''/g, "'") : "";
  }
  var RANGE_PROPERTIES = { values: "values", formulas: "formulas", numberFormats: "numberFormat", valueTypes: "valueTypes", text: "text" };
  function rangeData(range, fields, totalRows, totalColumns) {
    var address = short(range.address), sheet = sheetOf(address);
    var data = { address: address, rowCount: range.rowCount, columnCount: range.columnCount, totalRows: totalRows, totalColumns: totalColumns, truncated: range.rowCount < totalRows || range.columnCount < totalColumns };
    if (sheet) data.sheetName = sheet.slice(0, 500);
    for (var f = 0; f < fields.length; f++) {
      var grid = range[RANGE_PROPERTIES[fields[f]]], convert = fields[f] === "values" ? cell : cellText;
      if (!grid || typeof grid.length !== "number") { data.truncated = true; continue; }
      var rows = [];
      for (var r = 0; r < grid.length && r < 500; r++) {
        var row = [];
        for (var c = 0; grid[r] && c < grid[r].length && c < 100; c++) {
          var value = grid[r][c];
          if (typeof value === "string" && value.length > 1000) data.truncated = true;
          row.push(convert(value));
        }
        rows.push(row);
      }
      data[fields[f]] = rows;
    }
    return data;
  }
  // One Excel.run and two round trips: collections first, then what depends on them.
  function workbookSnapshot(args) {
    requireExcel();
    var previewRows = clampInt(args.previewRows, 1, 500, 20), previewColumns = clampInt(args.previewColumns, 1, 100, 12);
    var attempt = function (withSelection, withNames) {
      return internalExcelRun(function (context) {
        var workbook = context.workbook, has13 = supported("1.3"), has14 = supported("1.4"), has17 = supported("1.7");
        if (has17) workbook.load("name");
        var application = workbook.application;
        application.load("calculationMode");
        var sheets = workbook.worksheets;
        sheets.load("items/name,items/id,items/visibility,items/position");
        var active = sheets.getActiveWorksheet();
        active.load("name");
        var tables = workbook.tables;
        tables.load(has13 ? "items/name,items/id,items/showHeaders,items/showTotals" : "items/name,items/id");
        var names = has14 && withNames ? workbook.names : null;
        if (names) names.load(has17 ? "items/name,items/type,items/value,items/formula,items/scope" : "items/name,items/type,items/value,items/scope");
        var selection = withSelection ? workbook.getSelectedRange() : null;
        if (selection) selection.load("address,rowCount,columnCount");
        return context.sync().then(function () {
          var sheetItems = sheets.items.slice(0, 100), tableItems = tables.items.slice(0, 100), nameItems = names ? names.items.slice(0, 200) : [];
          var warnings = [], localNames = [];
          if (!names) warnings.push(has14 ? "Defined names could not be loaded." : "Defined names require ExcelApi 1.4.");
          if (!withSelection) warnings.push("The selection could not be read as a range.");
          if (sheets.items.length > sheetItems.length) {
            warnings.push("Showing 100 of " + sheets.items.length + " sheets, including the active sheet.");
            if (!sheetItems.some(function (sheet) { return sheet.name === active.name; })) {
              for (var index = 100; index < sheets.items.length; index++) {
                if (sheets.items[index].name === active.name) { sheetItems[99] = sheets.items[index]; break; }
              }
            }
          }
          if (tables.items.length > tableItems.length) warnings.push("Showing 100 of " + tables.items.length + " tables.");
          var used = sheetItems.map(function (sheet) {
            if (names && sheet.names && typeof sheet.names.load === "function") {
              var local = sheet.names;
              local.load(has17 ? "items/name,items/type,items/value,items/formula" : "items/name,items/type,items/value");
              localNames.push({ sheet: sheet, names: local });
            }
            var range = has14 ? sheet.getUsedRangeOrNullObject(true) : sheet.getUsedRange(true);
            range.load("address,rowCount,columnCount");
            return range;
          });
          var tableParts = tableItems.map(function (table) {
            var range = table.getRange(), sheet = table.worksheet, columns = table.columns;
            range.load("address,rowCount");
            sheet.load("name");
            columns.load("items/name");
            return { range: range, sheet: sheet, columns: columns };
          });
          var nameSheets = nameItems.map(function (item) {
            if (item.scope !== "Worksheet") return null;
            var sheet = item.worksheetOrNullObject;
            sheet.load("name");
            return sheet;
          });
          var preview = null;
          if (selection) {
            var columns = Math.min(selection.columnCount, previewColumns);
            var rows = Math.min(selection.rowCount, previewRows, Math.max(1, Math.floor(5000 / Math.max(1, columns))));
            preview = rows < selection.rowCount || columns < selection.columnCount ? selection.getCell(0, 0).getResizedRange(rows - 1, columns - 1) : selection;
            preview.load("address,rowCount,columnCount,values,formulas");
          }
          return context.sync().then(function () {
            var nameCount = names ? names.items.length : 0, workbookCount = nameItems.length;
            localNames.forEach(function (local) {
              nameCount += local.names.items.length;
              for (var i = 0; i < local.names.items.length && nameItems.length < 200; i++) {
                nameItems.push(local.names.items[i]);
                nameSheets.push(local.sheet);
              }
            });
            if (nameCount > nameItems.length) warnings.push("Showing 200 of " + nameCount + " defined names on the inspected sheets and workbook.");
            if (tableParts.some(function (part) { return part.columns.items.length > 64; })) warnings.push("Table columns are limited to the first 64.");
            var result = {
              workbookName: has17 ? short(workbook.name) : documentName(),
              host: officeContext("host") || "Excel",
              platform: officeContext("platform"),
              version: officeContext("version"),
              excelApiVersion: apiVersion(),
              calculationMode: short(application.calculationMode, 100),
              activeSheet: short(active.name),
              sheets: sheetItems.map(function (sheet, index) {
                var range = used[index], empty = range.isNullObject === true;
                var entry = { id: short(sheet.id), name: short(sheet.name), visibility: short(sheet.visibility, 100), position: sheet.position, usedRangeAddress: empty ? null : short(range.address) };
                if (!empty) { entry.rowCount = range.rowCount; entry.columnCount = range.columnCount; }
                return entry;
              }),
              selection: preview ? rangeData(preview, ["values", "formulas"], selection.rowCount, selection.columnCount) : null,
              tables: tableItems.map(function (table, index) {
                var part = tableParts[index], header = has13 && table.showHeaders === false ? 0 : 1, totals = has13 && table.showTotals === true ? 1 : 0;
                return {
                  id: short(table.id), name: short(table.name), sheetName: short(part.sheet.name), address: short(part.range.address),
                  rowCount: Math.max(0, part.range.rowCount - header - totals), headerCount: header,
                  columns: part.columns.items.slice(0, 64).map(function (column) { return short(column.name); })
                };
              }),
              namedItems: nameItems.map(function (item, index) {
                var entry = { name: short(item.name), type: short(item.type, 100), scope: index >= workbookCount ? "Worksheet" : short(item.scope, 100) };
                if (has17 && item.formula !== undefined && item.formula !== null) entry.formula = short(typeof item.formula === "string" ? item.formula : describe(item.formula), 4000);
                if (item.value !== undefined && item.value !== null) entry.value = short(typeof item.value === "string" ? item.value : describe(item.value), 4000);
                if ((typeof item.value === "string" && item.value.length > 4000) || (has17 && typeof item.formula === "string" && item.formula.length > 4000)) {
                  if (warnings.indexOf("Long defined names were clipped.") < 0) warnings.push("Long defined names were clipped.");
                }
                var sheet = nameSheets[index];
                if (sheet && (index >= workbookCount || sheet.isNullObject !== true)) entry.sheetName = short(sheet.name);
                return entry;
              }),
              capturedAt: now()
            };
            // Leave room in the byte budget for omission notices.
            var large = function () { return bytesOf(JSON.stringify(result)) > 195000; };
            if (large() && result.selection) {
              delete result.selection.values;
              delete result.selection.formulas;
              result.selection.truncated = true;
              warnings.push("Selection values and formulas omitted to fit the response.");
            }
            if (large() && result.namedItems.length) {
              do { result.namedItems.length = Math.floor(result.namedItems.length / 2); } while (result.namedItems.length && large());
              warnings.push("Response size limited defined names to " + result.namedItems.length + " of " + nameCount + ".");
            }
            if (large()) {
              result.tables.forEach(function (table) { table.columns = table.columns.slice(0, 8); });
              warnings.push("Response size limited table columns to eight.");
            }
            if (warnings.length) { result.truncated = true; result.warnings = warnings; }
            return result;
          });
        });
      });
    };
    // A chart or shape selection has no range; the rest of the snapshot is still useful.
    return attempt(true, true).then(null, function (error) {
      if (error && error.probe === true) throw error;
      // A failed Office batch invalidates its proxies. Retry in fresh contexts,
      // independently omitting selection and optional defined names.
      return attempt(false, true).then(null, function () {
        return attempt(true, false).then(null, function () {
          return attempt(false, false).then(null, function () { throw error; });
        });
      });
    });
  }
  function readRange(args) {
    requireExcel();
    var fields = [], requested = Array.isArray(args.include) && args.include.length ? args.include : ["values"];
    for (var i = 0; i < requested.length; i++) if (Object.prototype.hasOwnProperty.call(RANGE_PROPERTIES, requested[i]) && fields.indexOf(requested[i]) < 0) fields.push(requested[i]);
    var maxRows = clampInt(args.previewRows, 1, 500, 500), maxColumns = clampInt(args.previewColumns, 1, 100, 100);
    return internalExcelRun(function (context) {
      var workbook = context.workbook, range, sheetName = typeof args.sheetName === "string" ? args.sheetName : "";
      if (typeof args.name === "string" && args.name) {
        range = (sheetName ? workbook.worksheets.getItem(sheetName).names : workbook.names).getItem(args.name).getRange();
      } else if (typeof args.address === "string" && args.address) {
        var address = args.address, bang = address.lastIndexOf("!");
        if (bang > 0) { sheetName = sheetName || sheetOf(address); address = address.slice(bang + 1); }
        range = (sheetName ? workbook.worksheets.getItem(sheetName) : workbook.worksheets.getActiveWorksheet()).getRange(address);
      } else range = workbook.getSelectedRange();
      range.load("address,rowCount,columnCount");
      return context.sync().then(function () {
        // At most 5,000 cells (and within requested preview bounds), kept from the top-left corner.
        var totalRows = range.rowCount, totalColumns = range.columnCount;
        var columns = Math.min(totalColumns, maxColumns), rows = Math.min(totalRows, maxRows, Math.max(1, Math.floor(5000 / Math.max(1, columns))));
        var clipped = rows < totalRows || columns < totalColumns ? range.getCell(0, 0).getResizedRange(rows - 1, columns - 1) : range;
        clipped.load(["address", "rowCount", "columnCount"].concat(fields.map(function (field) { return RANGE_PROPERTIES[field]; })).join(","));
        return context.sync().then(function () {
          var data = rangeData(clipped, fields, totalRows, totalColumns);
          var droppable = ["text", "valueTypes", "numberFormats", "formulas"];
          for (var d = 0; d < droppable.length && bytesOf(JSON.stringify(data)) > 195000; d++) {
            if (data[droppable[d]]) { delete data[droppable[d]]; data.truncated = true; }
          }
          return data;
        });
      });
    });
  }

  var INTERESTING = "button,a[href],input,select,textarea,label,h1,h2,h3,h4,h5,h6,p,li,td,th,img,form,dialog,summary,[role],[aria-label],[data-testid]";
  var STRIPPED = "script,style,noscript,template,iframe,object,embed,link,input[type=password]";
  function tagOf(element) { return String((element && element.tagName) || "").toLowerCase(); }
  function elementText(element) {
    var tag = tagOf(element);
    if (tag === "input" || tag === "textarea" || tag === "select") {
      // Field values can be credentials or workbook data; describe the field instead.
      if (String(element.type || "").toLowerCase() === "password") return "";
      return scrub(element.getAttribute("aria-label") || element.getAttribute("placeholder") || element.getAttribute("name") || "", 300);
    }
    if (tag === "img") return scrub(element.getAttribute("alt") || "", 300);
    return scrub(String(element.innerText || element.textContent || "").replace(/\s+/g, " ").replace(/^ | $/g, ""), 300);
  }
  function shown(element, rect) {
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    try {
      var style = typeof g.getComputedStyle === "function" ? g.getComputedStyle(element) : null;
      return !style || (style.visibility !== "hidden" && style.display !== "none");
    } catch (e) { return true; }
  }
  function sanitizedHtml(root) {
    if (!root || typeof root.cloneNode !== "function") return "";
    var tag = tagOf(root);
    if (STRIPPED.split(",").indexOf(tag) >= 0 || (tag === "input" && String(root.type || "").toLowerCase() === "password")) return "";
    var copy = root.cloneNode(true), i;
    var removed = copy.querySelectorAll(STRIPPED);
    for (i = 0; i < removed.length; i++) if (removed[i].parentNode) removed[i].parentNode.removeChild(removed[i]);
    var all = [copy], nested = copy.querySelectorAll("*");
    for (i = 0; i < nested.length; i++) all.push(nested[i]);
    for (i = 0; i < all.length; i++) {
      var element = all[i], attributes = element.attributes ? Array.prototype.slice.call(element.attributes) : [];
      if (tagOf(element) === "textarea") element.textContent = "";
      for (var a = 0; a < attributes.length; a++) {
        var name = String(attributes[a].name).toLowerCase(), value = String(attributes[a].value);
        if (name === "value" || name === "srcdoc" || name.indexOf("on") === 0) element.removeAttribute(attributes[a].name);
        else if (/^\s*(?:data|javascript):/i.test(value)) element.setAttribute(attributes[a].name, value.replace(/^\s*(data|javascript):[\s\S]*$/i, "$1:"));
      }
    }
    return scrub(String(copy.outerHTML || ""), 20000);
  }
  function domSummary(args) {
    if (!doc || typeof doc.querySelectorAll !== "function") throw problem("unsupported", "This page has no document to inspect.");
    var selector = typeof args.selector === "string" && args.selector ? args.selector : "", matched;
    try { matched = doc.querySelectorAll(selector || INTERESTING); } catch (e) { throw problem("invalid_selector", "The selector is not valid CSS for this page."); }
    var elements = [];
    for (var i = 0; i < matched.length && elements.length < 150; i++) {
      var element = matched[i], rect = typeof element.getBoundingClientRect === "function" ? element.getBoundingClientRect() : null;
      // An explicit selector lists what it matched; the default lists what is on screen.
      if (!selector && !shown(element, rect)) continue;
      var entry = { tag: tagOf(element).slice(0, 64) };
      if (element.id) entry.id = short(element.id);
      var classes = typeof element.className === "string" ? element.className.replace(/\s+/g, " ").replace(/^ | $/g, "") : "";
      if (classes) entry.classes = classes.slice(0, 500);
      var role = element.getAttribute && element.getAttribute("role");
      if (role) entry.role = String(role).slice(0, 64);
      var label = elementText(element);
      if (label) entry.text = label;
      if (rect) entry.rect = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
      elements.push(entry);
    }
    var result = {
      title: short(doc.title), url: clean(g.location.href),
      viewport: { width: Math.max(0, Math.round(g.innerWidth || 0)), height: Math.max(0, Math.round(g.innerHeight || 0)) },
      elementCount: matched.length, elements: elements
    };
    if (args.html === true) result.html = sanitizedHtml(selector ? matched[0] : doc.body);
    return result;
  }

  // Development evaluation. The guard below catches accidental credential reads; it is
  // not a sandbox, which is why the page-level gate above decides whether commands run.
  var LEAK = /document\s*\.\s*cookie|\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b|\bgetAccessToken(?:Async)?\b|\bgetAuthContext\b/;
  function typeName(value) { return value === null ? "null" : Array.isArray(value) ? "array" : typeof value; }
  // Cycle-safe and bounded: depth 6, 200 keys, 500 items, 4,000-character strings.
  function serialize(root) {
    var ancestors = [], budget = 200000;
    function walk(value, depth) {
      var type = typeof value;
      if (budget <= 0) return "[truncated]";
      if (value === null || type === "boolean") { budget -= 5; return value; }
      if (type === "number") { budget -= 10; return isFinite(value) ? value : String(value); }
      if (type === "string") { var text = scrub(value, 4000) + (value.length > 4000 ? "..." : ""); budget -= text.length + 2; return text; }
      if (type === "undefined") return "[undefined]";
      if (type === "function") return "[Function" + (value.name ? " " + value.name : "") + "]";
      if (type !== "object") return String(value).slice(0, 200);
      if (ancestors.indexOf(value) >= 0) return "[Circular]";
      if (depth >= 6) return Array.isArray(value) ? "[Array]" : "[Object]";
      ancestors.push(value);
      try {
        var out, i;
        if (value instanceof Date) return isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
        if (typeof value.nodeType === "number" && typeof value.nodeName === "string") return "[" + value.nodeName + "]";
        if (value instanceof Error || (typeof value.message === "string" && typeof value.stack === "string")) {
          out = { name: String(value.name || "Error"), message: scrub(value.message, 4000) };
          if (value.code) out.code = String(value.code).slice(0, 160);
          var debug = debugOf(value);
          if (debug) out.debugInfo = debug;
          return out;
        }
        // Office API objects expose their loaded properties through toJSON.
        if (typeof value.toJSON === "function") {
          var json = value.toJSON();
          if (json !== value) return walk(json, depth + 1);
        }
        if (Array.isArray(value) || (typeof value.length === "number" && typeof value.BYTES_PER_ELEMENT === "number")) {
          out = [];
          for (i = 0; i < value.length && i < 500; i++) out.push(walk(value[i], depth + 1));
          if (value.length > 500) out.push("[" + (value.length - 500) + " more]");
          return out;
        }
        var keys = Object.keys(value);
        out = Object.create(null);
        for (i = 0; i < keys.length && i < 200; i++) {
          var item;
          if (secretKey.test(keys[i])) { out[keys[i]] = "[redacted]"; continue; }
          try { item = value[keys[i]]; } catch (e) { item = "[unreadable]"; }
          if (item === undefined) continue;
          budget -= keys[i].length + 3;
          out[keys[i].slice(0, 200)] = walk(item, depth + 1);
        }
        if (keys.length > 200) out["[truncated]"] = (keys.length - 200) + " more keys";
        return out;
      } catch (e) {
        return "[unserializable]";
      } finally {
        ancestors.pop();
      }
    }
    return walk(root, 0);
  }
  function compile(parameters, body) {
    try { return { run: Function.apply(null, parameters.concat([body])) }; }
    catch (error) {
      if (error && error.name === "SyntaxError") return { syntax: error };
      throw error;
    }
  }
  function evaluate(args) {
    var source = typeof args.code === "string" ? args.code : "", excel = args.mode === "excel";
    if (!source.replace(/\s+/g, "")) throw problem("invalid_request", "Code is required.");
    if (LEAK.test(source)) throw problem("blocked", "The development evaluator refuses code that reads cookies, web storage or access tokens.");
    if (excel) requireExcel();
    var parameters = excel ? ["context", "Excel", "Office"] : ["Excel", "Office"];
    var statements = "return (async function () {\n" + source + "\n}).call(this);";
    var compiled = excel ? compile(parameters, statements) : compile(parameters, "return (async function () { return (\n" + source + "\n); }).call(this);");
    // Statements are accepted where an expression was expected, as in a console.
    if (compiled.syntax && !excel) { var retry = compile(parameters, statements); if (retry.run) compiled = retry; }
    var started = now();
    var answer = function (result) { result.durationMs = Math.round(now() - started); return result; };
    var report = function (error) {
      var result = { resultType: "error", preview: scrub(describe(error), 2000), isError: true, errorMessage: scrub(describe(error), 4000) };
      var debug = debugOf(error);
      if (debug) result.debugInfo = debug;
      return answer(result);
    };
    if (!compiled.run) return report(compiled.syntax);
    var runner = compiled.run, outcome;
    try {
      outcome = excel ? g.Excel.run(function (context) { return runner.call(g, context, g.Excel, g.Office); }) : runner.call(g, g.Excel, g.Office);
    } catch (error) { return report(error); }
    return Promise.resolve(outcome).then(function (value) {
      var data = serialize(value), preview;
      try { preview = typeof data === "string" ? data : JSON.stringify(data); } catch (e) { preview = String(data); }
      var result = { resultType: typeName(value), preview: String(preview === undefined ? "undefined" : preview).slice(0, 2000) };
      if (value !== undefined) result.value = data;
      return answer(result);
    }, report);
  }

  var handlers = {
    ping: function () { return { pong: true, at: now(), version: VERSION, office: office, armed: armed, pendingSyncs: pendingSyncs, pendingRequests: pendingRequests }; },
    flush: function () { return flushNow().then(function () { return { flushed: true, at: now() }; }); },
    workbookSnapshot: workbookSnapshot,
    readRange: readRange,
    domSummary: domSummary,
    reload: function (args) {
      if (pendingSyncs > 0 && args.force !== true) throw problem("busy", pendingSyncs + " Office sync" + (pendingSyncs === 1 ? " is" : "s are") + " still running. Retry when finished, or pass force to reload anyway.");
      if (activeRuns > 0 && args.force !== true) throw problem("busy", "Office work is still running. Wait for it to finish or pass force to reload anyway.");
      reloadPending = true;
      return { reloading: true };
    },
    eval: evaluate
  };

  if (typeof g.addEventListener === "function") g.addEventListener("pagehide", function () { if (armed) flush(); });
  if (doc && typeof doc.addEventListener === "function") doc.addEventListener("visibilitychange", function () { soon(0); });
  push({ k: "probe", t: now(), x: "Probe loaded " + Math.round(loadedAfter || 0) + " ms after navigation start" });
  api = {
    version: VERSION,
    clientId: clientId,
    mark: function (name) { if (perf && perf.mark) perf.mark(String(name)); },
    measure: function (name, startMark, endMark) {
      if (!perf || !perf.measure) return;
      try {
        if (endMark !== undefined) perf.measure(String(name), String(startMark), String(endMark));
        else if (startMark !== undefined) perf.measure(String(name), String(startMark));
        else perf.measure(String(name));
      } catch (e) {}
    },
    time: function (name, task) {
      var start = String(name) + ":start";
      if (perf && perf.mark) perf.mark(start);
      var finish = function () { try { perf.measure(String(name), start); } catch (e) {} };
      try { return settle(task(), finish, finish); } catch (error) { finish(); throw error; }
    }
  };
  g.__cinderdeckProbe = api;
  flush();
})();
//# sourceURL=cinderdeck-excel-probe.js
`;
