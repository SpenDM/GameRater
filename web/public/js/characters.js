// Character View: an ordered grid of favorite characters per release year, plus
// one for All Time.
//
// Loaded after rater.js and shares its globals (state, currentYear, drag and
// touch helpers). Characters live in their own Firestore document, so saving
// or refreshing the games list never touches them.
//
// A character: { id, name, game, image, stored }
//   image   remote picture URL from the character search ('' if none)
//   stored  true when a resized copy of the picture is saved under this id

let CHARACTERS = {};              // { [year or ALL_TIME]: [character, ...] } in display order
let characterStore = null;        // persistence hooks from the launcher (or null)
let characterLoadError = false;   // true: saved characters couldn't be read
const characterPictures = new Map();  // id -> data URL of the stored copy

let charDrag = null;  // { mode: 'candidate', title } | { mode: 'move', id }

document.addEventListener('dragover', e => { if (charDrag) startAutoScroll(e.clientY); });

// Called by initRater. Re-initializing with the same store (after a games
// refresh) keeps the characters already in memory, including unsaved edits.
function initCharacters(store) {
  if (store && store === characterStore) return;
  characterStore = store || null;
  CharacterSearch.setChosenWikis((store && store.wikis) || {});
  characterLoadError = !!(store && store.loadError);
  characterPictures.clear();
  dirtyCharacterYears.clear();
  CHARACTERS = {};
  Object.entries((store && store.years) || {}).forEach(([yr, list]) => {
    CHARACTERS[yr] = Array.from(list || []).map(c => ({
      id:     String(c.id),
      name:   c.name  || '',
      game:   c.game  || '',
      image:  c.image || '',
      stored: !!c.stored,
    }));
  });
}

function yearCharacters() {
  return CHARACTERS[currentYear] || (CHARACTERS[currentYear] = []);
}

// ── Autosave ──────────────────────────────────────────
const dirtyCharacterYears = new Set();
let characterSaveTimer = null;

function markCharactersDirty(yr) {
  dirtyCharacterYears.add(String(yr));
  clearTimeout(characterSaveTimer);
  characterSaveTimer = setTimeout(saveDirtyCharacters, 500);
}

async function saveDirtyCharacters() {
  if (!characterStore) return;
  const store = characterStore;
  for (const yr of [...dirtyCharacterYears]) {
    dirtyCharacterYears.delete(yr);
    // On failure the year stays dirty and is retried with the next edit.
    if (!await store.saveYear(yr, CHARACTERS[yr] || [])) dirtyCharacterYears.add(yr);
  }
}

// ── Pictures ──────────────────────────────────────────
const PICTURE_MAX_PX = 480;

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (/^https?:/i.test(src)) img.crossOrigin = 'anonymous';
    img.onload  = () => resolve(img);
    img.onerror = () => reject(new Error('That picture could not be read.'));
    img.src = src;
  });
}

