(function () {
  "use strict";
  var C = window.CLUSTY || {};
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* Domain and TestFlight link from config.js */
  if (C.domain) $$("[data-domain]").forEach(function (el) { el.textContent = C.domain; });
  /* The HTML ships with the button and its review note visible, so it works without JavaScript.
     A valid link here wins, an empty one swaps both for the pending line. */
  var tf = typeof C.testflight === "string" ? C.testflight.trim() : "";
  var tfOk = /^https:\/\/testflight\.apple\.com\/[A-Za-z0-9\/_-]+$/.test(tf);
  $$("a[data-testflight]").forEach(function (a) { if (tfOk) a.href = tf; a.hidden = !tfOk; });
  $$("[data-testflight-note]").forEach(function (el) { el.hidden = !tfOk; });
  $$("[data-testflight-pending]").forEach(function (el) { el.hidden = tfOk; });

  /* Mobile menu */
  var nav = document.querySelector(".nav");
  var toggle = document.querySelector(".nav__toggle");
  if (nav && toggle) {
    var setMenu = function (open) {
      nav.classList.toggle("is-open", open);
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
      document.body.style.overflow = open ? "hidden" : "";
    };
    toggle.addEventListener("click", function () { setMenu(!nav.classList.contains("is-open")); });
    $$(".nav__links a, .menu-cta a").forEach(function (a) {
      a.addEventListener("click", function () { setMenu(false); });
    });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || !nav.classList.contains("is-open")) return;
      setMenu(false);
      toggle.focus();
    });
  }

  /* Copy buttons on code */
  var copyIcon = '<svg class="i-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg><svg class="i-ok" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  $$(".code").forEach(function (box) {
    var pre = box.querySelector("pre");
    if (!pre) return;
    var btn = document.createElement("button");
    btn.className = "copy";
    btn.type = "button";
    btn.setAttribute("aria-label", "Copy command");
    btn.innerHTML = copyIcon;
    box.appendChild(btn);
    btn.addEventListener("click", function () {
      var clone = pre.cloneNode(true);
      $$(".dim", clone).forEach(function (d) { d.remove(); });
      var text = clone.textContent.replace(/^\s+|\s+$/g, "");
      var done = function () {
        btn.classList.add("is-done");
        btn.setAttribute("aria-label", "Copied");
        setTimeout(function () { btn.classList.remove("is-done"); btn.setAttribute("aria-label", "Copy command"); }, 1600);
      };
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(done, function () { fallback(text); done(); });
      } else { fallback(text); done(); }
    });
  });
  function fallback(text) {
    var t = document.createElement("textarea");
    t.value = text; t.setAttribute("readonly", ""); t.style.position = "fixed"; t.style.opacity = "0";
    document.body.appendChild(t); t.select();
    try { document.execCommand("copy"); } catch (e) { /* nothing to do */ }
    t.remove();
  }

  /* Tabs (click and arrow keys, never timed) */
  /* Without JavaScript every panel shows and the tab row hides (see .js in the CSS). */
  document.documentElement.classList.add("js");
  $$("[role=tablist]").forEach(function (list) {
    var tabs = $$("[role=tab]", list);
    var select = function (tab, focus) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.setAttribute("aria-selected", on ? "true" : "false");
        t.tabIndex = on ? 0 : -1;
        var p = document.getElementById(t.getAttribute("aria-controls"));
        if (p) p.hidden = !on;
      });
      if (focus) tab.focus();
    };
    tabs.forEach(function (t, i) {
      t.addEventListener("click", function () { select(t); });
      t.addEventListener("keydown", function (e) {
        var to = e.key === "ArrowRight" ? (i + 1) % tabs.length
          : e.key === "ArrowLeft" ? (i - 1 + tabs.length) % tabs.length
          : e.key === "Home" ? 0
          : e.key === "End" ? tabs.length - 1 : -1;
        if (to < 0) return;
        e.preventDefault();
        select(tabs[to], true);
      });
    });
    var fromHash = function (scroll) {
      var hash = location.hash.replace("#", "");
      var pre = tabs.filter(function (t) { return t.getAttribute("data-key") === hash; })[0];
      if (!pre) return;
      select(pre);
      var box = list.closest(".tabs");
      if (scroll && box) box.scrollIntoView({ block: "start" });
    };
    select(tabs.filter(function (t) { return t.getAttribute("aria-selected") === "true"; })[0] || tabs[0]);
    fromHash(true);
    window.addEventListener("hashchange", function () { fromHash(true); });
  });

  /* Loops: pause button, and paused while off screen */
  var still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  $$("[data-loop]").forEach(function (box) {
    var btn = box.querySelector(".pause");
    var svgs = $$("svg", box).filter(function (s) { return typeof s.pauseAnimations === "function" && s.querySelector("animateMotion"); });
    var user = still;
    var apply = function (paused) {
      box.classList.toggle("is-paused", paused);
      svgs.forEach(function (s) { if (paused) s.pauseAnimations(); else s.unpauseAnimations(); });
    };
    if (btn) btn.addEventListener("click", function () {
      user = !box.classList.contains("is-paused");
      apply(user);
      btn.setAttribute("aria-label", user ? "Play animation" : "Pause animation");
    });
    if (still) { apply(true); if (btn) btn.setAttribute("aria-label", "Play animation"); }
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(function (entries) {
        entries.forEach(function (en) { apply(user || !en.isIntersecting); });
      }).observe(box);
    }
  });

  /* Docs: mark the section in view */
  var toc = $$(".toc a");
  if (toc.length && "IntersectionObserver" in window) {
    var map = {};
    toc.forEach(function (a) { map[a.getAttribute("href").slice(1)] = a; });
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting && map[en.target.id]) {
          toc.forEach(function (a) { a.classList.remove("is-on"); });
          map[en.target.id].classList.add("is-on");
        }
      });
    }, { rootMargin: "-20% 0px -70% 0px" });
    $$(".prose h2[id]").forEach(function (h) { io.observe(h); });
  }

  var y = document.querySelector("[data-year]");
  if (y) y.textContent = String(new Date().getFullYear());
})();
