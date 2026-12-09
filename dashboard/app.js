// Token Radar dashboard logic. Reads window.RADAR (data.js written beside this page by main.ts)
// and renders three things: the ranked pre-token board, a per-protocol detail drawer with the
// model's arithmetic and the farm plan, and a live-token tab for protocols whose token already
// trades. Everything is local: the page never touches the network.
(function () {
  'use strict';

  var D = window.RADAR;
  if (!D) return;

  var root = document.getElementById('board');
  var ui = { query: '', category: 'all', view: 'board', sortKey: 'implied', sortDir: -1, open: null };

  var money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

  function compact(value) {
    if (value === null || value === undefined || !isFinite(value)) return '—';
    var abs = Math.abs(value);
    if (abs >= 1e9) return '$' + (value / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return '$' + (value / 1e6).toFixed(1) + 'M';
    if (abs >= 1e3) return '$' + Math.round(value / 1e3) + 'K';
    return money.format(value);
  }

  function percent(value) {
    if (value === null || value === undefined || !isFinite(value)) return '—';
    return (value > 0 ? '+' : '') + value.toFixed(2) + '%';
  }

  function span(days) {
    if (days === null || days === undefined) return 'n/a';
    return days >= 365 ? (days / 365).toFixed(1) + ' years' : Math.max(0, Math.round(days)) + ' days';
  }

  // The scoring model, reimplemented here so the page can re-derive any row and compare it with
  // the number board.json carries: same inputs, same arithmetic, visible agreement.
  function rescore(row) {
    var m = D.model;
    var raw = row.change_7d === null || row.change_7d === undefined ? 0 : row.change_7d;
    var growth = Math.max(m.growth_floor, Math.min(m.growth_cap, raw));
    var age = row.age_days === null || row.age_days === undefined ? m.unknown_age_days : row.age_days;
    var maturity = m.maturity_floor + (Math.min(Math.max(age, 0), m.maturity_days) / m.maturity_days) * m.maturity_range;
    var growthMult = 1 + (growth / 100) * m.growth_weight;
    return Math.max(1, Math.round(row.tvl_usd * m.base_multiple * growthMult * maturity));
  }

  function node(tag, props) {
    var element = document.createElement(tag);
    if (props) {
      for (var key in props) {
        if (key === 'text') element.textContent = props[key];
        else if (key === 'on') for (var event in props[key]) element.addEventListener(event, props[key][event]);
        else element.setAttribute(key, props[key]);
      }
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined || child === false) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) element.append(c); });
      else element.append(child);
    }
    return element;
  }

  // Farm plan derived from the protocol's own record, the same rules lib/model.ts uses.
  function primaryChain(row) {
    return row.chains && row.chains.length ? row.chains[0] : 'its primary chain';
  }

  function positionSize(row) {
    if (row.tvl_usd >= 5e9) return 250;
    if (row.tvl_usd >= 1e9) return 150;
    if (row.tvl_usd >= 1e8) return 100;
    return 50;
  }

  function windowDays(row) {
    if (row.age_days === null || row.age_days === undefined) return 30;
    if (row.age_days < 180) return 60;
    if (row.age_days < 365) return 45;
    return 30;
  }

  function headline(row, size, chain) {
    var kind = (row.category || '').toLowerCase();
    var name = row.name;
    if (kind.includes('lend') || kind.includes('cdp')) return 'Supply ' + size + ' USDC to ' + name + ' on ' + chain + ' and leave the position open';
    if (kind.includes('dex') || kind.includes('yield')) return 'Add ' + size + ' of liquidity to ' + name + "'s deepest pool on " + chain;
    if (kind.includes('bridge')) return 'Bridge ' + size + ' USDC to ' + chain + ' via ' + name + ' and spend it inside the app';
    if (kind.includes('staking') || kind.includes('restak')) return 'Stake ' + size + ' of the native asset through ' + name + ' and keep the receipt';
    if (kind.includes('perp') || kind.includes('deriv')) return 'Post ' + size + ' USDC as margin on ' + name + ' and hold one hedge';
    if (kind.includes('curator') || kind.includes('allocator')) return 'Deposit ' + size + ' into a ' + name + ' vault on ' + chain + ' and keep the shares';
    if (kind.includes('stable')) return 'Mint ' + size + ' of the stable asset through ' + name + ' on ' + chain;
    return 'Deposit ' + size + ' USDC into ' + name + ' on ' + chain + ' and keep the position open';
  }

  function plan(row) {
    var size = positionSize(row);
    var chain = primaryChain(row);
    var hold = windowDays(row);
    var fuel = size >= 150 ? 8 : 4;
    return [
      { what: 'Set up a dedicated wallet that holds nothing but the farming funds; keep the seed offline', price: 'under $3 of gas', clock: '5 minutes' },
      { what: headline(row, size, chain), price: size + ' dollars of capital plus about $' + fuel + ' of gas', clock: '15 minutes' },
      { what: 'Take one qualifying action every week: a deposit, a borrow, a swap or a governance vote', price: 'about $2 of gas weekly', clock: '10 minutes a week' },
      { what: 'Leave the position untouched for at least ' + hold + ' days so more than one snapshot counts it', price: 'the ' + size + ' stays at work', clock: hold + ' days' },
      { what: 'Check the protocol’s own points page before unwinding and claim only through links it publishes', price: 'free to check; never pay to claim', clock: '10 minutes' },
      { what: 'Log the wallet, the dates and every transaction so the position can be repeated or exited', price: 'the log itself', clock: '5 minutes' }
    ];
  }

  function applyHash() {
    var hash = window.location.hash.slice(1);
    if (!hash) return;
    var params = new URLSearchParams(hash);
    if (params.has('q')) ui.query = params.get('q');
    if (params.has('cat')) ui.category = params.get('cat');
    if (params.has('p')) ui.open = params.get('p');
  }

  function pushHash() {
    var params = new URLSearchParams();
    if (ui.query) params.set('q', ui.query);
    if (ui.category !== 'all') params.set('cat', ui.category);
    if (ui.open) params.set('p', ui.open);
    var query = params.toString();
    var url = window.location.pathname + window.location.search + (query ? '#' + query : '');
    window.history.replaceState(null, '', url);
  }

  function visible() {
    var needle = ui.query.trim().toLowerCase();
    var list = D.rows.filter(function (row) {
      if (ui.category !== 'all' && (row.category || 'Other') !== ui.category) return false;
      if (!needle) return true;
      return [row.name, row.slug, row.category, (row.chains || []).join(' ')].join(' ').toLowerCase().includes(needle);
    });
    var key = ui.sortKey;
    var pick = {
      name: function (r) { return r.name.toLowerCase(); },
      tvl: function (r) { return r.tvl_usd; },
      growth: function (r) { return r.change_7d === null ? -Infinity : r.change_7d; },
      age: function (r) { return r.age_days === null ? Infinity : r.age_days; },
      implied: function (r) { return r.implied_value_usd; }
    }[key] || function (r) { return r.implied_value_usd; };
    return list.sort(function (a, b) {
      var left = pick(a);
      var right = pick(b);
      if (left < right) return -ui.sortDir;
      if (left > right) return ui.sortDir;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  function masthead() {
    return node('header', { class: 'top' },
      node('div', { class: 'brand' }, node('span', { class: 'mark' }), node('span', { class: 'brand-name', text: 'Token Radar' })),
      node('div', { class: 'top-meta' },
        node('span', { text: 'DefiLlama index, ' + D.as_of }),
        node('span', { text: D.model_version + ' scoring model' }),
        node('span', { text: D.board_size + ' pre-token rows' })
      )
    );
  }

  function overview() {
    return node('section', { class: 'lede' },
      node('div', null,
        node('h1', { text: 'Protocols with no token yet, ranked by what a launch would be worth' }),
        node('p', { text: 'Every row is a protocol DefiLlama tracks with TVL at or above the watchlist floor (' + compact(D.floor_usd) + ') and no token on record, plus ' + D.early_size + ' earlier candidates below the floor. Implied value is this radar’s own estimate from TVL, seven-day growth and age — never a promise of a launch.' })
      ),
      node('div', { class: 'facts' },
        node('div', { class: 'fact' }, node('span', { text: 'Watchlist covered' }), node('b', { text: D.watchlist_size + ' of ' + D.watchlist_size })),
        node('div', { class: 'fact' }, node('span', { text: 'Rows on the board' }), node('b', { text: String(D.board_size) })),
        node('div', { class: 'fact' }, node('span', { text: 'Early rows below the floor' }), node('b', { text: String(D.early_size) })),
        node('div', { class: 'fact' }, node('span', { text: 'Live-token protocols set aside' }), node('b', { text: String(D.live_size) }))
      )
    );
  }

  function filterBar() {
    var kinds = Array.from(new Set(D.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var search = node('input', { type: 'search', id: 'q', value: ui.query, placeholder: 'Name, slug, category or chain', 'aria-label': 'Search the board' });
    search.addEventListener('input', function () { ui.query = search.value; pushHash(); draw(); });
    var picker = node('select', { id: 'cat', 'aria-label': 'Filter by category' });
    picker.append(node('option', { value: 'all', text: 'All categories' }));
    kinds.forEach(function (kind) {
      var option = node('option', { value: kind, text: kind });
      if (kind === ui.category) option.selected = true;
      picker.append(option);
    });
    picker.addEventListener('change', function () { ui.category = picker.value; pushHash(); draw(); });
    var boardTab = node('button', { type: 'button', 'aria-pressed': ui.view === 'board' ? 'true' : 'false', text: 'Pre-token board' });
    boardTab.addEventListener('click', function () { ui.view = 'board'; draw(); });
    var liveTab = node('button', { type: 'button', 'aria-pressed': ui.view === 'live' ? 'true' : 'false', text: 'Live tokens' });
    liveTab.addEventListener('click', function () { ui.view = 'live'; draw(); });
    return node('div', { class: 'controls' },
      node('div', { class: 'field' }, node('label', { for: 'q', text: 'Search' }), search),
      node('div', { class: 'field' }, node('label', { for: 'cat', text: 'Category' }), picker),
      node('div', { class: 'field' }, node('span', { class: 'sub', text: 'View' }), node('div', { class: 'tabs' }, boardTab, liveTab)),
      node('span', { class: 'count', text: ui.view === 'board' ? visible().length + ' of ' + D.board_size + ' rows' : D.live.length + ' protocols' })
    );
  }

  function sortable(column, label) {
    var arrow = ui.sortKey === column ? (ui.sortDir < 0 ? ' ▼' : ' ▲') : '';
    var button = node('button', { type: 'button', text: label + arrow });
    button.addEventListener('click', function () {
      if (ui.sortKey === column) ui.sortDir = -ui.sortDir;
      else { ui.sortKey = column; ui.sortDir = -1; }
      draw();
    });
    return node('th', { scope: 'col' }, button);
  }

  function boardView() {
    var list = visible();
    if (!list.length) {
      return node('div', { class: 'panel' }, node('div', { class: 'empty' },
        node('h2', { text: 'Nothing matches that filter' }),
        node('p', { text: 'Widen the search or choose another category.' }),
        node('button', { class: 'button primary', type: 'button', text: 'Reset filters' })
      ));
    }
    var ceiling = list[0].implied_value_usd || 1;
    var body = node('tbody');
    list.forEach(function (row) {
      var up = row.change_7d !== null && row.change_7d >= 0;
      var tr = node('tr', {
        tabindex: '0',
        'data-selected': ui.open === row.slug ? 'true' : 'false',
        on: {
          click: function () { openRow(row.slug); },
          keydown: function (event) { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openRow(row.slug); } }
        }
      },
        node('td', { class: 'num', text: String(row.rank) }),
        node('td', null, node('div', { class: 'name' },
          node('b', { text: row.name }),
          node('span', { class: 'sub', text: (row.category || 'Other') + ' · ' + ((row.chains || []).slice(0, 2).join(', ') || 'unnamed chain') })
        )),
        node('td', { class: 'num', text: compact(row.tvl_usd) }),
        node('td', { class: 'num ' + (row.change_7d === null ? '' : up ? 'pos' : 'neg'), text: percent(row.change_7d) }),
        node('td', { class: 'num', text: span(row.age_days) }),
        node('td', null, node('div', { class: 'implied' },
          node('div', { class: 'bar', 'aria-hidden': 'true' }, node('i', { style: 'width:' + Math.max(3, Math.round(row.implied_value_usd / ceiling * 100)) + '%' })),
          node('span', { class: 'num', text: compact(row.implied_value_usd) })
        )),
        node('td', null, node('span', { class: 'status', text: 'no token on record' }))
      );
      body.append(tr);
    });
    return node('div', { class: 'panel' }, node('div', { class: 'table-wrap' },
      node('table', null,
        node('caption', { class: 'sub', text: 'Ranked by implied launch value. Open a row for the arithmetic and the farm plan.' }),
        node('thead', null, node('tr', null,
          sortable('implied', '#'),
          sortable('name', 'Protocol'),
          sortable('tvl', 'TVL'),
          sortable('growth', '7d'),
          sortable('age', 'Age'),
          sortable('implied', 'Implied value'),
          node('th', { scope: 'col', text: 'Token' })
        )),
        body
      )
    ));
  }

  function liveView() {
    var body = node('tbody');
    D.live.forEach(function (row) {
      body.append(node('tr', null,
        node('td', { class: 'num', text: 'trades' }),
        node('td', null, node('div', { class: 'name' },
          node('b', { text: row.name }),
          node('span', { class: 'sub', text: (row.category || 'Other') + ' · ' + ((row.chains || []).slice(0, 2).join(', ') || 'unnamed chain') })
        )),
        node('td', { class: 'num', text: compact(row.tvl_usd) }),
        node('td', { class: 'num ' + (row.change_7d !== null && row.change_7d >= 0 ? 'pos' : 'neg'), text: percent(row.change_7d) }),
        node('td', { class: 'num', text: compact(row.mcap_usd) }),
        node('td', null, node('span', { class: 'status', text: 'token already trades' }))
      ));
    });
    return node('div', { class: 'panel' }, node('div', { class: 'table-wrap' },
      node('table', null,
        node('caption', { class: 'sub', text: 'These protocols already issue a token, so their market cap is market fact, not model. They sit outside the pre-token ranking.' }),
        node('thead', null, node('tr', null,
          node('th', { scope: 'col', text: 'Status' }),
          node('th', { scope: 'col', text: 'Protocol' }),
          node('th', { scope: 'col', text: 'TVL' }),
          node('th', { scope: 'col', text: '7d' }),
          node('th', { scope: 'col', text: 'Market cap' }),
          node('th', { scope: 'col', text: 'Token' })
        )),
        body
      )
    ));
  }

  function modelNotes() {
    var m = D.model;
    return node('section', { class: 'panel model' },
      node('h2', { text: 'How a row earns its rank' }),
      node('p', { class: 'sub', text: 'One function scores every protocol from the snapshot’s own figures. No name is special-cased and no row is chosen by hand.' }),
      node('div', { class: 'formula' },
        'implied = tvl × ' + m.base_multiple + ' × (1 + clamp(7d change, ' + m.growth_floor + '%, ' + m.growth_cap + '%) × ' + m.growth_weight + '/100) × (' + m.maturity_floor + ' + age/' + m.maturity_days + ' × ' + m.maturity_range + ')'
      ),
      node('p', { class: 'sub', text: 'Growth is the protocol’s seven-day TVL change; age is how long DefiLlama has tracked it without a token, the closest record of time lived pre-launch (unlisted ages take ' + m.unknown_age_days + ' days). The early radar widens the board below the watchlist floor; live-token protocols are set aside with their real market caps.' })
    );
  }

  var drawer = node('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
  drawer.addEventListener('close', function () { ui.open = null; pushHash(); });

  function openRow(slug) {
    var row = D.rows.find(function (r) { return r.slug === slug; });
    if (!row) return;
    ui.open = slug;
    pushHash();
    drawer.textContent = '';
    var recomputed = rescore(row);
    var agrees = recomputed === row.implied_value_usd;
    drawer.append(
      node('div', { class: 'detail-head' },
        node('div', null,
          node('span', { class: 'brand-name', text: 'Rank ' + row.rank + ' of ' + D.board_size }),
          node('h2', { id: 'detail-title', text: row.name }),
          node('p', { class: 'sub', text: (row.category || 'Other') + ' · ' + ((row.chains || []).join(', ') || 'unnamed chain') })
        ),
        node('button', { class: 'close', type: 'button', 'aria-label': 'Close', text: 'Close', on: { click: function () { drawer.close(); } } })
      ),
      node('section', { class: 'detail-section' },
        node('h3', { text: 'The implied value, step by step' }),
        node('div', { class: 'equation' },
          node('div', null, node('span', { text: 'TVL' }), node('b', { class: 'num', text: compact(row.tvl_usd) })),
          node('div', null, node('span', { text: 'Seven-day growth' }), node('b', { class: 'num', text: percent(row.change_7d) })),
          node('div', null, node('span', { text: 'Age without a token' }), node('b', { class: 'num', text: span(row.age_days) })),
          node('div', null, node('span', { text: 'Growth multiplier' }), node('b', { class: 'num', text: String(row.growth_multiplier) })),
          node('div', null, node('span', { text: 'Maturity multiplier' }), node('b', { class: 'num', text: String(row.maturity_multiplier) })),
          node('div', null, node('span', { text: 'Implied value' }), node('b', { class: 'num', text: compact(row.implied_value_usd) }))
        ),
        node('p', { class: 'sub', text: 'Model ' + D.model_version + '. This page recomputes the row as ' + compact(recomputed) + (agrees ? ' — the same figure board.json carries.' : ' — which differs from the board, so the data is stale.') + ' An estimate of what a launch could be worth, not a price and not a prediction.' })
      ),
      node('section', { class: 'detail-section' },
        node('h3', { text: 'How to farm it' }),
        node('ol', { class: 'steps' }, plan(row).map(function (step) {
          return node('li', null, node('b', { text: step.what }), node('span', { class: 'cost', text: 'Cost: ' + step.price + ' · Time: ' + step.clock }));
        }))
      )
    );
    if (typeof drawer.showModal === 'function') { if (!drawer.open) drawer.showModal(); }
    else drawer.setAttribute('open', '');
  }

  function draw() {
    root.textContent = '';
    var page = node('div', { class: 'shell' });
    page.append(masthead(), overview(), filterBar(), ui.view === 'board' ? boardView() : liveView());
    if (ui.view === 'board') page.append(modelNotes());
    root.append(page);
    root.setAttribute('aria-busy', 'false');
    if (!drawer.isConnected) root.append(drawer);
    if (ui.open) openRow(ui.open);
  }

  applyHash();
  draw();
  window.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && drawer.open) drawer.close();
  });
})();