// Shrink a picture to a small JPEG data URL, so each one fits easily in a
// Firestore document (1 MB limit) and exports without cross-origin problems.
async function shrinkPicture(src) {
  const img   = await loadImage(src);
  const scale = Math.min(1, PICTURE_MAX_PX / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width  = Math.max(1, Math.round(img.naturalWidth  * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#1f1f2a';  // JPEG has no transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}

async function shrinkPictureFile(file) {
  const url = URL.createObjectURL(file);
  try { return await shrinkPicture(url); }
  finally { URL.revokeObjectURL(url); }
}

async function storePicture(character, dataUrl, yr) {
  characterPictures.set(character.id, dataUrl);
  if (!characterStore || !await characterStore.savePicture(character.id, dataUrl)) return;
  character.stored = true;
  markCharactersDirty(yr);
}

// Keep our own copy of a searched picture. If the host doesn't allow copying,
// the character simply keeps using the remote URL.
async function copyRemotePicture(character, yr) {
  try {
    const dataUrl = await shrinkPicture(character.image);
    // Skip if the character was removed or given another picture meanwhile.
    if (!(CHARACTERS[yr] || []).includes(character) || characterPictures.has(character.id)) return;
    await storePicture(character, dataUrl, yr);
  } catch (e) { /* keep the remote URL */ }
}

async function resolvePicture(character) {
  if (characterPictures.has(character.id)) return characterPictures.get(character.id);
  if (character.stored && characterStore) {
    const dataUrl = await characterStore.loadPicture(character.id);
    if (characterPictures.has(character.id)) return characterPictures.get(character.id);
    if (dataUrl) { characterPictures.set(character.id, dataUrl); return dataUrl; }
  }
  return character.image;
}

// Pictures are CSS backgrounds rather than <img>, because html2canvas ignores
// object-fit and would stretch them in exports. The initial shows until (or
// unless) the picture loads.
function fillPicture(el, src, name) {
  el.style.backgroundImage = '';
  el.textContent = getInitial(name || '');
  if (!src) return Promise.resolve();
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      el.style.backgroundImage = `url("${src.replace(/["\\\n]/g, encodeURIComponent)}")`;
      el.textContent = '';
      resolve();
    };
    img.onerror = resolve;
    img.src = src;
  });
}

function buildPicture(name) {
  const pic = document.createElement('div');
  pic.className = 'char-picture';
  pic.setAttribute('role', 'img');
  pic.setAttribute('aria-label', name);
  return pic;
}

// ── Grid ──────────────────────────────────────────────
function buildCharacterItem(character) {
  const item = document.createElement('div');
  item.className = 'char-item';
  item.draggable = true;
  item.dataset.charId = character.id;
  item.title = 'Click to edit, drag to reorder';

  const pic = buildPicture(character.name);
  item.pictureReady = resolvePicture(character).then(src => fillPicture(pic, src, character.name));
  pic.textContent = getInitial(character.name);

  const name = document.createElement('div');
  name.className = 'char-name';
  name.textContent = character.name;
  const game = document.createElement('div');
  game.className = 'char-game';
  game.textContent = character.game;
  item.append(pic, name, game);

  let wasDragged = false;
  item.addEventListener('click', () => {
    if (wasDragged) { wasDragged = false; return; }
    openCharacterEditor({ character });
  });
  item.addEventListener('dragstart', e => {
    wasDragged = true;
    charDrag = { mode: 'move', id: character.id };
    setTimeout(() => item.classList.add('dragging'), 0);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', character.name);
  });
  item.addEventListener('dragend', () => {
    // No click follows a completed drag, so don't swallow the next real one.
    setTimeout(() => { wasDragged = false; }, 0);
    endCharacterDrag(item);
  });
  item.addEventListener('dragover', e => {
    if (!charDrag) return;
    e.preventDefault();
    clearDropHighlights();
    if (dropsBefore(item, e.clientX)) item.classList.add('drop-before');
  });
  item.addEventListener('dragleave', () => item.classList.remove('drop-before'));
  item.addEventListener('drop', e => {
    if (!charDrag) return;
    e.preventDefault();
    e.stopPropagation();
    dropCharacter(charDrag, character.id, dropsBefore(item, e.clientX));
  });
  attachTouchDrag(item, () => ({ kind: 'character', mode: 'move', id: character.id }));
  return item;
}

function dropsBefore(el, x) {
  const rect = el.getBoundingClientRect();
  return x < rect.left + rect.width / 2;
}

function endCharacterDrag(item) {
  item.classList.remove('dragging');
  clearDropHighlights();
  cancelAutoScroll();
  charDrag = null;
}

function insertCharacter(character, targetId, insertBefore) {
  const list = yearCharacters();
  const idx  = targetId === null ? -1 : list.findIndex(c => c.id === targetId);
  if (idx === -1) list.push(character);
  else list.splice(insertBefore ? idx : idx + 1, 0, character);
}

// A game dropped on the grid asks for a character; a character is reordered.
// targetId === null means the end of the grid.
function dropCharacter(drag, targetId, insertBefore) {
  if (drag.mode === 'candidate') {
    const game = findGameByTitle(drag.title);
    if (game) openCharacterSearch(game, { targetId, insertBefore });
    return;
  }
  if (drag.id === targetId) return;
  const list = yearCharacters();
  const from = list.findIndex(c => c.id === drag.id);
  if (from === -1) return;
  insertCharacter(list.splice(from, 1)[0], targetId, insertBefore);
  markCharactersDirty(currentYear);
  renderCharacters();
}

function buildCharacterGrid() {
  const grid = document.createElement('div');
  grid.className = 'char-grid tier-covers';
  const list = yearCharacters();
  if (list.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'tier-empty';
    empty.textContent = 'Drag a game up here to add a favorite character.';
    grid.appendChild(empty);
  }
  list.forEach(c => grid.appendChild(buildCharacterItem(c)));

  grid.addEventListener('dragover', e => {
    if (!charDrag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    grid.classList.add('drag-over');
  });
  grid.addEventListener('dragleave', e => {
    if (!grid.contains(e.relatedTarget)) grid.classList.remove('drag-over');
  });
  grid.addEventListener('drop', e => {
    if (!charDrag) return;
    e.preventDefault();
    dropCharacter(charDrag, null, false);
  });
  return grid;
}

function buildCharacterCandidate(game) {
  const item = buildCandidateCover(game);
  item.addEventListener('dragstart', e => {
    charDrag = { mode: 'candidate', title: game.title };
    setTimeout(() => item.classList.add('dragging'), 0);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', game.title);
  });
  item.addEventListener('dragend', () => endCharacterDrag(item));
  attachTouchDrag(item, () => ({ kind: 'character', mode: 'candidate', title: game.title }));
  return item;
}

function renderCharacters() {
  const container = document.getElementById('character-view');
  container.innerHTML = '';
  if (characterLoadError) {
    container.innerHTML =
      '<div class="empty">Your characters could not be loaded. Reload the page to try again.</div>';
    return;
  }
  container.appendChild(buildCharacterGrid());
  container.appendChild(buildCandidatesSection('Games', buildCharacterCandidate));
}

// ── Dialogs ───────────────────────────────────────────
let closeCharacterDialog = () => {};

function openCharacterDialog(title) {
  closeCharacterDialog();
  const overlay = document.createElement('div');
  overlay.className = 'char-overlay';
  overlay.innerHTML = `
    <div class="char-dialog" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
      <div class="char-dialog-head">
        <span class="char-dialog-title">${escapeHtml(title)}</span>
        <button type="button" class="char-dialog-close" aria-label="Close">&times;</button>
      </div>
      <div class="char-dialog-body"></div>
    </div>`;
  const onKey = e => { if (e.key === 'Escape') close(); };
  function close() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    closeCharacterDialog = () => {};
  }
  overlay.addEventListener('mousedown', e => { if (e.target === overlay) close(); });
  overlay.querySelector('.char-dialog-close').addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
  closeCharacterDialog = close;
  return overlay.querySelector('.char-dialog-body');
}

function addCharacter(fields, position, dataUrl) {
  const character = {
    id: crypto.randomUUID(), name: fields.name, game: fields.game,
    image: fields.image || '', stored: false,
  };
  const yr = currentYear;
  insertCharacter(character, position.targetId, position.insertBefore);
  markCharactersDirty(yr);
  if (dataUrl) storePicture(character, dataUrl, yr);
  else if (character.image) copyRemotePicture(character, yr);
  closeCharacterDialog();
  renderCharacters();
}

const SEARCH_DEBOUNCE_MS = 300;

const FIRST_ROWS = 8;  // rows whose pictures are matched to the game right away

function openCharacterSearch(game, position) {
  const body = openCharacterDialog(`Add a character from ${game.title}`);
  body.innerHTML = `
    <input type="text" class="char-input" placeholder="Character name" aria-label="Character name"
           autocomplete="off" autocapitalize="words" spellcheck="false" />
    <div class="char-dropdown">
      <div class="char-results" role="listbox"></div>
      <div class="char-status" aria-live="polite"></div>
      <button type="button" class="char-add-btn">Add Character</button>
    </div>
    <div class="char-credit"></div>
    <form class="char-wiki" hidden>
      <input type="text" class="char-input" inputmode="url" autocomplete="off" spellcheck="false"
             placeholder="Link to a wiki on fandom.com or wiki.gg" aria-label="Wiki link" />
      <button type="submit" class="char-btn">Use this wiki</button>
      <div class="char-status" aria-live="polite"></div>
    </form>`;
  const input   = body.querySelector('.char-input');
  const results = body.querySelector('.char-results');
  const status  = body.querySelector('.char-status');
  const credit  = body.querySelector('.char-credit');

  let timer = null, request = null, highlighted = -1, choosing = false;

  function highlight(i) {
    const rows = [...results.children];
    highlighted = rows.length ? (i + rows.length) % rows.length : -1;
    rows.forEach((r, n) => r.classList.toggle('active', n === highlighted));
    if (rows[highlighted]) rows[highlighted].scrollIntoView({ block: 'nearest' });
  }

  function addRows(list) {
    list.forEach((r, n) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'char-result';
      row.setAttribute('role', 'option');
      const pic = buildPicture(r.name);
      // The main picture may be from another game, so wait for the right one.
      if (r.gameImage && n < FIRST_ROWS) r.gameImage().then(src => fillPicture(pic, src || r.image, r.name));
      else fillPicture(pic, r.image, r.name);
      const label = document.createElement('span');
      label.textContent = r.name;
      row.append(pic, label);
      row.addEventListener('click', async () => {
        if (choosing) return;
        choosing = true;
        row.classList.add('active');
        const image = (r.gameImage && await r.gameImage()) || r.image;
        // Closed while the picture was loading.
        if (row.isConnected) addCharacter({ name: r.name, game: game.title, image }, position);
      });
      results.appendChild(row);
    });
  }

  function show(found) {
    results.innerHTML = '';
    highlighted = -1;
    addRows(found.results);
    if (found.others.length) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'char-more';
      more.textContent = `Show ${found.others.length} from other games on ${found.source.name}`;
      more.addEventListener('click', () => { more.remove(); status.textContent = ''; addRows(found.others); });
      results.appendChild(more);
    }
    showCredit(found.source);
    status.textContent = found.results.length ? ''
      : found.source ? 'No matches in this game. You can still add this character yourself.'
      : 'No wiki found for this game. You can still add the character yourself.';
  }

  function showCredit(source) {
    credit.innerHTML = (source
      ? `Names and pictures from <a href="${escapeHtml(source.url)}" target="_blank" rel="noopener">${escapeHtml(source.name)}</a>. `
      : '') + `<button type="button" class="char-link">${source ? 'Wrong wiki?' : 'Choose a wiki'}</button>`;
    credit.querySelector('.char-link').addEventListener('click', () => {
      wikiForm.hidden = !wikiForm.hidden;
      if (!wikiForm.hidden) wikiForm.querySelector('.char-input').focus();
    });
  }

  // For the rare game that's matched to the wrong wiki or none. The choice is
  // saved with the user's characters.
  const wikiForm = body.querySelector('.char-wiki');
  wikiForm.addEventListener('submit', async e => {
    e.preventDefault();
    const note = wikiForm.querySelector('.char-status');
    note.textContent = 'Checking…';
    try {
      const { slug, wiki } = await CharacterSearch.chooseWiki(game, wikiForm.querySelector('.char-input').value);
      if (characterStore) characterStore.saveWiki(slug, wiki);
      note.textContent = '';
      wikiForm.hidden = true;
      showCredit({ name: wiki, url: `https://${wiki}/` });
      run();
      input.focus();
    } catch (err) { note.textContent = err.message; }
  });

  async function run() {
    if (request) request.abort();
    const query = input.value.trim();
    if (!query) { results.innerHTML = ''; status.textContent = ''; return; }
    const mine = request = new AbortController();
    status.textContent = 'Searching…';
    try {
      const found = await CharacterSearch.search(game, query, mine.signal);
      if (mine === request && !mine.signal.aborted) show(found);
    } catch (e) {
      if (mine !== request || mine.signal.aborted) return;
      results.innerHTML = '';
      status.textContent = 'Search is not available right now. You can still add the character yourself.';
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, SEARCH_DEBOUNCE_MS);
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); highlight(highlighted + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); highlight(highlighted < 0 ? -1 : highlighted - 1); }
    else if (e.key === 'Enter' && results.children[highlighted]) results.children[highlighted].click();
  });
  body.querySelector('.char-add-btn').addEventListener('click', () => {
    if (request) request.abort();
    openCharacterEditor({ game, position, name: input.value.trim() });
  });
  CharacterSearch.prepare(game);
  input.focus();
}

