'use strict';
// The worker's side of the growth watch. Burn does the watching; this starts
// it while a session is live, writes what is listed to a private file the
// status reader shows, raises one desktop notice per process that starts
// climbing, and carries the person's "Stop it" to Burn. Nothing here decides
// to stop anything: a stop happens only on a growth-stop request, which only
// the person's own key press or command sends.
const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');

const FILE = 'growth-watch.json';
const MAX_LISTED = 12;
const SCRIPT = 'on run argv\n display notification (item 1 of argv) with title (item 2 of argv)\nend run';

// A command line can carry tokens and paths. Only the program and its script name leave this process.
function shortName(command) {
  const text = String(command ?? '').trim();
  const words = text.split(/\s+/).filter(Boolean);
  // The process table joins arguments with single spaces. Two in a row mean an empty argument or one with spaces
  // in it: the positions of the words are then not the positions of the arguments, so only the program is shown.
  const positionsKnown = !/\s{2,}/.test(text);
  const clean = word => path.basename(word).replace(/[^A-Za-z0-9._@+-]/g, '').slice(0, 40);
  const program = clean(words[0] ?? '');
  if (!program) return 'a process';
  // A script name is shown only when it is certainly the script: a language runtime, then nothing but options
  // known to take no separate value, then a plain file path ending in a script extension. Anything else before
  // it (an unknown option, inline code, a module, a subcommand, stdin) and only the program is shown, because
  // from there on a word may be an argument, and arguments can hold keys.
  const HARMLESS = {
    // Each name is written out. A pattern such as "any experimental option" would take in ones that carry a value
    // in the next word (a loader), and that value would be shown as the script.
    node: /^(?:--(?:no-warnings|enable-source-maps|expose-gc|trace-warnings|trace-deprecation|no-deprecation|preserve-symlinks|inspect|inspect-brk|experimental-vm-modules|experimental-strip-types|experimental-require-module|experimental-detect-module)|--(?:max-old-space-size|max-semi-space-size|stack-size|inspect|inspect-brk|inspect-port|title|unhandled-rejections|dns-result-order)=[^=]*)$/,
    python: /^-(?:[uBOsSEIqvbd]|OO)$/,
    ruby: /^-(?:w|W[0-2]?)$/,
    java: /^(?:-X[A-Za-z0-9:+=.-]*|-D[A-Za-z0-9_.-]+(?:=.*)?|-ea|-server|-client|--add-opens=\S+|--add-exports=\S+)$/,
  };
  const kind = /^(?:node(?:js)?|bun|deno)$/.test(program) ? 'node' : /^python(?:3(?:\.\d+)?)?$/.test(program) ? 'python' : program === 'ruby' ? 'ruby' : program === 'java' ? 'java' : null;
  let script = null;
  if (kind && positionsKnown) {
    for (let index = 1; index < words.length; index++) {
      const word = words[index];
      if (HARMLESS[kind].test(word)) continue;
      if (kind === 'java') { if (word === '-jar') script = words[index + 1] ?? null; break; }
      if (!word.startsWith('-')) script = word;
      break;
    }
  }
  const second = script && /^[A-Za-z0-9._@+~\/-]+\.(?:[cm]?[jt]sx?|py|rb|jar)$/.test(script) ? clean(script) : '';
  return second ? `${program} ${second}` : program;
}
// "2 minutes", from the span the growth was really measured over (about four where sizes are whole gigabytes).
function minutes(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return 'a few minutes';
  const count = Math.max(1, Math.round(value / 60000));
  return `${count} minute${count === 1 ? '' : 's'}`;
}
function gigabytes(bytes) {
  // Decimal gigabytes, the same unit the status band uses for swap and disk.
  const value = Number(bytes) / 1e9;
  return Number.isFinite(value) && value >= 0 ? (value >= 10 ? String(Math.round(value)) : value.toFixed(1)) + ' GB' : 'an unknown size';
}
const FRESH_MS = 90_000;
// What the person is shown, and so the only things a stop can name: at most twelve, each with a size measured
// within the last 90 seconds of samples. A process whose size could not be read for longer than that is left out.
function listed(view) {
  const findings = Array.isArray(view?.findings) ? view.findings : [];
  const sampledAt = typeof view?.sampledAt === 'number' ? view.sampledAt : null;
  return findings.filter(item => typeof item?.id === 'string' && /^[a-f0-9]{12}$/.test(item.id)
    && (sampledAt === null || typeof item.sizeAt !== 'number' || sampledAt - item.sizeAt <= FRESH_MS)).slice(0, MAX_LISTED).map(item => ({
    id: item.id, pid: item.pid, name: shortName(item.command), sizeBytes: item.sizeBytes, grewBytes: item.grewBytes, grewOverMs: item.grewOverMs,
    status: item.status === 'stop_sent' ? 'stop_sent' : item.status === 'growing' ? 'growing' : 'holding',
    origin: item.origin === 'grew' ? 'grew' : 'large',
  }));
}
// Writes never run on the worker's reply path: one write at a time, off the event loop, and a newer list replaces
// one still waiting. `keep` says whether the watch is still running when a write finishes.
function privateWriter(file, keep) {
  let writing = false, waiting = null, last = Promise.resolve();
  const temporary = `${file}.tmp-${process.pid}`;
  const drain = async () => {
    while (waiting !== null) {
      const value = waiting; waiting = null;
      try { await fs.promises.writeFile(temporary, JSON.stringify(value), {mode: 0o600}); await fs.promises.rename(temporary, file); }
      catch { try { await fs.promises.unlink(temporary); } catch {} }
    }
    writing = false;
    // The watch stopped while this was in flight: its file must not outlive it.
    if (!keep()) { try { await fs.promises.unlink(file); } catch {} }
  };
  const write = value => { waiting = value; if (!writing) { writing = true; last = drain().catch(() => {}); } };
  // Resolves when nothing is being written: the worker's shutdown and the tests wait on it.
  write.idle = () => last;
  return write;
}
// One notice when a process starts climbing. Honors the person's Mute and Turn off from the stop notices.
function notice(finding, {data, platform = process.platform, launch = execFile, binary, now = Date.now()} = {}) {
  if (launch === execFile && (process.env.AGENTGUARD_NOTIFY_SUPPRESS === '1' || process.env.NODE_TEST_CONTEXT)) return false;
  if (platform !== 'darwin') return false;
  const state = path.join(data, require('./notify-stop.cjs').STATE_FILE);
  try {
    const saved = JSON.parse(fs.readFileSync(state, 'utf8'));
    if (saved?.off === true || (typeof saved?.muteUntil === 'number' && saved.muteUntil * 1000 > now)) return false;
  } catch { /* No saved choice: notices are on. */ }
  const name = shortName(finding.command);
  const title = 'AgentGuard: a process is using more and more memory';
  const subtitle = `${name} is at ${gigabytes(finding.sizeBytes)}, up ${gigabytes(finding.grewBytes)} in ${minutes(finding.grewOverMs)}`;
  const body = 'It was started under an agent session and is still running. Nothing was stopped. To stop it, type /agentguard in Claude Code and choose it there.';
  const options = {timeout: 1500, maxBuffer: 1024, windowsHide: true, detached: true, stdio: 'ignore'};
  try {
    const app = binary !== undefined ? binary : require('./notifier/build.cjs').notifierBinary();
    const child = app
      ? launch(app, ['--title', title, '--subtitle', subtitle, '--body', body, '--state', state], options, () => {})
      : launch('/usr/bin/osascript', ['-e', SCRIPT, `${subtitle}. ${body}`, title], options, () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch { return false; }
}

// burn: the loaded Burn package. An older Burn without the watch leaves this off.
function createGrowthWatch({burn, data, env = process.env, notify = notice, Runner, now = Date.now} = {}) {
  const RunnerClass = Runner ?? burn?.GrowthRunner;
  const file = path.join(data, FILE);
  const enabled = typeof RunnerClass === 'function' && env.AGENTGUARD_GROWTH_WATCH !== '0';
  let runner = null, running = false;
  const write = privateWriter(file, () => running);
  const publish = () => {
    if (!runner) return;
    const view = runner.view();
    write({v: 1, at: now(), sampledAt: view.sampledAt, findings: listed(view)});
  };
  const clear = () => { try { fs.unlinkSync(file); } catch {} };
  return {
    enabled,
    // Called often with whether any session is live. Starts on the first, stops with the last.
    sync(live) {
      if (!enabled) return false;
      if (live && !running) {
        try {
          runner = new RunnerClass({onStep: step => {
            publish();
            for (const finding of Array.isArray(step?.fresh) ? step.fresh : []) { try { notify(finding, {data}); } catch {} }
          }});
          running = runner.start() === true;
          if (!running) runner = null;
        } catch { runner = null; running = false; }
      } else if (!live && running) this.stop();
      return running;
    },
    stop() { try { runner?.stop(); } catch {} runner = null; running = false; clear(); },
    // Resolves once no list write is in flight. After stop(), the file is gone when this resolves.
    idle() { return write.idle(); },
    // The person chose to stop one listed process: `id` names that one process (not its number, which another
    // process can come to hold), `name` is how it was shown to them.
    async stopProcess(id, name) {
      if (!running || !runner) return {ok: false, outcome: 'refused', reason: 'The memory watch is not running.'};
      const view = runner.view();
      // Only what the person can be looking at: the same fresh, capped list the status reader shows.
      if (typeof view.sampledAt !== 'number' || now() - view.sampledAt > FRESH_MS) return {ok: false, outcome: 'refused', reason: 'The list is out of date. Look at the list again. Nothing was sent.'};
      const shown = typeof id === 'string' ? listed(view).find(item => item.id === id) : undefined;
      const finding = shown ? view.findings.find(item => item.id === id) : undefined;
      if (!shown || !finding) return {ok: false, outcome: 'refused', reason: 'That process is not on the list. Nothing was sent.'};
      const pid = finding.pid;
      // The name is what they chose. A process that has become a different program since is not what they chose.
      if (typeof name !== 'string' || !name || shown.name !== name) return {ok: false, outcome: 'refused', reason: 'That process changed since the list was shown. Look at the list again. Nothing was sent.'};
      let result;
      try { result = await runner.stopFinding(finding.key, command => shortName(command) === name); }
      catch { result = {outcome: 'refused', reason: 'The stop could not be carried out. Nothing was sent.'}; }
      publish();
      return {ok: result.outcome === 'sent', outcome: result.outcome, reason: result.reason, name: shortName(finding.command), pid, id};
    },
  };
}

// The status reader's side: what the worker last wrote, if it is fresh. One closed-shape read.
function readGrowth(data, now = Date.now(), maxAgeMs = 90_000) {
  let raw;
  try {
    const fd = fs.openSync(path.join(data, FILE), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 65536 || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) return null;
      raw = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return null;
  const at = raw.sampledAt, list = raw.findings;
  // Freshness is the last complete sample, not the last write: a watch whose samples keep coming back cut short
  // still rewrites the file. Older than that, say nothing, not stale numbers.
  if (typeof at !== 'number' || !Number.isFinite(at) || now - at > maxAgeMs || at - now > 5000 || !Array.isArray(list)) return null;
  const findings = [];
  for (const item of list.slice(0, MAX_LISTED)) {
    if (!item || typeof item !== 'object') continue;
    const {id, pid, name, sizeBytes, grewBytes, grewOverMs, status, origin} = item;
    if (typeof id !== 'string' || !/^[a-f0-9]{12}$/.test(id)) continue;
    if (!Number.isSafeInteger(pid) || pid < 2 || typeof name !== 'string' || !/^[A-Za-z0-9._@+ -]{1,90}$/.test(name)) continue;
    if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) continue;
    findings.push({id, pid, name, sizeBytes, grewBytes: typeof grewBytes === 'number' && Number.isFinite(grewBytes) && grewBytes >= 0 ? grewBytes : 0,
      grewOverMs: typeof grewOverMs === 'number' && Number.isFinite(grewOverMs) && grewOverMs >= 0 && grewOverMs <= 3_600_000 ? grewOverMs : 0,
      status: status === 'stop_sent' ? 'stop_sent' : status === 'growing' ? 'growing' : 'holding', origin: origin === 'grew' ? 'grew' : 'large'});
  }
  return {at, findings};
}

module.exports = {createGrowthWatch, readGrowth, notice, shortName, gigabytes, minutes, FILE};
