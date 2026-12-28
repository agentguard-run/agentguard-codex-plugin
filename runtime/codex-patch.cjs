'use strict';
// Reads an apply_patch edit the way Codex does. This follows codex-rs/apply-patch 0.180.0 step by step (streaming_parser,
// seek_sequence, file_update, text_file): a protection must see every file Codex would touch, and the page check must
// rebuild the text Codex would write. Nothing is written here. tests/codex-edit-field.test.cjs holds pages the real Codex wrote.
// Codex hands hooks the patch as tool_input.command. The other names are kept for other hosts and older versions.
const PATCH_FIELDS = ['command', 'patch', 'input', 'diff'];
const PATCH_KEY = new RegExp(`^(?:${PATCH_FIELDS.join('|')})$`, 'i');
const APPLY_PATCH = /(?:^|[._])apply_patch$/i;
// Rust's white space. JavaScript's own trim differs: it leaves U+0085 and takes U+FEFF.
const blank = code => code === 32 || code >= 9 && code <= 13 || code === 0x85 || code === 0xA0 || code === 0x1680 || code >= 0x2000 && code <= 0x200A
  || code === 0x2028 || code === 0x2029 || code === 0x202F || code === 0x205F || code === 0x3000;
function trimEnd(text) { let end = text.length; while (end && blank(text.charCodeAt(end - 1))) end--; return text.slice(0, end); }
function trim(text) { const out = trimEnd(text); let start = 0; while (start < out.length && blank(out.charCodeAt(start))) start++; return out.slice(start); }
const fold = text => trim(text).replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u2018-\u201B]/g, "'")
  .replace(/[\u201C-\u201F]/g, '"').replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
const withoutReturn = line => line.endsWith('\r') ? line.slice(0, -1) : line;
const unsupported = () => { throw new Error('page_patch_unsupported'); };

