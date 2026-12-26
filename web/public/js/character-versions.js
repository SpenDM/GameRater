// Which picture on a character's wiki page shows them in one particular game?
//
// A series wiki has one page for Zelda, with pictures from twenty games. The
// page's own text says which is which, in the file name ("SS Zelda Artwork.png"),
// the caption ("Zelda in Skyward Sword") or the heading above it. This file only
// reads text; character-search.js does the requests.

const CharacterVersions = (() => {
  const ROMAN = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x',
                 'xi', 'xii', 'xiii', 'xiv', 'xv', 'xvi', 'xvii', 'xviii', 'xix', 'xx'];

  // Lowercase words, without accents or punctuation.
  const words = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // "CortanaHalo4" -> "cortana halo 4"
  const splitWords = s => words(String(s || '').replace(/(\p{Ll})(?=[\p{Lu}\p{N}])/gu, '$1 ').replace(/(\d)(?=\p{Ll}{3})/gu, '$1 '));

  const isNumeral = w => /^\d+$/.test(w) || ROMAN.indexOf(w) > 0;
  // "vii" -> ["vii", "7"]
  function numeralForms(w) {
    const n = /^\d+$/.test(w) ? Number(w) : ROMAN.indexOf(w);
    return [...new Set([w, String(n), ROMAN[n]].filter(Boolean))];
  }

  // The short names wikis use: "ss", "botw", "ffvii" and "ff7", "me2".
  function initials(phrase) {
    let forms = [''];
    words(phrase).split(' ').forEach(w => {
      const next = isNumeral(w) ? numeralForms(w) : [w[0]];
      forms = forms.flatMap(f => next.map(n => f + n));
    });
    return forms.filter(f => f.length >= 2);
  }

  // Everything a wiki may call this game. aliases: titles that redirect to the
  // game's page, such as "SS" or "Zelda Wii". remake: it shares its title with an
  // older game. otherGames: titles of the rest of the series.
  function describeGame(title, { aliases, year, remake, otherGames = [] } = {}) {
    const phrases = new Set(), shorts = new Set();
    const addPhrase = p => {
      const list = words(p).split(' ');
      const i = list.findIndex(isNumeral);
      (i < 0 ? [list] : numeralForms(list[i]).map(n => [...list.slice(0, i), n, ...list.slice(i + 1)]))
        .forEach(l => phrases.add(l.join(' ')));
    };
    const parts = title.split(/:| - /).map(p => p.trim()).filter(Boolean);
    addPhrase(title);
    initials(title).forEach(s => shorts.add(s));
    // In "Apollo Justice: Ace Attorney" the second part is the series.
    const isSeries = p => otherGames.filter(t => ` ${words(t)} `.includes(` ${words(p)} `) && words(t) !== words(title)).length > 2;
    parts.slice(1).filter(p => words(p).includes(' ') && !isSeries(p)).forEach(p => {
      addPhrase(p);
      addPhrase(p.replace(/^(the|an?) /i, ''));  // "Twin Snakes"
      initials(p).forEach(s => shorts.add(s));
    });
    // "Metal Gear Solid 2: Sons of Liberty" is also just "Metal Gear Solid 2".
    if (parts.length > 1 && isNumeral(words(parts[0]).split(' ').pop())) {
      addPhrase(parts[0]);
      initials(parts[0]).forEach(s => shorts.add(s));
    }
    // The first game of a series is often numbered on its wiki: "MGS1".
    const list = words(title).split(' ');
    if (parts.length === 1 && list.length > 1 && !list.some(isNumeral)) shorts.add(list.map(w => w[0]).join('') + '1');
    // "FFVII Remake"
    if (list.length > 2 && startsOther(list[list.length - 1]) && !isNumeral(list[list.length - 1])) {
      initials(list.slice(0, -1).join(' ')).forEach(s => phrases.add(`${s} ${list[list.length - 1]}`));
    }
    (aliases || []).forEach(a => {
      if (/^[A-Z0-9][A-Za-z0-9]{1,6}$/.test(a) && /[A-Z0-9].*[A-Z0-9]/.test(a)) shorts.add(a.toLowerCase());
      else if (words(a).includes(' ')) addPhrase(a.replace(/\s*\([^)]*\)$/, ''));
    });
    if (remake) {
      [...phrases].forEach(p => phrases.add(`${p} remake`));
      [...shorts].forEach(s => shorts.add(`${s}r`));
    }
    // "SH 2" for "SH2".
    [...shorts].filter(s => /^[a-z]{2,}\d+$/.test(s)).forEach(s => phrases.add(s.replace(/(\d+)$/, ' $1')));
    return { phrases: [...phrases].filter(Boolean), shorts: [...shorts], year: String(year || '') };
  }

  // Words that turn a game's name into another game's: "Mass Effect 2",
  // "Final Fantasy VII Remake".
  const OTHER_GAME = /^(\d{1,2}|[ivx]+|r|make|remake|rebirth|reunion|legends|online|tactics)$/;

  const startsOther = after => OTHER_GAME.test(words(after).split(' ')[0]);

  // Does this text name the game?
  function namesGame(text, game) {
    if (!text) return false;
    return [words(text), splitWords(text)].some(t => {
      const padded = ` ${t} `;
      return [...game.shorts, ...game.phrases].some(p => {
        for (let i = padded.indexOf(` ${p} `); i >= 0; i = padded.indexOf(` ${p} `, i + 1)) {
          if (!startsOther(padded.slice(i + p.length + 1))) return true;
        }
        return false;
      });
    }) || game.shorts.some(s => s.length > 2 && hasRunTogether(text, s));
  }

  // Run together with the name: "ZeldaALttP.png", "FF7Art", but not the "FFVII" in
  // "FFVIIR" or the "MGS" in "MGS2".
  function hasRunTogether(text, short) {
    const lower = text.toLowerCase();
    for (let i = lower.indexOf(short); i >= 0; i = lower.indexOf(short, i + 1)) {
      const found = text.substr(i, short.length), after = text.slice(i + short.length);
      if (/^[A-Z0-9].*[A-Z0-9]$/.test(found) && !/[A-Z0-9]$/.test(text.slice(0, i)) &&
          !/^(\d|[A-Z](?![a-z])|make)/.test(after) && !startsOther(after)) return true;
    }
    return false;
  }

  // Tells whether a text names a different game of the series. otherGames: titles.
  function describeOthers(title, otherGames) {
    const game = describeGame(title, { otherGames });
    // "Metal Gear" is also part of "Metal Gear Solid", and an expansion's title
    // starts with the game's own.
    const others = otherGames.filter(t => words(t) !== words(title)).map(t => describeGame(t)).map(o => ({
      ...o,
      phrases: o.phrases.filter(p => !game.phrases.some(own => ` ${own} `.includes(` ${p} `))),
      shorts: o.shorts.filter(s => !game.shorts.includes(s)),
    }));
    // "FFVII Rebirth", seen from Final Fantasy VII.
    otherGames.forEach(t => game.phrases.filter(p => words(t).startsWith(`${p} `)).forEach(p => {
      const rest = words(t).slice(p.length + 1);
      others.push({ phrases: game.shorts.map(s => `${s} ${rest}`), shorts: [], year: '' });
    }));
    // "ME3" and "Mass Effect 3", seen from Mass Effect 2.
    const list = words(title.split(/:| - /)[0]).split(' ');
    const own = isNumeral(list[list.length - 1]) ? list.pop() : '1';
    const start = list.map(w => w[0]).join('');
    for (let n = 1; n <= 16; n++) {
      if (numeralForms(own).includes(String(n)) || (n === 1 && own === '1')) continue;
      others.push({ phrases: numeralForms(String(n)).map(f => `${list.join(' ')} ${f}`),
                    shorts: start.length > 1 ? numeralForms(String(n)).map(f => start + f) : [], year: '' });
    }
    return others;
  }

  // Short names only count in capitals here, since "me" and "tp" are also words.
  function namesOther(text, others) {
    const tokens = String(text).match(/[A-Za-z0-9]+/g) || [];
    const shorts = new Set(tokens.filter((w, i) => /^[A-Z0-9].*[A-Z0-9]$/.test(w) && !startsOther(tokens[i + 1]))
      .map(w => w.toLowerCase()));
    return others.some(g => namesGame(text, { ...g, shorts: [] }) || g.shorts.some(s => shorts.has(s)));
  }

  // ── Reading a page ──────────────────────────────────
  const FILE = /([^\[\]|{}=\n<>:]+\.(?:png|jpe?g|webp|gif))/gi;

  // Where a [[File:...]] link ends, allowing for links inside its caption.
  function linkEnd(text, from) {
    let depth = 1;
    for (let i = from; i < text.length && i < from + 1500; i++) {
      if (text.startsWith('[[', i)) { depth++; i++; }
      else if (text.startsWith(']]', i)) { if (--depth === 0) return i; i++; }
    }
    return from;
  }

  // Every picture on the page: { file, caption, key, headings }.
  // key: the infobox field it's in, such as "mgs2image".
  function listPictures(wikitext) {
    const text = wikitext.replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<ref[^>]*\/>/gi, '').replace(/<ref[\s\S]*?<\/ref>/gi, '');
    const pictures = [];
    let headings = [], offset = 0;
    text.split('\n').forEach(line => {
      const h = /^(={2,6})\s*(.*?)\s*\1\s*$/.exec(line);
      if (h) headings = [...headings.filter(x => x.level < h[1].length), { level: h[1].length, text: h[2] }];
      else {
        [...line.matchAll(FILE)].forEach(m => {
          const before = line.slice(0, m.index), end = m.index + m[0].length;
          const inLink = /\[\[\s*(File|Image)\s*:\s*$/i.test(before);
          let caption = '';
          if (inLink) caption = text.slice(offset + end, linkEnd(text, offset + end));
          else if (line[end] === '|') caption = line.slice(end);
          const field = /^\s*\|\s*([\w -]+?)\s*=/.exec(before);
          pictures.push({
            file: m[1].replace(/_/g, ' ').trim(), key: field ? field[1] : '',
            caption: caption.replace(/\|\s*(thumb(nail)?|left|right|center|none|frame(d|less)?|[\dx]+px)\s*(?=\||$)/gi, ' '),
            headings: headings.map(x => x.text),
          });
        });
      }
      offset += line.length + 1;
    });
    return pictures;
  }

  const PORTRAIT = /\b(render|art|artwork|model|portrait|official|profile|full|promo|character|charshot)\b/;
  const POOR     = /\b(sprite|screenshot|scene|concept|sketch|gif|beta|unused|sleeping|memory|and|vs|with)\b/;
  const NOT_THEM = /\b(icon|map|logo|symbol|flag|signature|trophy|spirit|stock|amiibo|figure|statue|figurine|merchandise|card|badge|emblem|medal|scan|cover|boxart|box|weapon|costume|outfit|letter|helm|helmet|gauntlets|leggings|message|armou?r|sword|shield|pin|pins|poster|plush|sticker|soundtrack)\b/;

  const sameFile = (a, b) => words(a) === words(b);

  // Pictures of this character in this game, best first: [{ file, portrait, score }].
  // Empty when the page's main picture will do. main: that picture's file name.
  // The character is in several games if the text or categories name another one.
  function picturesFromGame({ text, name, main, categories }, game, others) {
    const all = listPictures(text);
    const describe = p => [p.file.replace(/\.\w+$/, ''), p.caption, p.key.replace(/(image|img|pic|picture|photo|art)\d*$/i, '')];
    const shown = main ? all.filter(p => sameFile(p.file, main)) : [];
    const mainText = [String(main || '').replace(/\.\w+$/, ''), ...shown.flatMap(describe)];
    const mainIsOther = mainText.some(t => t && namesOther(t, others));
    if (main && !mainIsOther) {
      if (mainText.some(t => namesGame(t, game))) return [];
      const inOthers = [...categories, ...new Set(all.flatMap(p => p.headings))].some(t => namesOther(t, others));
      if (!inOthers) return [];
    }

    const nameWords = words(name).split(' ').filter(w => w.length > 2);
    return all.map((p, i) => {
      const [file, caption, key] = describe(p), about = splitWords(file);
      const inFile = namesGame(file, game), inCaption = namesGame(caption, game) || (key && namesGame(key, game));
      const inHeading = p.headings.some(h => namesGame(h, game));
      if (!inFile && !inCaption && !inHeading) return null;
      if (namesOther(file, others)) return null;

      // "RE4 (2005)" is not the 2023 game.
      const years = (`${file} ${caption}`.match(/\((19|20)\d\d\)/g) || []).map(y => y.slice(1, 5));
      if (game.year && years.length && !years.includes(game.year)) return null;

      let score = (inFile ? 5 : inCaption ? 4 : 3) + (inFile + !!inCaption + inHeading > 1 ? 1 : 0);
      const compact = ` ${about} ${words(file)}`;
      if (nameWords.some(w => compact.includes(w))) score += 2.5;
      else if (!p.headings.length) score += 1;  // infobox pictures show the character
      if (PORTRAIT.test(about)) score += 1.5;
      if (POOR.test(about) || /&/.test(file) || /\b(and|with|sketch|concept|unused|beta)\b/i.test(caption)) score -= 1.5;
      if (NOT_THEM.test(about) || /\b(figure|figurine|statue|toy|cosplay)\b/i.test(caption)) score -= 5;
      return { file: p.file, portrait: PORTRAIT.test(about), score: score - i * 0.001 };
    }).filter(p => p && p.score >= MIN_SCORE).sort((a, b) => b.score - a.score)
      .filter((p, i, list) => list.findIndex(x => sameFile(x.file, p.file)) === i);
  }

  const MIN_SCORE = 4;

  // The best of them once their sizes are known: [{ score, portrait, width, height, ... }].
  // Wide pictures are usually scenes, and tiny ones are sprites.
  function bestPicture(pictures) {
    const isWide = p => p.width > p.height * 1.25;
    return pictures.map(p => ({ ...p, score: p.score - (isWide(p) ? (p.portrait ? 1 : 4) : 0) - (p.height < 120 ? 2 : 0) }))
      .filter(p => p.score >= MIN_SCORE).sort((a, b) => b.score - a.score)[0] || null;
  }

  return { describeGame, describeOthers, namesGame, namesOther, picturesFromGame, bestPicture };
})();
