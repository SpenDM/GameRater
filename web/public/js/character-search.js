// Character names and pictures for the Character view, from game wikis on Fandom
// and wiki.gg.
//
// Everything runs in the browser against each wiki's public MediaWiki API, which
// allows anonymous cross-origin reads (origin=*). No key or Worker route needed.
// Fandom blocks clients that send too many requests at once, so requests are
// queued, answers are cached, and a game's wiki is remembered once found.
//
//   1. Find the game's wiki. There is no list of games: candidate names come from
//      the title ("hollowknight", "zelda") and from Wikidata, and a candidate only
//      counts if the wiki has a page for this very game.
//   2. Load the wiki's character categories, preferring ones for this exact game
//      ("Characters in Breath of the Wild").
//   3. Match what's typed. On a wiki that covers several games, a character only
//      counts if its page and the game's page are linked, or a category says so.

const CharacterSearch = (() => {
  const MAX_RESULTS = 20;
  const PICTURE_PX  = 360;
  const MAX_CATEGORY_PAGES = 2;  // of 500 members each

  // ── Requests ────────────────────────────────────────
  const MAX_PARALLEL = 6;
  let active = 0;
  const waiting = [];

  async function queued(run) {
    if (active >= MAX_PARALLEL) await new Promise(resolve => waiting.push(resolve));
    active++;
    try { return await run(); }
    finally { active--; if (waiting.length) waiting.shift()(); }
  }

  function getJson(url, params, signal) {
    return queued(async () => {
      const query = new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', ...params });
      const resp = await fetch(`${url}?${query}`, { signal, referrerPolicy: 'no-referrer' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (data.error) throw new Error(data.error.info || data.error.code);
      return data;
    });
  }
  // wiki: a host name, such as "zelda.fandom.com" or "1000xresist.wiki.gg"
  const wikiApi  = (wiki, params, signal) => getJson(`https://${wiki}/api.php`, { action: 'query', ...params }, signal);
  const wikidata = (params) => getJson('https://www.wikidata.org/w/api.php', params);

  // Lowercase words without accents, punctuation or a leading "the".
  function normalize(s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '');
  }

  // "Biggs (Final Fantasy VII)" -> "Biggs"
  const displayName = title => title.replace(/\s*\([^)]*\)$/, '');

  // ── 1. Finding the wiki ─────────────────────────────
  const NUMERAL = '(\\d+|[ivx]+)';
  const SMALL_WORDS = new Set(['the', 'of', 'a', 'an', 'and', 'in', 'on', 'to', 'for', 'at', 'with', 'from', 'vs']);

  // "Halo: Reach" -> "Halo"
  const baseTitle = title => title.split(/:| - /)[0];

  function gameSlug(game) {
    const m = /\/games\/([^/?#]+)/.exec(game.url || '');
    return m ? m[1].toLowerCase() : normalize(game.title).replace(/ /g, '-');
  }

  const spellings = words => [words.join(''), words.join('-')];

  // Wiki names for the game itself: "slay-the-princess", "thestanleyparable".
  function ownNames(title, titles = [title, baseTitle(title)]) {
    const names = new Set();
    titles.forEach(t => {
      const words = normalize(t).split(' ');
      spellings(words).forEach(n => names.add(n));
      if (/^the /i.test(t)) spellings(['the', ...words]).forEach(n => names.add(n));
    });
    return [...names].filter(n => n.length > 1);
  }

  // Wiki names for its series: any run of words between colons in the title
  // ("masseffect" in Mass Effect 2, "zelda" in The Legend of Zelda) or its
  // initials ("gta").
  function seriesNames(title) {
    const names = new Set();
    title.split(/:| - /).forEach(t => {
      // "Kirby's Dream Land" is on the Kirby wiki.
      const words = normalize(t.replace(/(\p{L})['’]s\b/gu, '$1')).split(' ').filter(w => !new RegExp(`^${NUMERAL}$`).test(w));
      const runs = [];
      for (let i = 0; i < words.length; i++) {
        for (let n = 1; n <= 4 && i + n <= words.length; n++) {
          const run = words.slice(i, i + n);
          if (SMALL_WORDS.has(run[0]) || SMALL_WORDS.has(run[n - 1])) continue;
          if (n === 1 && run[0].length < 4) continue;
          runs.push(run);
        }
      }
      runs.sort((a, b) => words.indexOf(a[0]) - words.indexOf(b[0]) || b.length - a.length);
      if (words.length >= 3) names.add(words.map(w => w[0]).join(''));
      runs.forEach(run => spellings(run).forEach(n => names.add(n)));
    });
    ownNames(title).forEach(n => names.delete(n));
    return [...names].slice(0, 20);
  }

  const claimValues = (entity, prop) => ((entity.claims || {})[prop] || [])
    .map(c => c.mainsnak.datavalue && c.mainsnak.datavalue.value).filter(Boolean);

  // Wikidata also links to wikis about every game, or every game on a console.
  // Their characters come from everywhere, so they're never used.
  const GENERAL_WIKIS = /^(gamicus|video-?games?|gaming|games|nintendo|playstation|xbox|sega|n64|snes|nes|wii|gamecube|logos|steam)(-.*)?$/;

  // Fandom wikis that Wikidata links to the game (found by its IGDB slug, which
  // Backloggd URLs use), its series or its franchise.
  async function wikidataWikis(slug) {
    const found = await wikidata({ action: 'query', list: 'search', srlimit: '1',
                                   srsearch: `haswbstatement:P5794=${slug}` });
    const hit = found.query.search[0];
    if (!hit) return [];
    const load = async ids => Object.values((await wikidata(
      { action: 'wbgetentities', ids: ids.join('|'), props: 'claims' })).entities);
    // P4073 = Fandom wiki ID, P6262 = Fandom article ID ("wiki:Article").
    // Other languages have a "de." style prefix.
    const wikis = e => [...claimValues(e, 'P4073'), ...claimValues(e, 'P6262').map(v => v.split(':')[0])]
      .filter(id => /^[a-z0-9-]+$/.test(id) && !GENERAL_WIKIS.test(id)).map(id => `${id}.fandom.com`);
    const [game] = await load([hit.title]);
    // P179 = part of the series, P8345 = media franchise.
    const parents = [...claimValues(game, 'P179'), ...claimValues(game, 'P8345')].map(v => v.id).slice(0, 5);
    return [...new Set([...wikis(game), ...(parents.length ? (await load(parents)).flatMap(wikis) : [])])];
  }

  // The wiki's page about this game. Remakes and paired releases can share one:
  // "Pokémon Red Version and Pokémon Blue Version".
  function findGamePage(titles, title) {
    const same = t => titles.filter(p => normalize(displayName(p)) === normalize(t));
    // Not "Star Wars: Knights of the Old Republic (comic series)".
    const otherMedia = /\([^)]*\b(comics?|series|films?|movie|novel|books?|manga|anime|show|soundtrack|album|song|episode|character)\b[^)]*\)$/i;
    const best = pages => pages.find(p => /\(.*game\)$/i.test(p)) ||
      pages.find(p => !otherMedia.test(p)) || pages[0];
    return best(same(title)) ||
      titles.find(p => / and /.test(p) && ` ${normalize(p)} `.includes(` ${normalize(title)} `)) || null;
  }

  // Look at one wiki. Returns null if it has nothing on this game.
  async function inspectWiki(wiki, title, trusted) {
    const data = await wikiApi(wiki, { list: 'search', srsearch: title, srlimit: '20', srprop: '',
                                       meta: 'siteinfo', siprop: 'general|statistics' });
    const titles = data.query.search.map(s => s.title);
    const sitename = data.query.general.sitename;
    const about = normalize(sitename).replace(/\b(wiki|official|database)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const name = wiki.split('.')[0];
    const own  = ownNames(title);
    const full = ownNames(title, [title]).includes(name) || about === normalize(title);

    let gamePage = findGamePage(titles, title);
    // "Disco Elysium: The Final Cut" is on the Disco Elysium page.
    if (!gamePage && own.includes(name)) gamePage = findGamePage(titles, baseTitle(title));
    if (!gamePage && about !== normalize(title) && !trusted) return null;

    const sequel = new RegExp(`^${normalize(title)} ${NUMERAL}$`);
    const hasSequel = titles.some(t => sequel.test(normalize(displayName(t))));
    return {
      wiki, sitename, gamePage,
      articles: data.query.statistics.articles,
      dedicated: full,
      // Covers more than this game, so characters must be tied to the game.
      scoped: !!gamePage && !(full && !hasSequel),
    };
  }

  const FEW_ARTICLES = 50;  // an own wiki this small loses to a bigger series wiki

  async function inspectAll(hosts, title) {
    // A wiki that doesn't exist fails the request, which just means "no".
    const found = await Promise.all(hosts.map(h => inspectWiki(h, title).catch(() => null)));
    return found.filter(Boolean);
  }

  const isBigEnough = w => w.dedicated && w.articles >= FEW_ARTICLES;
  const best = wikis => wikis.sort((a, b) =>
    isBigEnough(b) - isBigEnough(a) || b.articles - a.articles)[0] || null;

  async function findSeriesWikis(game) {
    const known  = await wikidataWikis(gameSlug(game)).catch(() => []);
    const series = seriesNames(game.title).map(n => `${n}.fandom.com`);
    return inspectAll([...new Set([...known, ...series])], game.title);
  }

  async function findWiki(game) {
    const own = await inspectAll(ownNames(game.title).flatMap(n => [`${n}.fandom.com`, `${n}.wiki.gg`]), game.title);
    const winner = best(own);
    if (winner && isBigEnough(winner)) return winner;
    return best([...own, ...await findSeriesWikis(game)]);
  }

  // Wikis found earlier, so a game is only searched for once a month. Games with
  // no wiki aren't kept: a new game may get one any day.
  const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;
  const STORAGE_KEY = 'characterWikis';

  function remembered() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {}; } catch (e) { return {}; }
  }
  function remember(slug, wiki) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...remembered(), [slug]: { wiki, at: Date.now() } })); }
    catch (e) { /* private browsing */ }
  }

  let chosenWikis = {};  // slug -> host, picked by the user (saved with their account)

  async function wikiFor(game) {
    const slug = gameSlug(game);
    if (chosenWikis[slug]) return inspectWiki(chosenWikis[slug], game.title, true);
    const known = remembered()[slug];
    if (known && Date.now() - known.at < REMEMBER_MS) {
      const info = await inspectWiki(known.wiki, game.title);
      if (info) return info;
    }
    const info = await findWiki(game);
    if (info) remember(slug, info.wiki);
    return info;
  }

  // ── 2. The game's character list ────────────────────
  const CHARACTER_WORDS = /\b(characters?|npcs?|villagers|protagonists|antagonists|party members|companions)\b/;
  const NOT_A_LIST = /\b(images?|files?|art|artwork|galler(y|ies)|gameplay|appearances|models?|portraits?|icons?|sprites?|stubs?|templates?|quotes|dialogue|voices?|actors|listings|by|unseen|unnamed|non canon|abilities)\b/;
  const GENERIC_WORDS = /\b(main|major|minor|playable|supporting|recurring|secondary|in|of|from|the|and|list)\b/g;

  // 0 = lists this game's characters, 1 = lists the whole wiki's, -1 = neither.
  function categoryTier(category, title) {
    const name = normalize(category);
    if (!CHARACTER_WORDS.test(name) || NOT_A_LIST.test(name)) return -1;
    const about = strip(name.replace(CHARACTER_WORDS, ' '));
    if (!about) return 1;
    return isGame(about, title) ? 0 : -1;
  }

  const strip = s => normalize(s).replace(GENERIC_WORDS, ' ').replace(/\s+/g, ' ').trim();

  function isGame(about, title) {
    const full  = strip(title);
    const parts = title.split(/:| - /).map(strip);
    // "Silent Hill 2: Restless Dreams" is Silent Hill 2, but "The Legend of
    // Zelda: Majora's Mask" isn't The Legend of Zelda.
    const base = parts.length > 1 && /\b(\d+|[ivx]+)$/.test(parts[0]) ? parts[0] : null;
    return about === full || full.endsWith(' ' + about) || about === base;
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
      wikiApi(wiki, { list: 'search', srnamespace: '14', srlimit: '30', srsearch: q })));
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
    return roster;
  }

  // Pages the game's page links to, and the other titles it goes by.
  async function loadLinks(wiki, page) {
    const links = new Set(), gameTitles = [page];
    let cont = {};
    for (let i = 0; i < 3 && cont; i++) {
      const data = await wikiApi(wiki, { titles: page, prop: 'links|redirects', plnamespace: '0', pllimit: '500',
                                         rdlimit: '40', rdnamespace: '0', ...cont });
      data.query.pages.forEach(p => {
        (p.links || []).forEach(l => links.add(l.title));
        (p.redirects || []).forEach(l => { if (gameTitles.length < 40) gameTitles.push(l.title); });
      });
      cont = data.continue || null;
    }
    return { links, gameTitles };
  }

  const sources  = new Map();  // key -> Promise of the loaded wiki, or null
  const notFound = new Set();  // keys that came up null

  function loadSource(key, title, find) {
    if (!sources.has(key)) {
      const loading = (async () => {
        const info = await find();
        if (!info) { notFound.add(key); return null; }
        const [roster, linked] = await Promise.all([
          loadRoster(info.wiki, title),
          info.scoped ? loadLinks(info.wiki, info.gamePage) : { links: new Set(), gameTitles: [] }]);
        return { ...info, ...linked, roster, pages: new Map(),
                 source: { name: info.sitename, url: `https://${info.wiki}/` } };
      })();
      loading.catch(() => sources.delete(key));  // retry after a network failure
      sources.set(key, loading);
    }
    return sources.get(key);
  }

  const mainSource = game => loadSource(gameSlug(game), game.title, () => wikiFor(game));

  // A game's own wiki can be thin while its series has a rich one, like Pokopia
  // and Pokémon. Only loaded when the first wiki has no match.
  const seriesSource = (game, main) => loadSource(`${gameSlug(game)} series`, game.title, async () =>
    best((await findSeriesWikis(game)).filter(w => w.wiki !== main.wiki && w.scoped)));

  // ── 3. Matching what's typed ────────────────────────
  const NOT_A_CHARACTER = /\b(items?|weapons?|armou?r|equipment|materials|food|locations?|areas|places|levels|music|songs|soundtracks?|achievements|trophies|transcripts?|quotes|dialogue|glitches|missions|quests|tasks|chapters|endings|mechanics|gameplay|games|dlc|staff|personnel|actors|episodes|files|images|galler(y|ies)|disambiguations?|lists?|abilities|skills|vehicles|comics|books|merchandise|series$|companies|developers|attacks|moves|techniques|spells|traps|accessories|armlets|clothing|outfits|costumes|headgear|consumables|notes|themes|posters|events|products|magazines|media)\b/;
  const LIKELY_CHARACTER = /\b(characters?|npcs?|villagers|bosses|enemies|protagonists?|antagonists?|party members|companions|males?|females?|humans?|people|individuals)\b/;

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

  // Look up pages by title: picture, article length, categories, and whether they
  // link to the game's page. Answers are kept, so typing another letter only asks
  // about titles not seen yet.
  async function lookUpPages(src, titles, signal) {
    const unseen = titles.filter(t => !src.pages.has(t));
    const batches = [];
    for (let i = 0; i < unseen.length; i += 50) batches.push(unseen.slice(i, i + 50));
    await Promise.all(batches.map(async batch => {
      const loaded = await loadPages(src, batch, signal);
      batch.forEach(t => src.pages.set(t, null));
      loaded.forEach(p => [p.title, ...p.aliases].forEach(t => src.pages.set(t, p)));
    }));
    return [...new Set(titles.map(t => src.pages.get(t)).filter(Boolean))];
  }

  async function loadPages(src, titles, signal) {
    const pages = new Map(), aliases = {};
    const linking = !src.scoped ? null : wikiApi(src.wiki, { titles: titles.join('|'), redirects: '1',
      prop: 'links', pltitles: src.gameTitles.join('|'), pllimit: '500' }, signal);
    if (linking) linking.catch(() => {});  // awaited below
    let cont = {}, hasPictures = true;
    // Categories can take a few rounds for 50 pages.
    for (let i = 0; i < 4 && cont; i++) {
      const data = await wikiApi(src.wiki, { titles: titles.join('|'), redirects: '1',
        prop: 'pageimages|info|categories',
        piprop: 'thumbnail', pithumbsize: String(PICTURE_PX), pilimit: '50', cllimit: '500', clshow: '!hidden',
        ...cont }, signal);
      const q = data.query || {};
      hasPictures = hasPictures && !/pageimages/.test(JSON.stringify(data.warnings || ''));
      (q.redirects || []).forEach(r => { (aliases[r.to] = aliases[r.to] || []).push(r.from); });
      (q.pages || []).filter(p => !p.missing).forEach(p => {
        const page = pages.get(p.title) || { title: p.title, image: '', length: 0, categories: [], linksGame: false };
        if (p.thumbnail) page.image = p.thumbnail.source;
        if (p.length) page.length = p.length;
        (p.categories || []).forEach(c => page.categories.push(c.title.replace(/^[^:]+:/, '')));
        pages.set(p.title, page);
      });
      cont = data.continue || null;
    }
    if (linking) ((await linking).query.pages || []).forEach(p => {
      if (p.links && pages.has(p.title)) pages.get(p.title).linksGame = true;
    });
    if (!hasPictures) await addPicturesByName(src.wiki, pages, signal).catch(() => {});
    return [...pages.values()].map(p => ({ ...p, aliases: aliases[p.title] || [] }));
  }

  // wiki.gg doesn't say which picture represents a page, so take the one on the
  // page that's named after the character.
  const NOT_A_PORTRAIT = /\b(icon|map|logo|sprite|symbol|banner|emoji|flag)\b/;
  async function addPicturesByName(wiki, pages, signal) {
    const files = new Map();  // file title -> page
    let cont = {};
    for (let i = 0; i < 3 && cont; i++) {
      const data = await wikiApi(wiki, { titles: [...pages.keys()].join('|'), prop: 'images', imlimit: '500', ...cont }, signal);
      data.query.pages.forEach(p => {
        const page = pages.get(p.title);
        if (page) page.files = (page.files || []).concat((p.images || []).map(f => f.title));
      });
      cont = data.continue || null;
    }
    pages.forEach(page => {
      const name = normalize(displayName(page.title));
      const file = (page.files || [])
        .filter(f => /\.(png|jpe?g|webp)$/i.test(f))
        .map(f => ({ f, n: normalize(f.replace(/^[^:]+:/, '').replace(/\.\w+$/, '')) }))
        .filter(({ n }) => ` ${n} `.includes(` ${name} `) && !NOT_A_PORTRAIT.test(n))
        .sort((a, b) => a.n.length - b.n.length)[0];
      if (file) files.set(file.f, page);
    });
    if (!files.size) return;
    const data = await wikiApi(wiki, { titles: [...files.keys()].join('|'), prop: 'imageinfo',
                                       iiprop: 'url', iiurlwidth: String(PICTURE_PX) }, signal);
    data.query.pages.forEach(f => {
      const info = f.imageinfo && f.imageinfo[0];
      if (info && files.has(f.title)) files.get(f.title).image = info.thumburl || info.url;
    });
  }

  // How well a page fits: 0 on this game's character lists, 1 on the wiki's, 2
  // looks like a character, 3 could be one, -1 is something else.
  function pageTier(page, src, gameTitle, query) {
    const listed = src.roster.get(page.title);
    if (listed === 0 || page.categories.some(c => categoryTier(c, gameTitle) === 0)) return 0;
    if (listed === 1) return 1;
    const cats = page.categories.map(normalize);
    if (cats.some(c => LIKELY_CHARACTER.test(c) && !NOT_A_CHARACTER.test(c))) return 2;
    return cats.length && !cats.some(c => NOT_A_CHARACTER.test(c)) && matches(page.title, query) ? 3 : -1;
  }

  function isInGame(page, src, gameTitle) {
    return !src.scoped || page.tier === 0 || page.linksGame ||
      [page.title, ...page.aliases].some(t => src.links.has(t)) ||
      page.categories.some(c => isGame(strip(c), gameTitle));
  }

  const ENOUGH_RESULTS = 8;    // matches that make a further wiki search unnecessary
  const MAX_LOOKUPS    = 100;  // titles looked up per step, 50 per request

  // -> { results, others: [{ name, image }], source: { name, url } | null }
  // others: matches from the same wiki that aren't tied to this game.
  async function search(game, text, signal) {
    const query = normalize(text);
    const main = await mainSource(game);
    if (!main || !query) return { results: [], others: [], source: main && main.source };
    const found = await searchWiki(main, game, text, query, signal);
    if (found.results.length || !main.dedicated || query.length < 3) return found;
    const series = await seriesSource(game, main).catch(() => null);
    const more = series && await searchWiki(series, game, text, query, signal);
    return more && more.results.length ? more : found;
  }

  async function searchWiki(src, game, text, query, signal) {
    const lookUp = async titles => (await lookUpPages(src, titles.slice(0, MAX_LOOKUPS), signal))
      .map(p => ({ ...p, tier: pageTier(p, src, game.title, query) }))
      .filter(p => p.tier >= 0)
      .map(p => ({ ...p, inGame: isInGame(p, src, game.title) }));

    const fit = t => src.roster.get(t) === 0 ? 0 : src.links.has(t) ? 1 : 2;
    const listed = [...src.roster.keys()].filter(t => matches(t, query)).sort((a, b) => fit(a) - fit(b));
    let pages = await lookUp(listed);
    if (query.length >= 2 && pages.filter(p => p.inGame).length < ENOUGH_RESULTS) {
      const more = (await findMoreTitles(src.wiki, text.trim(), query, signal))
        .sort((a, b) => fit(a) - fit(b));  // stable: still shortest first
      const seen = new Set(pages.map(p => p.title));
      pages = pages.concat((await lookUp(more)).filter(p => !seen.has(p.title)));
    }

    // Within a tier, longer articles come first: that puts "Garrus Vakarian"
    // above a one-line NPC. Only the best page is kept for each name.
    const pick = (list, skip) => {
      const results = new Map();
      list.sort((a, b) => a.tier - b.tier || b.length - a.length).forEach(p => {
        // Found by a nickname: "Scorch" redirects to "RC-1262".
        const title = matches(p.title, query) ? p.title : p.aliases.find(a => matches(a, query)) || p.title;
        const name = displayName(title);
        if (!results.has(name) && !skip.has(name)) results.set(name, { name, image: p.image });
      });
      return [...results.values()].slice(0, MAX_RESULTS);
    };
    const results = pick(pages.filter(p => p.inGame), new Set());
    const others = pick(pages.filter(p => !p.inGame), new Set(results.map(r => r.name)));
    return { results, others, source: src.source };
  }

  // Warm the cache so the first keystroke is quick. Looks again if no wiki was
  // found last time, since that can also mean the connection dropped.
  function prepare(game) {
    if (notFound.delete(gameSlug(game))) sources.delete(gameSlug(game));
    mainSource(game).catch(() => {});
  }

  // The user's own picks from an earlier visit: { [game slug]: wiki host }.
  function setChosenWikis(wikis) {
    chosenWikis = { ...wikis };
    sources.clear();
  }

  // Use the wiki behind a pasted link for this game. Returns { slug, wiki }.
  async function chooseWiki(game, link) {
    const m = /^(?:https?:\/\/)?([a-z0-9-]+\.(?:fandom\.com|wiki\.gg))(?:[/?#]|$)/i.exec(link.trim());
    if (!m) throw new Error('Paste a link to a wiki on fandom.com or wiki.gg.');
    const wiki = m[1].toLowerCase();
    await inspectWiki(wiki, game.title, true).catch(() => { throw new Error('That wiki could not be opened.'); });
    const slug = gameSlug(game);
    chosenWikis[slug] = wiki;
    sources.clear();
    return { slug, wiki };
  }

  return { search, prepare, setChosenWikis, chooseWiki };
})();