// Edit an existing character ({ character }) or enter a custom one
// ({ game, position, name }).
function openCharacterEditor({ character, game, position, name }) {
  const yr = currentYear;
  const gameTitle = character ? character.game : game.title;
  const body = openCharacterDialog(character ? 'Edit character' : 'Add Character');
  body.innerHTML = `
    <form class="char-form">
      <div class="char-form-picture">
        <div class="char-picture" role="img" aria-label="Picture"></div>
        <button type="button" class="char-btn char-upload">Upload picture</button>
        <input type="file" accept="image/*" hidden />
      </div>
      <div class="char-form-fields">
        <label>Name <input type="text" class="char-input" autocomplete="off" autocapitalize="words" required /></label>
        <div class="char-game">${escapeHtml(gameTitle)}</div>
        <div class="char-status" aria-live="polite"></div>
      </div>
      <div class="char-form-actions">
        ${character ? '<button type="button" class="char-btn char-remove">Remove</button>' : ''}
        <button type="submit" class="char-btn char-btn-primary">${character ? 'Save' : 'Add'}</button>
      </div>
    </form>`;
  const pic    = body.querySelector('.char-picture');
  const file   = body.querySelector('input[type=file]');
  const input  = body.querySelector('.char-input');
  const status = body.querySelector('.char-status');
  let upload = null;

  input.value = character ? character.name : (name || '');
  pic.textContent = getInitial(input.value);
  if (character) resolvePicture(character).then(src => { if (!upload) fillPicture(pic, src, character.name); });

  body.querySelector('.char-upload').addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    if (!file.files[0]) return;
    status.textContent = '';
    try {
      upload = await shrinkPictureFile(file.files[0]);
      fillPicture(pic, upload, input.value);
    } catch (e) { status.textContent = e.message; }
    file.value = '';
  });

  body.querySelector('form').addEventListener('submit', e => {
    e.preventDefault();
    const newName = input.value.trim();
    if (!newName) { input.focus(); return; }
    if (!character) {
      addCharacter({ name: newName, game: gameTitle }, position, upload);
      return;
    }
    if (newName !== character.name) { character.name = newName; markCharactersDirty(yr); }
    if (upload) storePicture(character, upload, yr);
    closeCharacterDialog();
    renderCharacters();
  });

  if (character) {
    body.querySelector('.char-remove').addEventListener('click', () => {
      CHARACTERS[yr] = CHARACTERS[yr].filter(c => c !== character);
      if (character.stored && characterStore) characterStore.deletePicture(character.id);
      characterPictures.delete(character.id);
      markCharactersDirty(yr);
      closeCharacterDialog();
      renderCharacters();
    });
  } else {
    input.focus();
  }
}