function patchText(input) {
  if (typeof input === 'string') return input;
  const texts = PATCH_FIELDS.map(key => input?.[key]).filter(value => typeof value === 'string');
  return texts.find(text => text.includes('*** Begin Patch')) ?? texts[0];
}
// One entry per file header, or an error where Codex refuses the whole patch and touches nothing.
function patchFiles(text) {
  let lines = trim(text).split('\n').map((line, index, all) => index < all.length - 1 ? withoutReturn(line) : line);
  const framed = list => list.length > 0 && trim(list[0]) === '*** Begin Patch' && trim(list.at(-1)) === '*** End Patch';
  if (!framed(lines)) {
    if (lines.length < 4 || !/^<<(?:EOF|'EOF'|"EOF")$/.test(lines[0]) || !lines.at(-1).endsWith('EOF')) unsupported();
    lines = lines.slice(1, -1); if (!framed(lines)) unsupported();
  }
  const files = []; let file = null, environment = false, ended = false;
  const hollow = chunk => chunk && !chunk.old.length && !chunk.add.length;
  // An update needs at least one change, and a change needs at least one line.
  const close = () => { if (file?.kind === 'Update' && (!file.chunks.length || hollow(file.chunks.at(-1)))) unsupported(); };
  for (let index = 1; index < lines.length; index++) {
    const final = index === lines.length - 1, line = final ? lines[index] : withoutReturn(lines[index]);
    // Codex takes a last line that ends the patch once more.
    if (ended) { if (trim(line) && !(final && trim(line) === '*** End Patch')) unsupported(); continue; }
    // In an update a line that starts with a blank is page text, whatever it says. The last line always ends the patch.
    const update = file?.kind === 'Update', bare = update && !final ? trimEnd(line) : trim(line);
    if (!file && bare.startsWith('*** Environment ID:')) { if (environment || !trim(bare.slice(19))) unsupported(); environment = true; continue; }
    if (bare === '*** End Patch') { close(); ended = true; continue; }
    const header = /^\*\*\* (Add|Update|Delete) File: ([^]*)$/.exec(bare);
    if (header) { close(); file = {kind: header[1], name: header[2], ...(header[1] === 'Update' ? {chunks: []} : header[1] === 'Add' ? {content: ''} : {})}; files.push(file); continue; }
    if (file?.kind === 'Add' && line.startsWith('+')) { file.content += line.slice(1) + '\n'; continue; }
    if (!update) unsupported();
    const {chunks} = file, last = chunks.at(-1), context = bare === '@@' || bare.startsWith('@@ ');
    if (last?.end) { if (!bare) continue; if (!context) unsupported(); }
    if (!chunks.length && file.move === undefined && bare.startsWith('*** Move to: ')) { file.move = bare.slice(13); continue; }
    if (context) { if (hollow(last)) unsupported(); chunks.push({context: bare === '@@' ? null : bare.slice(3), old: [], add: [], kept: [], end: false}); continue; }
    if (bare === '*** End of File') { if (hollow(last)) unsupported(); if (last) last.end = true; continue; }
    const sign = line[0] ?? ' ', rest = line.slice(1);
    if (sign !== ' ' && sign !== '+' && sign !== '-') unsupported();
    if (!last) chunks.push({context: null, old: [], add: [], kept: [], end: false});
    const chunk = chunks.at(-1);
    if (sign === ' ') chunk.kept.push([chunk.old.length, chunk.add.length]);
    if (sign !== '+') chunk.old.push(rest);
    if (sign !== '-') chunk.add.push(rest);
  }
  return files;
}
// Every path a patch names as a file it adds, changes, deletes or moves to. Codex touches nothing when it cannot read the
// patch. Another host or a later Codex may read it, so then every line that looks like a file header counts.
function patchTargets(text) {
  if (typeof text !== 'string' || !text.includes('*** ')) return [];
  try { return patchFiles(text).flatMap(({name, move}) => move === undefined ? [name] : [name, move]); } catch { /* Read it loosely. */ }
  const targets = [];
  for (const line of text.split('\n')) {
    const header = line.includes('*** ') && /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): ([^]+)$/.exec(trim(line));
    if (header) targets.push(header[1]);
  }
  return targets;
}
// Codex looks for the exact lines first, then without blanks at the end, then without blanks on both sides, then with
// typographic quotes, dashes and spaces read as plain ones. Lines become numbers, so a search costs one pass over the page.
const VIEWS = [line => line, trimEnd, trim, fold];
function searcher(lines) {
  const views = [];
  const view = index => views[index] ??= (() => {
    const known = new Map(), ids = lines.map(line => { const seen = VIEWS[index](line); let id = known.get(seen); if (id === undefined) known.set(seen, id = known.size); return id; });
    return {known, ids};
  })();
  return (pattern, from, atEnd) => {
    if (!pattern.length) return from;
    const start = atEnd ? Math.max(lines.length - pattern.length, from) : from;
    if (start + pattern.length > lines.length) return -1;
    for (let index = 0; index < VIEWS.length; index++) {
      const {known, ids} = view(index), wanted = pattern.map(line => known.get(VIEWS[index](line)));
      if (wanted.includes(undefined)) continue;
      const back = [0];
      for (let at = 1, size = 0; at < wanted.length; at++) { while (size && wanted[at] !== wanted[size]) size = back[size - 1]; if (wanted[at] === wanted[size]) size++; back.push(size); }
      for (let at = start, size = 0; at < ids.length; at++) {
        while (size && ids[at] !== wanted[size]) size = back[size - 1];
        if (ids[at] === wanted[size]) size++;
        if (size === wanted.length) return at - size + 1;
      }
    }
    return -1;
  };
}
// The page after an update, or an error where Codex would refuse it. Lines the patch keeps stay as they are on the page,
// with their own line end; new lines take the page's first one.
function applyUpdate(before, chunks, check = () => {}) {
  if (typeof before !== 'string') throw new Error('page_file_missing');
  const lines = [], ends = [], split = /\r\n|\r|\n/g; let start = 0, match;
  while ((match = split.exec(before))) { lines.push(before.slice(start, match.index)); ends.push(match[0]); start = split.lastIndex; }
  if (start < before.length) lines.push(before.slice(start));
  const newline = ends[0] ?? '\n', find = searcher(lines), changes = []; let from = 0;
  for (const {context, old, add, kept, end} of chunks) {
    check();
    if (context !== null) { const at = find([context], from, false); if (at < 0) throw new Error('page_patch_context'); from = at + 1; }
    if (!old.length) { changes.push([lines.length, 0, add]); continue; }
    let pattern = old, next = add, at = find(pattern, from, end);
    if (at < 0 && pattern.at(-1) === '') {
      // A blank last line stands for the newline that ends the page.
      pattern = pattern.slice(0, -1); if (next.at(-1) === '') next = next.slice(0, -1);
      at = find(pattern, from, end);
    }
    if (at < 0) throw new Error('page_patch_mismatch');
    let oldFrom = 0, newFrom = 0;
    for (const [oldKept, newKept] of kept) {
      if (oldKept >= pattern.length || newKept >= next.length) break;
      if (oldFrom !== oldKept || newFrom !== newKept) changes.push([at + oldFrom, oldKept - oldFrom, next.slice(newFrom, newKept)]);
      oldFrom = oldKept + 1; newFrom = newKept + 1;
    }
    if (oldFrom !== pattern.length || newFrom !== next.length) changes.push([at + oldFrom, pattern.length - oldFrom, next.slice(newFrom)]);
    from = at + pattern.length;
  }
  const output = []; let copied = 0;
  const copy = until => { for (; copied < until; copied++) output.push(lines[copied], ends[copied] ?? newline); };
  for (const [at, size, add] of changes.sort((a, b) => a[0] - b[0])) { copy(at); for (const text of add) output.push(text, newline); copied = at + size; }
  copy(lines.length);
  return output.join('');
}
module.exports = {APPLY_PATCH, PATCH_KEY, patchText, patchTargets, patchFiles, applyUpdate};
