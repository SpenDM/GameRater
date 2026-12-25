// Character names and pictures for the Character view, from Fandom's game wikis.
//
// Everything runs in the browser against each wiki's public MediaWiki API, which
// allows anonymous cross-origin reads (origin=*). No key or Worker route needed.
// Fandom blocks clients that send too many requests at once, so answers are
// cached and the wiki is only searched when its character lists fall short.
//
//   1. Find the game's wiki: SERIES_WIKIS (character-wikis.js), then Wikidata by
//      the game's IGDB slug (the slug Backloggd URLs use), then likely names.
//   2. Load the wiki's character categories once per game, preferring ones for
//      this exact game ("Characters in Breath of the Wild").
//   3. Match what's typed against that list, topped up by the wiki's own search.

const CharacterSearch = (() => {
  const MAX_RESULTS = 20;
  const PICTURE_PX  = 360;
  const MAX_CATEGORY_PAGES = 2;  // of 500 members each

  async function getJson(url, params, signal) {
    const query = new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', ...params });
    const resp = await fetch(`${url}?${query}`, { signal, referrerPolicy: 'no-referrer' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (data.error) throw new Error(data.error.info || data.error.code);
    return data;
  }
  const wikiApi  = (wiki, params, signal) =>
    getJson(`https://${wiki}.fandom.com/api.php`, { action: 'query', ...params }, signal);
  const wikidata = (params) => getJson('https://www.wikidata.org/w/api.php', params);

  // Lowercase words without accents, punctuation or a leading "the".
  function normalize(s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '');
  }

  // ── 1. Finding the wiki ─────────────────────────────
  function gameSlug(game) {
    const m = /\/games\/([^/?#]+)/.exec(game.url || '');
    return m ? m[1].toLowerCase() : normalize(game.title).replace(/ /g, '-');
  }

  function wikiFromSeries(slug) {
    let best = null, length = 0;
    for (const [wiki, prefixes] of Object.entries(SERIES_WIKIS)) {
      for (const p of prefixes) {
        if (p.length > length && (slug === p || slug.startsWith(p + '-'))) { best = wiki; length = p.length; }
      }
    }
    return best;
  }

  const claimValues = (entity, prop) => ((entity.claims || {})[prop] || [])
    .map(c => c.mainsnak.datavalue && c.mainsnak.datavalue.value).filter(Boolean);

  // P4073 = Fandom wiki ID, P6262 = Fandom article ID ("wiki:Article").
  // English wikis only: other languages have a "de." style prefix.
  function wikiFromEntity(entity) {
    const ids = [...claimValues(entity, 'P4073'),
                 ...claimValues(entity, 'P6262').map(v => v.split(':')[0])];
    return ids.find(id => /^[a-z0-9-]+$/.test(id)) || null;
  }

  async function wikiFromWikidata(slug) {
    const found = await wikidata({ action: 'query', list: 'search', srlimit: '1',
                                   srsearch: `haswbstatement:P5794=${slug}` });
    const hit = found.query.search[0];
    if (!hit) return null;
    const load = async ids => Object.values((await wikidata(
      { action: 'wbgetentities', ids: ids.join('|'), props: 'claims' })).entities);
    const [game] = await load([hit.title]);
    const own = wikiFromEntity(game);
    if (own) return own;
    // P179 = part of the series, P8345 = media franchise.
    const parents = [...claimValues(game, 'P179'), ...claimValues(game, 'P8345')].map(v => v.id);
    if (!parents.length) return null;
    return (await load(parents.slice(0, 5))).map(wikiFromEntity).find(Boolean) || null;
  }

  // Wikis are usually named after the game or its series: "hollowknight",
  // "slay-the-princess", "masseffect" for Mass Effect 2.
  function guessWikis(title) {
    const names = new Set();
    [title, title.split(/:| - /)[0]].forEach(t => {
      const words = normalize(t).split(' ');
      if (/^the /i.test(t)) names.add('the' + words.join('')).add('the-' + words.join('-'));
      const series = words.join(' ').replace(/ (\d+|[ivx]+)$/, '').split(' ');
      [words, series].forEach(w => { names.add(w.join('')); names.add(w.join('-')); });
    });
    return [...names].filter(n => n.length > 2);
  }

  // A guessed wiki only counts if it has a page named after the game.
  async function hasGamePage(wiki, title) {
    const data = await wikiApi(wiki, { titles: title, redirects: '1' });
    return ((data.query || {}).pages || []).some(p => !p.missing && !p.invalid);
  }

  async function findWiki(game) {
    const slug = gameSlug(game);
    const listed = wikiFromSeries(slug);
    if (listed) return listed;
    const known = await wikiFromWikidata(slug).catch(() => null);
    if (known) return known;
    for (const guess of guessWikis(game.title)) {
      // A wiki that doesn't exist fails the request, which just means "no".
      if (await hasGamePage(guess, game.title).catch(() => false)) return guess;
    }
    return null;
  }

  // ── 2. The game's character list ────────────────────
  const CHARACTER_WORDS = /\b(characters?|npcs?|villagers|protagonists|antagonists|party members|companions)\b/;
  const NOT_A_LIST = /\b(images?|files?|art|artwork|galler(y|ies)|gameplay|appearances|models?|portraits?|icons?|sprites?|stubs?|templates?|quotes|dialogue|voices?|actors|listings|by|unseen|unnamed|non canon|abilities)\b/;
  const GENERIC_WORDS = /\b(main|major|minor|playable|supporting|recurring|secondary|in|of|from|the|and|list)\b/g;

  // 0 = lists this game's characters, 1 = lists the whole wiki's, -1 = neither.
  function categoryTier(category, title) {
    const name = normalize(category);
    if (!CHARACTER_WORDS.test(name) || NOT_A_LIST.test(name)) return -1;
    const strip = s => normalize(s).replace(GENERIC_WORDS, ' ').replace(/\s+/g, ' ').trim();
    const about = strip(name.replace(CHARACTER_WORDS, ' '));
    if (!about) return 1;
    const full  = strip(title);
    const parts = title.split(/:| - /).map(strip);
    // "Silent Hill 2: Restless Dreams" is Silent Hill 2, but "The Legend of
    // Zelda: Majora's Mask" isn't The Legend of Zelda.
    const base = parts.length > 1 && /\b(\d+|[ivx]+)$/.test(parts[0]) ? parts[0] : null;
    return about === full || full.endsWith(' ' + about) || about === base ? 0 : -1;
  }

  async function categoryMembers(wiki, category) {
    const pages = [], subcats = [];
    let cont = {};
    for (let i = 0; i < MAX_CATEGORY_PAGES && cont; i++) {
      const data = await wikiApi(wiki, { list: 'categorymembers', cmtitle: `Category:${category}`,
                                         cmtype: 'page|subcat', cmlimit: '500', ...cont });
      ((data.query || {}).categorymembers || []).forEach(m => {
        if (m.ns === 0) pages.push(m.title);
        else if (m.ns === 14) subcats.push(m.title.replace(/^[^:]+:/, ''));
      });
      cont = data.continue || null;
    }
    return { pages, subcats };
  }

  // roster: Map of page title -> tier (lower is a better fit for this game). Any failed
  // request fails the whole list, so a partial one is never kept.
  async function loadRoster(wiki, title) {
    const found = await Promise.all([`characters ${title}`, 'characters', 'npcs'].map(q =>
      wikiApi(wiki, { list: 'search', srnamespace: '14', srlimit: '30', srsearch: q, meta: 'siteinfo' })));
    const names = found.flatMap(d => d.query.search.map(s => s.title.replace(/^[^:]+:/, '')));
    const cats = [...new Set(names)]
      .map(name => ({ name, tier: categoryTier(name, title) }))
      .filter(c => c.tier >= 0)
      .sort((a, b) => a.tier - b.tier)
      .slice(0, 6);

    const roster = new Map();
    const add = (pages, tier) => pages.forEach(p => {
      if (!roster.has(p) || roster.get(p) > tier) roster.set(p, tier);
    });
    const loaded = await Promise.all(cats.map(c => categoryMembers(wiki, c.name)));
    loaded.forEach((l, i) => add(l.pages, cats[i].tier));

    // Some wikis only file characters under subcategories.
    if (roster.size < 30) {
      const subcats = [...new Set(loaded.flatMap(l => l.subcats))]
        .filter(s => !NOT_A_LIST.test(normalize(s))).slice(0, 6);
      (await Promise.all(subcats.map(s => categoryMembers(wiki, s))))
        .forEach(l => add(l.pages, 1));
    }
    return { roster, sitename: found[0].query.general.sitename };
  }

  const sources = new Map();  // game slug -> Promise<{ wiki, roster, pages, source } | null>

  function loadSource(game) {
    const key = gameSlug(game);
    if (!sources.has(key)) {
      const loading = (async () => {
        const wiki = await findWiki(game);
        if (!wiki) return null;
        const { roster, sitename } = await loadRoster(wiki, game.title);
        return { wiki, roster, pages: new Map(), source: { name: `${sitename} on Fandom`,
                                         url: `https://${wiki}.fandom.com/` } };
      })();
      loading.catch(() => sources.delete(key));  // retry after a network failure
      sources.set(key, loading);
    }
    return sources.get(key);
  }

  // ── 3. Matching what's typed ────────────────────────
  const NOT_A_CHARACTER = /\b(items?|weapons?|armou?r|equipment|materials|food|locations?|areas|places|levels|music|songs|soundtracks?|achievements|trophies|transcripts?|quotes|dialogue|glitches|missions|quests|tasks|chapters|endings|mechanics|gameplay|games|dlc|staff|personnel|actors|episodes|files|images|galler(y|ies)|disambiguations?|lists?|abilities|skills|vehicles|comics|books|merchandise)\b/;
  const LIKELY_CHARACTER = /\b(characters?|npcs?|villagers|bosses|enemies|protagonists?|antagonists?|party members|companions|males?|females?|humans?|people|individuals)\b/;

  // "Biggs (Final Fantasy VII)" -> "Biggs"
  const displayName = title => title.replace(/\s*\([^)]*\)$/, '');

  // Does any word of the name start with the query?
  const matches = (title, query) => (' ' + normalize(displayName(title))).includes(' ' + query);

  // Titles outside the character categories: the wiki's own search (any word of
  // the title) and its page index (start of the title, including redirects such
  // as nicknames). Shortest first, since those are closest to what was typed.
  async function findMoreTitles(wiki, text, query, signal) {
    const capitalized = [text.replace(/^./, c => c.toUpperCase()),
                         text.replace(/(^|\s)\S/g, c => c.toUpperCase())];
    const lists = await Promise.all([
      wikiApi(wiki, { list: 'search', srsearch: `${query}*`, srlimit: '50' }, signal).then(d => d.query.search),
      ...[...new Set(capitalized)].map(prefix =>
        wikiApi(wiki, { list: 'allpages', apprefix: prefix, aplimit: '500' }, signal).then(d => d.query.allpages)),
    ].map(p => p.catch(e => { if (signal && signal.aborted) throw e; return []; })));
    return [...new Set(lists.flat().map(p => p.title))]
      .filter(t => !t.includes('/') && matches(t, query))
      .sort((a, b) => a.length - b.length);
  }

  // Look up pages by title: picture, article length and categories. Answers are
  // kept, so typing another letter only asks about titles not seen yet.
  async function lookUpPages(src, titles, signal) {
    const unseen = titles.filter(t => !src.pages.has(t));
    const batches = [];
    for (let i = 0; i < unseen.length; i += 50) batches.push(unseen.slice(i, i + 50));
    await Promise.all(batches.map(async batch => {
      const loaded = await loadPages(src.wiki, batch, signal);
      batch.forEach(t => src.pages.set(t, null));
      loaded.forEach(p => [p.title, ...p.aliases].forEach(t => src.pages.set(t, p)));
    }));
    return [...new Set(titles.map(t => src.pages.get(t)).filter(Boolean))];
  }

  async function loadPages(wiki, titles, signal) {
    const pages = new Map(), aliases = {};
    let cont = {};
    // Categories can take a few rounds for 50 pages.
    for (let i = 0; i < 4 && cont; i++) {
      const data = await wikiApi(wiki, { titles: titles.join('|'), redirects: '1',
        prop: 'pageimages|info|categories', piprop: 'thumbnail', pithumbsize: String(PICTURE_PX), pilimit: '50',
        cllimit: '500', clshow: '!hidden', ...cont }, signal);
      const q = data.query || {};
      (q.redirects || []).forEach(r => { (aliases[r.to] = aliases[r.to] || []).push(r.from); });
      (q.pages || []).filter(p => !p.missing).forEach(p => {
        const page = pages.get(p.title) || { title: p.title, image: '', length: 0, categories: [] };
        if (p.thumbnail) page.image = p.thumbnail.source;
        if (p.length) page.length = p.length;
        (p.categories || []).forEach(c => page.categories.push(c.title.replace(/^[^:]+:/, '')));
        pages.set(p.title, page);
      });
      cont = data.continue || null;
    }
    return [...pages.values()].map(p => ({ ...p, aliases: aliases[p.title] || [] }));
  }

  // How well a page fits: 0 this game's character, 1 on the wiki's character
  // lists, 2 looks like a character, 3 could be one, -1 is something else.
  function pageTier(page, roster, gameTitle, query) {
    const listed = roster.get(page.title);
    if (listed === 0) return 0;
    const cats  = page.categories.map(normalize);
    const other = cats.some(c => NOT_A_CHARACTER.test(c));
    if (page.categories.some(c => categoryTier(c, gameTitle) === 0)) return 0;
    if (listed === 1) return 1;
    if (cats.some(c => LIKELY_CHARACTER.test(c) && !NOT_A_CHARACTER.test(c))) return 2;
    return cats.length && !other && matches(page.title, query) ? 3 : -1;
  }

  const ENOUGH_LISTED = 8;   // matches from the lists that make a wiki search unnecessary
  const MAX_LOOKUPS   = 100;  // titles looked up per search, 50 per request

  // -> { results: [{ name, image }], source: { name, url } | null }
  async function search(game, text, signal) {
    const src = await loadSource(game);
    const query = normalize(text);
    if (!src || !query) return { results: [], source: src && src.source };

    const listed = [...src.roster.keys()].filter(t => matches(t, query))
      .sort((a, b) => src.roster.get(a) - src.roster.get(b));
    const more = query.length >= 2 && listed.length < ENOUGH_LISTED
      ? await findMoreTitles(src.wiki, text.trim(), query, signal) : [];
    const titles = [...new Set([...listed, ...more])].slice(0, MAX_LOOKUPS);

    const pages = await lookUpPages(src, titles, signal);

    // Within a tier, longer articles come first: that puts "Garrus Vakarian"
    // above a one-line NPC. Only the best page is kept for each name.
    const results = new Map();
    pages.map(p => ({ ...p, tier: pageTier(p, src.roster, game.title, query) }))
      .filter(p => p.tier >= 0)
      .sort((a, b) => a.tier - b.tier || b.length - a.length)
      .forEach(p => {
        // Found by a nickname: "Scorch" redirects to "RC-1262".
        const title = matches(p.title, query) ? p.title : p.aliases.find(a => matches(a, query)) || p.title;
        const name = displayName(title);
        if (!results.has(name)) results.set(name, { name, image: p.image });
      });
    return { results: [...results.values()].slice(0, MAX_RESULTS), source: src.source };
  }

  // Warm the cache so the first keystroke is quick.
  function prepare(game) { loadSource(game).catch(() => {}); }

  return { search, prepare };
})();
