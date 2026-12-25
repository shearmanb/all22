// ModuleIcon nav + Hub-tile enhancer. Loaded on every page after module-icon.js.
//
// Upgrades the existing text nav links and the Hub launcher cards IN PLACE with
// ModuleIcon glyphs — no per-page markup changes. It maps each link/card to a
// module by its href, so one script works on any page's nav (the same approach
// theme.js uses to inject the team picker everywhere).
//
//   - Nav links  -> app-bar chips: glyph mono in --abi, or the --pop pill/glyph
//                   when the link is the active page. (The nav IS the team app
//                   bar, so module hues never appear there — chrome stays team-owned.)
//   - Hub tiles  -> the launcher card's <h2> becomes a hued module chip, where the
//                   permanent module hue lives (content, not chrome).
//
// It also owns the app's ZONES: the season-long side (redraft, best ball,
// auctions) and the weekly side (DFS and weekly contests) are one app sharing
// one player registry, but they are two different jobs, so the nav and the Hub
// group them. ZONES below is the one definition. Every page carries its own
// hand-copied <nav>, and those copies drift (the Hub's lacked War Room and Pay
// Dirt); groupNav() regroups whatever links a page has into the zones and adds
// any the page is missing, so a new module is listed here once, not on 18 pages.
//
// UMD-wrapped like auction-math.js so idFor() is unit-testable in Node; the DOM
// work no-ops when there's no document.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ModuleNav = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Which module each page route belongs to. Keys are the site's real page paths.
  var HREF_TO_ID = {
    '/': 'hub',
    '/combine.html': 'combine',
    '/myrankings.html': 'myrankings',
    '/boards.html': 'bigboard',
    '/auction.html': 'warchest',
    '/drafts.html': 'playbook',
    '/warroom.html': 'warroom',
    '/adp.html': 'edgerush',
    '/handoff.html': 'handoff',
    '/paydirt.html': 'paydirt',
    '/players.html': 'playerdb',
    '/notes.html': 'notes',
    '/wire.html': 'thewire',
    '/settings.html': 'settings',
  };

  // The zones, in nav order; modules in the order the work flows. The last zone
  // is the tools both sides share, so it carries no label.
  var ZONES = [
    { id: 'season', label: 'Season-long', blurb: 'redraft, best ball and auction drafts',
      modules: ['combine', 'myrankings', 'bigboard', 'edgerush', 'warchest', 'warroom', 'playbook'] },
    { id: 'weekly', label: 'Weekly', blurb: 'DFS and weekly contests',
      modules: ['handoff', 'paydirt'] },
    { id: 'shared', label: '', blurb: 'used by both sides',
      modules: ['playerdb', 'notes', 'thewire', 'settings'] },
  ];

  var ID_TO_HREF = {};
  Object.keys(HREF_TO_ID).forEach(function (h) { ID_TO_HREF[HREF_TO_ID[h]] = h; });

  // moduleId -> the zone it lives in (null for the Hub, which sits above them).
  function zoneFor(id) {
    for (var i = 0; i < ZONES.length; i++) {
      if (ZONES[i].modules.indexOf(id) >= 0) return ZONES[i];
    }
    return null;
  }

  // Route -> moduleId, tolerant of absolute URLs, query/hash, and /index.html.
  // Playbook's sub-pages (drafts-new, draft-detail) still belong to Playbook.
  function idFor(href) {
    if (!href) return null;
    var path = String(href).replace(/^[a-z]+:\/\/[^/]+/i, '').split(/[?#]/)[0];
    if (path === '' || path === '/index.html') path = '/';
    if (path === '/drafts-new.html' || path === '/draft-detail.html') path = '/drafts.html';
    if (path === '/warroom-draft.html') path = '/warroom.html';
    return HREF_TO_ID[path] || null;
  }

  // Regroup a page's nav links into the zones, adding any link the page's own
  // markup lacks. Only the module links move: the brand, the Hub link, the theme
  // picker and Log out stay exactly where the page put them. A nav with no
  // module links at all (the icon gallery's) is left alone.
  function groupNav(doc, MI) {
    var navs = doc.querySelectorAll('nav');
    for (var n = 0; n < navs.length; n++) {
      var nav = navs[n];
      if (nav.getAttribute('data-zoned')) continue;    // idempotent
      var have = {}, hub = null, any = false;
      var links = nav.querySelectorAll('a[href]');
      for (var i = 0; i < links.length; i++) {
        var id = idFor(links[i].getAttribute('href'));
        if (id === 'hub') hub = hub || links[i];
        else if (id && !have[id]) { have[id] = links[i]; any = true; }
      }
      if (!any) continue;
      var anchor = hub ? hub.nextSibling : nav.firstChild;
      for (var z = 0; z < ZONES.length; z++) {
        var zone = ZONES[z];
        var group = doc.createElement('span');
        group.className = 'nav-zone';
        group.setAttribute('data-zone', zone.id);
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', zone.label || 'Shared tools');
        // The label rides in one unbreakable unit with the zone's first link, so
        // a wrap can never strand a heading at the end of a line.
        var lead = doc.createElement('span');
        lead.className = 'nav-zone-lead';
        var label = doc.createElement('span');
        label.className = 'nav-zone-label';
        label.textContent = zone.label;
        lead.appendChild(label);
        group.appendChild(lead);
        for (var m = 0; m < zone.modules.length; m++) {
          var mid = zone.modules[m];
          var a = have[mid];
          if (!a) {
            a = doc.createElement('a');
            a.setAttribute('href', ID_TO_HREF[mid]);
            a.textContent = MI.byId(mid).name;
          }
          (m === 0 ? lead : group).appendChild(a);
        }
        nav.insertBefore(group, anchor);
      }
      nav.setAttribute('data-zoned', '1');
    }
  }

  // Replace a nav link's text with an app-bar chip (mono glyph, --pop when active).
  function enhanceNav(doc, MI) {
    var links = doc.querySelectorAll('nav a[href]');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      if (a.getAttribute('data-modicon')) continue;   // idempotent
      var id = idFor(a.getAttribute('href'));
      if (!id) continue;                               // brand, logout, unknown -> left alone
      a.textContent = '';
      a.appendChild(MI.create({
        moduleId: id, variant: 'chip', context: 'appbar',
        active: a.classList.contains('active'), showDescriptor: false,
      }));
      a.classList.add('mod-navlink');
      a.setAttribute('data-modicon', '1');
    }
  }

  // Replace each Hub launcher card's <h2> with a hued module chip.
  function enhanceTiles(doc, MI) {
    var tiles = doc.querySelectorAll('.tiles a.tile[href]');
    for (var i = 0; i < tiles.length; i++) {
      var t = tiles[i];
      if (t.getAttribute('data-modicon')) continue;
      var id = idFor(t.getAttribute('href'));
      if (!id) continue;                               // non-module cards are left alone
      var h = t.querySelector('h2');
      if (!h) continue;
      h.textContent = '';
      h.appendChild(MI.create({ moduleId: id, variant: 'chip', showDescriptor: false })); // module hue
      t.setAttribute('data-modicon', '1');
    }
  }

  function enhance() {
    if (typeof document === 'undefined' || typeof ModuleIcon === 'undefined') return;
    groupNav(document, ModuleIcon);                    // before the chips: it adds links
    enhanceNav(document, ModuleIcon);
    enhanceTiles(document, ModuleIcon);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', enhance);
    else enhance();
  }

  return { HREF_TO_ID: HREF_TO_ID, ZONES: ZONES, idFor: idFor, zoneFor: zoneFor, enhance: enhance };
});
