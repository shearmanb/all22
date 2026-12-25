// Tests for the nav/tile enhancer's route mapping (public/module-nav.js). The
// DOM enhancement needs a browser, but idFor — the piece that decides which nav
// link/card maps to which module — is pure and covered here, cross-checked
// against the real module registry so a renamed route or module fails loudly.
const test = require('node:test');
const assert = require('node:assert');
const nav = require('./module-nav');
const MI = require('./module-icon');
const fs = require('node:fs');
const path = require('node:path');

test('idFor: every app route maps to a module that actually exists', () => {
  const routes = {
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
  for (const [href, id] of Object.entries(routes)) {
    assert.strictEqual(nav.idFor(href), id, `${href} -> ${id}`);
    assert.strictEqual(MI.byId(id).id, id, `${id} is a real module`);
  }
  // Every module is reachable from some route.
  assert.strictEqual(new Set(Object.values(routes)).size, MI.MODULES.length);
});

test('idFor: tolerant of absolute URLs, query/hash, index.html and Playbook sub-pages', () => {
  assert.strictEqual(nav.idFor('https://all22.example/combine.html'), 'combine');
  assert.strictEqual(nav.idFor('/combine.html?tab=review'), 'combine');
  assert.strictEqual(nav.idFor('/adp.html#board'), 'edgerush');
  assert.strictEqual(nav.idFor('/index.html'), 'hub');
  assert.strictEqual(nav.idFor('/drafts-new.html'), 'playbook');
  assert.strictEqual(nav.idFor('/warroom-draft.html'), 'warroom');
  assert.strictEqual(nav.idFor('/draft-detail.html'), 'playbook');
});

test('idFor: non-module links (brand, logout, the gallery) map to nothing', () => {
  assert.strictEqual(nav.idFor(''), null);
  assert.strictEqual(nav.idFor(null), null);
  assert.strictEqual(nav.idFor('/logout'), null);
  assert.strictEqual(nav.idFor('/module-icon.html'), null);
});

test('HREF_TO_ID: no dangling targets — every mapped id is in the registry', () => {
  for (const id of Object.values(nav.HREF_TO_ID)) {
    assert.doesNotThrow(() => MI.byId(id), `${id} must be a real module`);
  }
});

// ---- zones: season-long | weekly | shared -----------------------------------

test('ZONES: every module but the Hub lives in exactly one zone', () => {
  const placed = nav.ZONES.flatMap((z) => z.modules);
  assert.strictEqual(new Set(placed).size, placed.length, 'no module in two zones');
  const expected = MI.MODULES.map((m) => m.id).filter((id) => id !== 'hub').sort();
  assert.deepStrictEqual(placed.slice().sort(), expected,
    'a module missing here would silently vanish from every nav');
  for (const id of placed) {
    assert.ok(Object.values(nav.HREF_TO_ID).includes(id), `${id} needs a route to link to`);
  }
});

test('ZONES: the money side and the season-long side stay apart', () => {
  assert.deepStrictEqual(nav.ZONES.map((z) => z.id), ['season', 'weekly', 'shared']);
  assert.strictEqual(nav.zoneFor('paydirt').id, 'weekly');
  assert.strictEqual(nav.zoneFor('handoff').id, 'weekly');
  assert.strictEqual(nav.zoneFor('warroom').id, 'season');
  assert.strictEqual(nav.zoneFor('combine').id, 'season');
  assert.strictEqual(nav.zoneFor('playerdb').id, 'shared');
  assert.strictEqual(nav.zoneFor('hub'), null, 'the Hub sits above the zones');
  assert.strictEqual(nav.zoneFor('nope'), null);
});

test('Hub: the launcher cards are grouped into the same zones, in the same order', () => {
  // The Hub's sections are static markup and the nav's zones are this script;
  // nothing but this test stops the two from drifting apart.
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const sections = html.split('<section class="zone" data-zone="').slice(1);
  assert.deepStrictEqual(sections.map((s) => s.slice(0, s.indexOf('"'))), nav.ZONES.map((z) => z.id));
  const NO_CARD = new Set(['settings']);            // reached from the nav only
  sections.forEach((s, i) => {
    const body = s.slice(0, s.indexOf('</section>'));
    const cards = [...body.matchAll(/<a class="tile" href="([^"]+)"/g)].map((m) => nav.idFor(m[1]));
    assert.deepStrictEqual(cards, nav.ZONES[i].modules.filter((id) => !NO_CARD.has(id)),
      `Hub zone "${nav.ZONES[i].id}" cards`);
  });
});
