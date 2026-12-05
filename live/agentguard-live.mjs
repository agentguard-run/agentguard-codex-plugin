import {formatStatusFields} from './generated/status-fields.mjs'
import {quickModels, nextCheaperQuickModel, switchNotice} from './quick-models.mjs'

// AgentGuard Live: a band above the prompt, a stamp under each sub-agent
// launch and a pane, drawn from what AgentGuard's gates decided. The band shows
// how close this session is to its sub-agent limits and its token limit, the
// share of tokens that went to sub-agents, plan usage, and how many rows of the
// signed ledger there are (and, after a check, how many verified and when). Each launch's row in
// the conversation gets AgentGuard's word on it: allowed, asked, stopped, with
// its signed ledger row. The pane lists each launch, ask and stop, and the
// work receipt of the last finished session.
// Nothing here decides or blocks. The plugin's settings hooks enforce, the
// same way in Codex and in Claude Code without mods; this module only reads
// and draws. Every permission decision passes through unchanged: the one
// permission hook below returns next(e). The only program it runs is
// `node <plugin>/runtime/mod-status.cjs --session <id>` (plus `--verify` for
// the signature check: by itself when the pane opens on a small ledger, and
// when the person presses v on any ledger), which reads local files and
// prints JSON. One more program runs only on the person's own press of Switch
// in the pane, while an older worker is deciding: `node <plugin>/runtime/
// worker-switch.cjs request`, which leaves a note asking for this version's
// worker to take over. And one runs only on the person's second press of a Stop
// line in the pane's memory list: `node <plugin>/runtime/growth-stop.cjs <id> <name>`,
// which asks the worker to send that one listed process an ordinary stop request.
// The module opens no network connection and sends nothing.

const PANE = 'agentguard'
const REFRESH_MS = 20000
const TEAL = '#2abcb4'
const INK = '#04201e'                 // dark text on a light pill
const SPAWN_TOOLS = ['Task', 'Agent']

let active = true            // false where nothing draws: claude -p, the VS Code panel
let sessionId = null
let status = null            // the last answer from runtime/mod-status.cjs
let failed = false           // the last refresh could not run
let verified = null          // { ok, rows, at } from the last signature check
let verifying = false        // a signature check is running
let verifyUntil = 0          // when a running check is given up on, so a check the host cut off never shows as running for good
let verifyFailed = false     // the last signature check did not finish
// Checking every signature takes about 0.7 ms a row. Opening the pane checks by
// itself up to this many rows (about 15 seconds); a larger ledger is checked
// when the person presses v. The band keeps redrawing while a check runs.
const AUTO_VERIFY_ROWS = 20000
// Claude Code runs a mod's program for ten minutes at most. A ledger whose
// check would not finish well inside that is not checked from the pane: the
// pane says so and names the two ways that have no time limit.
const MAX_CHECK_MS = 600000
const SECONDS_PER_ROW = 0.0007
const tooLargeToCheckHere = (rows) => (rows || 0) * SECONDS_PER_ROW * 1000 > MAX_CHECK_MS * 0.8
let switching = false        // the person's switch request is being written
let switchFailed = false     // that request could not be written
let stopArmed = null         // { id, name } of the listing whose Stop line was pressed once; a second press on that same listing sends
let stopSending = false      // a stop request is with the worker
let stopAnswer = null        // { pid, name, ok, reason } from the last stop request
// A worker reads its ledger when it starts: about 21 microseconds a row, measured on 434,000 rows.
const START_SECONDS_PER_ROW = 0.000021
let busy = false
let again = false
let againVerify = false
let stale = false            // a model request finished since the last refresh
let usage = null             // $.session.usage(), for plan limits
let usageSamples = []
let statusFields = ''
let detailsOpen = false
let modelChoices = quickModels()
let currentModel = null
let highPlanUsage = false
let compactThreshold = null  // tokens at which Claude Code auto-compacts, from $.session.usage({ breakdown })
let thresholdAt = 0
let thresholdWindow = null   // the model window that point was read under; a different window means a model change
let liveContext = null       // the last context reading, kept apart from the plan-limit validation below
let compactWarned = false    // one toast per approach to the compaction point
const live = { main: 0, sub: 0 }  // tokens per request since this session opened
const stamps = new Map()     // tool_use_id -> the sub-agent count when it launched

function compact(n) {
  if (typeof n !== 'number' || !isFinite(n)) return '0'
  const units = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]
  for (const [size, unit] of units) {
    if (n >= size) return (n / size).toFixed(n >= size * 10 ? 0 : 1).replace(/\.0$/, '') + unit
  }
  return String(Math.round(n))
}

function grouped(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function level(count, limit) {
  if (!limit) return 'ok'
  const ratio = count / limit
  return ratio >= 0.9 ? 'over' : ratio >= 0.7 ? 'near' : 'ok'
}

const COLOR = { ok: null, near: 'yellow', over: 'red' }
const THRESHOLD_MS = 120000   // the compaction point moves only with the model or settings
const WARN_LEFT = 10          // percent of context left that raises the one warning
const REARM_LEFT = 50         // a compaction brings the context back under this

// The live main-conversation context against the point where Claude Code
// auto-compacts. Both figures are Claude Code's own; null until both exist,
// and null again while a model change waits for the point to be read anew.
function contextFigure() {
  const tokens = liveContext && liveContext.tokens
  if (!Number.isFinite(tokens) || !compactThreshold) return null
  if (thresholdWindow !== null && Number.isFinite(liveContext.window) && liveContext.window !== thresholdWindow) return null
  return { tokens, threshold: compactThreshold }
}

function contextLeft(figure) {
  return Math.max(0, Math.round(100 - (100 * figure.tokens) / figure.threshold))
}

// The /context breakdown carries the compaction point. Its summary form is
// estimated locally and sends no request. The usual read is the plain one;
// every two minutes the one read asks for the summary and takes the point
// from it, so idle polling still costs one host read per tick. A plain read
// that shows a different model window reads the point again at once, so a
// model change never counts down against the old model's point.
async function readHostUsage($) {
  if (Date.now() - thresholdAt >= THRESHOLD_MS) return readCompactionPoint($)
  const value = await $.session.usage()
  const window = value && value.context && value.context.window
  if (compactThreshold !== null && Number.isFinite(window) && window !== thresholdWindow) return readCompactionPoint($)
  return value
}

async function readCompactionPoint($) {
  thresholdAt = Date.now()
  let value
  try { value = await $.session.usage({ breakdown: 'summary' }) }
  catch { value = await $.session.usage() /* a Claude Code without the breakdown: the field stays hidden */ }
  const breakdown = value && value.context && value.context.breakdown
  compactThreshold = breakdown && breakdown.isAutoCompactEnabled && Number.isFinite(breakdown.autoCompactThreshold) && breakdown.autoCompactThreshold > 0
    ? breakdown.autoCompactThreshold : null
  thresholdWindow = value && value.context && Number.isFinite(value.context.window) ? value.context.window : null
  return value
}

// One toast and one notification as the context nears the compaction point,
// armed again once a compaction has brought it back down. Display only: the
// conversation, the model and every decision are untouched. Nothing here is
// awaited: the person's own Notification hooks run before the channel writes,
// and a sub-agent launch's refresh must never wait on them.
function warnCompact($) {
  const figure = contextFigure()
  if (!figure) return
  const left = contextLeft(figure)
  if (left > REARM_LEFT) compactWarned = false
  if (!active || compactWarned || left > WARN_LEFT) return
  compactWarned = true
  const text = left + '% of context left before Claude Code auto-compacts. Finish this step, or type /compact and say what to keep.'
  try { $.ui.toast(text, { timeoutMs: 15000 }) } catch { /* a surface without toasts */ }
  try { Promise.resolve($.ui.notify(text, { title: 'AgentGuard' })).catch(() => {}) } catch { /* notifications off or refused */ }
}

// A filled label, like the coloured agent names Claude Code draws
function pill(label, background) {
  return { text: ' ' + label + ' ', background, color: background === 'red' ? 'white' : INK, bold: true }
}

function clock(at) {
  const time = new Date(typeof at === 'number' && at < 1e12 ? at * 1000 : at)
  return isNaN(time.getTime()) ? '' : time.toTimeString().slice(0, 8)
}

const PLAN_NAMES = { five_hour: '5-hour', seven_day: 'weekly', seven_day_opus: 'weekly Opus', seven_day_sonnet: 'weekly Sonnet' }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function planName(kind) {
  return PLAN_NAMES[kind] || String(kind || 'plan').replace(/_/g, ' ')
}

// A reset later today shows its time; a later day shows the date too
function resets(at) {
  const time = new Date(typeof at === 'number' && at < 1e12 ? at * 1000 : at)
  if (isNaN(time.getTime())) return ''
  const hours = time.toTimeString().slice(0, 5)
  return time.toDateString() === new Date().toDateString() ? hours : MONTHS[time.getMonth()] + ' ' + time.getDate() + ', ' + hours
}

// The highest plan limit Claude Code reports. Plans differ: some have a 5-hour
// window and some weekly only; a window the host does not report is never assumed.
function planUsed() {
  let best = null
  for (const limit of (usage && usage.rateLimits) || []) {
    if (typeof limit.percentUsed === 'number' && (!best || limit.percentUsed > best.percentUsed)) best = limit
  }
  return best
}

function subShare() {
  const total = live.main + live.sub
  return total > 0 && live.sub > 0 ? Math.round((100 * live.sub) / total) : null
}

// The window closer to its limit is the one the band leads with
function leading(burn) {
  const ratio = (w) => (w.limit ? w.count / w.limit : 0)
  return ratio(burn.sustained) > ratio(burn.burst) ? burn.sustained : burn.burst
}

function text(part) {
  const props = { children: [part.text] }
  if (part.color) props.color = part.color
  if (part.background) props.backgroundColor = part.background
  if (part.bold) props.bold = true
  if (part.dim) props.dimColor = true
  if (part.truncate) props.wrap = 'truncate-end'
  return props
}

// Both the band and Burn statusline use the generated shared formatter.
function recordUsage(value) {
  const now = Date.now()
  if (!value || !Array.isArray(value.rateLimits)) return false
  const samples = []
  for (const limit of value.rateLimits) {
    const reset = typeof limit.resetsAt === 'number' && limit.resetsAt < 1e12 ? limit.resetsAt * 1000 : new Date(limit.resetsAt).getTime()
    if (typeof limit.kind !== 'string' || !Number.isFinite(limit.percentUsed) || !Number.isFinite(reset)) return false
    samples.push({name: limit.kind, usedPercent: limit.percentUsed, resetsAt: reset, observedAt: now, source: 'claude-statusline'})
  }
  usage = value
  // A successful empty reading clears removed windows. A failed reading never
  // removes the last good one, and its original observation time stays intact.
  usageSamples = usageSamples.filter(sample => sample.observedAt >= now - 600000 && samples.some(current => current.name === sample.name && current.resetsAt === sample.resetsAt))
  usageSamples.push(...samples)
  return true
}

async function readUsage($) {
  try { currentModel = await $.session.model() } catch { currentModel = null }
  try {
    const value = await readHostUsage($)
    // The context reading stands on its own: a plan window the host reports
    // without a reset time must not freeze the countdown.
    if (value && value.context && typeof value.context === 'object') liveContext = value.context
    const recorded = recordUsage(value)
    warnCompact($)
    if (!recorded) return
    const high = (planUsed()?.percentUsed ?? 0) >= 80
    const crossed = high && !highPlanUsage
    highPlanUsage = high
    if (active && crossed) {
      const model = nextCheaperQuickModel(currentModel, modelChoices)
      if (model) await $.prompt.suggest({text: '/model ' + model})
    }
  } catch { /* keep the last good reading and its age; never retry a suggestion above the threshold */ }
}

function ledgerUnreadable() {
  return Boolean(status && !status.ledger && status.ledgerError)
}

function olderWorker() {
  const worker = status && status.worker
  return worker && worker.older === true ? worker : null
}

function workerSwitch() {
  return (status && status.workerSwitch) || null
}

// The switch is offered while an older worker decides and none is asked for yet
function canSwitch() {
  const asked = workerSwitch()
  return Boolean(active && olderWorker() && !(asked && asked.requested) && !switching)
}

const SWITCH_REASON = {
  old_worker_did_not_answer: 'the old worker did not answer, so it was left running.',
  old_worker_still_running: 'the old worker did not stop, so it was left running.',
  older_session_restarted_its_worker: 'a session on an older version started its own worker again each time. Close that session, or try again while it is idle.',
  new_worker_did_not_start: 'this version\'s worker did not start. The next call starts one.',
}

// Processes under agent sessions that keep growing, or hold a lot while memory
// is short, as the worker's watch last wrote them. Display only.
// The worker rewrites its list every 15 seconds and stamps it with the time of its last complete sample. A list
// whose sample is older than MEMORY_FRESH_MS is not shown and cannot be acted on, however long this pane has
// held it: an idle pane does not keep an old list alive.
const MEMORY_FRESH_MS = 90000
function memoryList() {
  const growth = status && status.growth
  const list = growth && growth.findings
  if (!Array.isArray(list) || typeof growth.at !== 'number' || Date.now() - growth.at > MEMORY_FRESH_MS) return []
  return list.filter((item) => item && typeof item.id === 'string')
}

function minutes(ms) {
  if (typeof ms !== 'number' || !(ms > 0)) return 'a few minutes'
  const count = Math.max(1, Math.round(ms / 60000))
  return count + (count === 1 ? ' minute' : ' minutes')
}

// An armed Stop line stays armed only while the very listing that was pressed is still shown: the same process
// (its id, never its number, which another process can come to hold) under the same name.
function armed(item) {
  return Boolean(stopArmed && item && stopArmed.id === item.id && stopArmed.name === item.name)
}

function gigabytes(bytes) {
  const value = bytes / 1e9   // decimal, the same unit as the band's swap and disk
  return (value >= 10 ? String(Math.round(value)) : value.toFixed(1)) + ' GB'
}

// The band names a process only while it is climbing. One that is large and
// steady is in the pane and never on the band.
function growingPart() {
  const growing = memoryList().filter((item) => item.status === 'growing')
  if (!growing.length) return null
  const top = growing[0]
  return { text: ' · ' + top.name + ' growing, ' + gigabytes(top.sizeBytes) + (growing.length > 1 ? ' (+' + (growing.length - 1) + ')' : '') + ' · /agentguard', color: 'red', bold: true }
}

function memoryLines() {
  const list = memoryList()
  if (!list.length && !stopAnswer) return []
  const lines = [{ text: ' ' }, { text: 'Memory held under your agent sessions', bold: true }]
  for (const item of list) {
    const what = item.status === 'stop_sent' ? 'was asked to stop and is still running. Nothing stronger is sent; close it yourself if it stays.'
      : item.status === 'growing' ? 'is growing: up ' + gigabytes(item.grewBytes) + ' in ' + minutes(item.grewOverMs) + '.'
      : item.origin === 'grew' ? 'grew fast earlier and is holding steady now.' : 'is large and steady. Listed because this computer is short of memory.'
    lines.push({ text: item.name + ' (process ' + item.pid + '), ' + gigabytes(item.sizeBytes) + ', ' + what, color: item.status === 'growing' ? 'red' : 'yellow' })
  }
  if (list.some((item) => item.status !== 'stop_sent')) lines.push({ text: 'Nothing is stopped unless you choose a Stop line below and press it twice. A stop is an ordinary quit request to that one process.', dim: true })
  if (stopAnswer) lines.push({ text: stopAnswer.ok ? 'Asked ' + (stopAnswer.name || 'process ' + stopAnswer.pid) + ' to stop.' : stopAnswer.unknown ? stopAnswer.reason : 'Not stopped: ' + stopAnswer.reason, color: stopAnswer.ok ? 'green' : 'yellow' })
  return lines
}

// The person's second press of a Stop line: one run of the plugin's own
// program, which asks the worker. Awaited by the handler.
async function pressStop($, id) {
  const shown = memoryList().find((item) => item.id === id && item.status !== 'stop_sent')
  if (stopSending || !shown) {
    // The listing is gone or too old to act on: the earlier press no longer counts.
    if (!stopSending) { stopArmed = null; $.ui.invalidate('ui.render') }
    return
  }
  const pid = shown.pid
  if (!armed(shown)) {
    stopArmed = { id, name: shown.name }
    stopAnswer = null
    $.ui.invalidate('ui.render')
    return
  }
  stopArmed = null
  stopSending = true
  $.ui.invalidate('ui.render')
  try {
    const run = await $.process.run(['node', $.plugin.root + '/runtime/growth-stop.cjs', id, shown.name], { timeoutMs: 10000 })
    const answer = JSON.parse(run.stdout)
    stopAnswer = { pid, name: typeof answer.name === 'string' ? answer.name : null, ok: answer.ok === true, unknown: answer.outcome === 'unknown', reason: typeof answer.reason === 'string' ? answer.reason.slice(0, 200) : 'the worker did not answer.' }
  } catch {
    stopAnswer = { pid, name: null, ok: false, unknown: true, reason: 'The request did not finish. The process may or may not have been asked to stop: look at the list again.' }
  }
  stopSending = false
  await refresh($, false)
}

function ledgerRows() {
  const ledger = status && status.ledger && status.ledger.ledger
  return ledger && typeof ledger.entries === 'number' && ledger.entries > 0 ? ledger.entries : null
}

// The band's word on the signed ledger. "signed" is a count of rows and claims
// nothing more. "verified" appears only after a signature check ran in this
// session, with the number of rows it covered and when.
function signedPart() {
  // A ledger that could not be read is said, not left out: an empty space looks like nothing is wrong.
  if (ledgerUnreadable()) return { text: ' · ledger not readable', color: 'yellow' }
  const rows = ledgerRows()
  if (rows === null) return null
  if (checking()) return { text: ' · ' + compact(rows) + ' signed, checking signatures', dim: true }
  if (verified && !verified.ok) return { text: ' · signature check FAILED', color: 'red', bold: true }
  if (verified && verified.ok) return { text: ' · ' + compact(verified.rows) + ' verified ' + clock(verified.at).slice(0, 5), color: 'green' }
  return { text: ' · ' + compact(rows) + ' signed', dim: true }
}

// The band: the shared formatter's parts with the ledger's part before the
// /agentguard hint. A terminal too narrow for both keeps the limits.
function bandParts(width) {
  const growing = growingPart()
  if (growing && width - growing.text.length >= 40) return [...formattedStatus(width - growing.text.length).parts.filter((part) => !(typeof part.text === 'string' && part.text.includes('/agentguard'))), growing]
  const extra = signedPart()
  if (!extra || width - extra.text.length < 60) return formattedStatus(width).parts
  const parts = formattedStatus(width - extra.text.length).parts.slice()
  const hint = parts.findIndex((part) => typeof part.text === 'string' && part.text.includes('/agentguard'))
  parts.splice(hint < 0 ? parts.length : hint, 0, extra)
  return parts
}

function formattedStatus(width = 200) {
  return formatStatusFields({burn: status && status.burn, share: subShare(), windows: usageSamples, context: contextFigure(),
    fields: statusFields, ...((status && status.fields) || {}), machine: status && status.machine, width, failed})
}

// What each decision reads as, as a pill
const RESULT_PILL = {
  'started': ['ALLOWED', 'green'],
  'allowed by you': ['YOU SAID YES', 'green'],
  'asked you': ['ASKED YOU', 'yellow'],
  'stopped': ['STOPPED', 'red'],
  'flagged': ['FLAGGED', 'yellow'],
}

// AgentGuard's word on one launch row: its signed ledger row, read with the
// row's own state for an asked launch (refused at the dialog, or running).
function stampFor(row) {
  const id = row.tool_use_id
  const signed = status && status.ledger && status.ledger.launches && status.ledger.launches[id]
  const seen = stamps.get(id)
  const result = signed ? signed.result : null
  if (!result) return null
  if (result === 'asked you') {
    if (row.isErrored || row.isInterrupted) return { label: ['YOU SAID NO', 'red'], seen, signed }
    if (!row.isRunning && row.output !== undefined) return { label: ['YOU SAID YES', 'green'], seen, signed }
  }
  return RESULT_PILL[result] ? { label: RESULT_PILL[result], seen, signed } : null
}

// The last finished session's work receipt, one line of its counts: what the
// receipt holds and nothing more, so a count it left out stays out
function receiptLine(receipt) {
  const parts = []
  if (typeof receipt.tokens === 'number') parts.push(compact(receipt.tokens) + ' tokens')
  const sub = receipt.subagents
  if (sub && typeof sub.started === 'number') parts.push(sub.started + (sub.started === 1 ? ' sub-agent' : ' sub-agents'))
  const d = receipt.decisions
  if (d && typeof d.allowed === 'number') {
    const total = d.allowed + d.asked + d.stopped
    const notes = []
    if (d.asked) notes.push(d.asked + ' asked')
    if (d.stopped) notes.push(d.stopped + ' stopped')
    parts.push(total + (total === 1 ? ' decision' : ' decisions') + (notes.length ? ', ' + notes.join(', ') : ''))
  }
  parts.push('signed #' + receipt.sequence)
  const when = receipt.at ? resets(receipt.at) : ''
  return 'Work receipt, last finished session' + (when ? ' (' + when + ')' : '') + ': ' + parts.join(' · ')
}

function paneLines() {
  const lines = [{ text: 'This session', bold: true }]
  const burn = status && status.burn
  const ledger = status && status.ledger
  if (!burn && !ledger) {
    lines.push({ text: failed ? 'AgentGuard could not read its status. Run /agentguard again, or check that node is on your PATH.' : 'Reading AgentGuard\'s status…', dim: true })
    return lines
  }
  if (burn) {
    lines.push({ text: 'Sub-agents: ' + burn.burst.count + ' of ' + burn.burst.limit + ' in the last ' + burn.burst.windowActiveMinutes + ' active minutes', color: COLOR[level(burn.burst.count, burn.burst.limit)], truncate: true })
    lines.push({ text: '            ' + burn.sustained.count + ' of ' + burn.sustained.limit + ' in the last ' + burn.sustained.windowActiveMinutes + ' · ' + burn.spawns + ' in all', color: COLOR[level(burn.sustained.count, burn.sustained.limit)], truncate: true })
    const pastLimit = burn.tokens.limit > 0 && burn.tokens.used >= burn.tokens.limit
    lines.push(pastLimit
      ? { text: 'Tokens: ' + compact(burn.tokens.used) + '. This session passed its ' + compact(burn.tokens.limit) + ' token limit' +
          (burn.mode === 'shadow' ? '. Watching only, so nothing waits.' : ', so each new sub-agent waits for your yes.'), color: 'red' }
      : { text: 'Tokens: ' + compact(burn.tokens.used) + ' of the ' + compact(burn.tokens.limit) + ' session limit', color: COLOR[level(burn.tokens.used, burn.tokens.limit)] })
    lines.push({ text: burn.mode === 'shadow' ? 'Mode: watching only. Limits are recorded and nothing waits.' : 'Mode: at a limit, the next launch waits for your yes.', dim: burn.mode !== 'shadow', color: burn.mode === 'shadow' ? 'yellow' : null })
  }
  const share = subShare()
  if (share !== null) lines.push({ text: 'Since this session opened: ' + compact(live.main) + ' tokens in the main conversation, ' + compact(live.sub) + ' in sub-agents (' + share + '%)' })
  for (const line of formattedStatus().panel) lines.push({text: line, dim: true})
  for (const line of memoryLines()) lines.push(line)
  lines.push({text: 'Main chat model: ' + (currentModel || 'unavailable') + '. Choose a model below to fill the prompt, then press Enter.', dim: true})
  lines.push({ text: ' ' })
  lines.push({ text: 'Launches, asks and stops, newest first (each one a signed row)', bold: true })
  const rows = (ledger && ledger.decisions) || []
  if (ledgerUnreadable()) lines.push({ text: 'Not listed: the ledger could not be read.', color: 'yellow' })
  else if (!rows.length) lines.push({ text: 'None in this session yet.', dim: true })
  for (const row of rows.slice(0, 12)) {
    const label = RESULT_PILL[row.result]
    lines.push({ parts: [
      { text: clock(row.at) + '  ' + (row.tool || 'tool') + '  ', dim: true },
      label ? pill(label[0], label[1]) : { text: row.result, dim: true },
      { text: '  #' + row.sequence, dim: true },
    ] })
  }
  lines.push({ text: ' ' })
  if (ledger && ledger.receipt && typeof ledger.receipt.sequence === 'number') lines.push({ text: receiptLine(ledger.receipt), truncate: true })
  if (ledger) {
    const base = 'Ledger: ' + grouped(ledger.ledger.entries) + ' signed rows'
    if (checking()) lines.push({ text: base + ' · checking every signature, about ' + verifyMinutes(ledger.ledger.entries) + '. The band says when it is done.', dim: true, truncate: true })
    else if (verified && verified.ok) lines.push({ text: base + ' · signatures verified at ' + clock(verified.at).slice(0, 5) + (verified.rows !== ledger.ledger.entries ? ' (' + grouped(verified.rows) + ' rows then)' : ''), color: 'green', truncate: true })
    else if (verified && !verified.ok) lines.push({ text: base + ' · signature check FAILED', color: 'red', truncate: true })
    else if (tooLargeToCheckHere(ledger.ledger.entries)) lines.push({ text: base + ' · too many to check from this pane (about ' + verifyMinutes(ledger.ledger.entries) + '). Ask Claude to run verify_chain, or run node runtime/mod-status.cjs --session <id> --verify in the plugin folder.', dim: true })
    else if (verifyFailed) lines.push({ text: base + ' · the signature check did not finish. Press v to try again.', color: 'yellow', truncate: true })
    else lines.push({ text: base + ' · press v to verify the signatures' + (ledger.ledger.entries > AUTO_VERIFY_ROWS ? ' (about ' + verifyMinutes(ledger.ledger.entries) + ')' : ''), dim: true, truncate: true })
  } else if (ledgerUnreadable()) {
    lines.push({ text: 'Ledger: could not be read just now, so nothing is counted or checked here. The limits above still apply. Press r to read it again; if it stays, ask Claude to run verify_chain, which names the reason.', color: 'yellow' })
  }
  const worker = olderWorker()
  const asked = workerSwitch()
  if (worker && asked && asked.requested) {
    lines.push({ text: 'Worker: you asked at ' + clock(asked.requested.at).slice(0, 5) + ' for this version (' + worker.plugin + ') to take over. It happens at this session\'s next prompt or tool call. Press r after that to see it.', color: 'yellow' })
  } else if (worker) {
    const rows = ledgerRows()
    const wait = rows === null ? 'While it starts' : 'While it starts (about ' + verifySeconds(1 + rows * START_SECONDS_PER_ROW) + ' on this ledger)'
    lines.push({ text: 'Worker: an older AgentGuard worker (' + (worker.version || 'from before 0.7.3') + ') is still deciding on this machine, so checks added since then are not running. This version (' + worker.plugin + ') takes over when the sessions that started the old worker are closed, or now if you press w.', color: 'yellow' })
    lines.push({ text: 'Switch (w): the old worker finishes its writes and stops, and this version\'s worker takes over for every open session. ' + wait + ', calls are allowed unchecked and recorded as such afterwards.', color: 'yellow' })
    if (switchFailed) lines.push({ text: 'The switch could not be asked for just now. Press w again.', color: 'yellow' })
    else if (asked && asked.last && asked.last.ok === false) lines.push({ text: 'The last switch did not complete: ' + (SWITCH_REASON[asked.last.reason] || SWITCH_REASON.new_worker_did_not_start), color: 'yellow' })
  } else if (asked && asked.last && asked.last.ok === true && status && status.worker) {
    lines.push({ text: 'Worker: this version (' + asked.last.to + ') took over at ' + clock(asked.last.at).slice(0, 5) + ' from ' + (asked.last.from ? 'the ' + asked.last.from + ' worker' : 'a worker from before 0.7.3') + '.', color: 'green' })
  }
  return lines
}

function verifyMinutes(rows) {
  return verifySeconds((rows || 0) * SECONDS_PER_ROW)
}

function verifySeconds(seconds) {
  return seconds < 90 ? Math.max(1, Math.round(seconds)) + ' seconds' : Math.round(seconds / 60) + ' minutes'
}

// A check is running until it answers or its time is up
function checking() {
  if (verifying && Date.now() > verifyUntil) {
    verifying = false
    verifyFailed = true
  }
  return verifying
}

// The signature check. It is awaited by the handler that started it (a call
// made after a handler returns is not run by the host), and it does not hold
// the refresh lock, so the band keeps redrawing while it runs. The time allowed
// grows with the ledger: four times the expected time, at least a minute, at
// most the ten minutes the host allows.
async function verifySignatures($) {
  if (!sessionId || !active || checking() || tooLargeToCheckHere(ledgerRows())) return
  const timeoutMs = Math.min(MAX_CHECK_MS, Math.max(60000, Math.round((ledgerRows() || 0) * 2.8)))
  verifying = true
  verifyUntil = Date.now() + timeoutMs + 5000
  verifyFailed = false
  const forSession = sessionId
  $.ui.invalidate('ui.render')
  try {
    const run = await $.process.run(['node', $.plugin.root + '/runtime/mod-status.cjs', '--session', forSession, '--verify', '--fields', 'pace,cost,cache,spend'], { timeoutMs })
    const answer = JSON.parse(run.stdout)
    const check = answer && answer.ok && answer.ledger && answer.ledger.ledger
    if (forSession === sessionId) {
      if (check && check.verified !== null && check.verified !== undefined) {
        verified = { ok: check.verified === true, rows: check.entries, at: answer.at }
        status = answer
      } else verifyFailed = true
    }
  } catch {
    if (forSession === sessionId) verifyFailed = true
  }
  verifying = false
  $.ui.invalidate('ui.render')
}

// The person's press of Switch: one run of the plugin's own program, which
// leaves the note a hook of this session acts on. Awaited by the handler.
async function askSwitch($) {
  if (!sessionId || !canSwitch()) return
  switching = true
  switchFailed = false
  $.ui.invalidate('ui.render')
  try {
    const run = await $.process.run(['node', $.plugin.root + '/runtime/worker-switch.cjs', 'request'], { timeoutMs: 15000 })
    const answer = JSON.parse(run.stdout)
    if (!answer || answer.ok !== true) switchFailed = true
  } catch {
    switchFailed = true
  }
  switching = false
  await refresh($, false)
}

// verify: false reads the status only. true also checks the signatures when
// the ledger is small enough to check unasked. 'pressed' checks whatever its size.
async function refresh($, verify) {
  if (!sessionId || !active) return
  if (busy) {
    again = true
    againVerify = againVerify === 'pressed' || verify === 'pressed' ? 'pressed' : againVerify || verify
    return
  }
  busy = true
  try {
    await readUsage($)
    // The whole command, written out: node runs the plugin's own read-only
    // status script for this session. Nothing else is ever run.
    const run = await $.process.run(['node', $.plugin.root + '/runtime/mod-status.cjs', '--fields', detailsOpen ? 'pace,cost,cache,spend' : statusFields, '--session', sessionId], { timeoutMs: 15000 })
    const answer = JSON.parse(run.stdout)
    if (answer && answer.ok) {
      status = answer
      failed = false
      // Any refresh, the automatic one too: a listing that is gone or renamed is no longer the one that was pressed.
      if (stopArmed && !memoryList().some((item) => item.status !== 'stop_sent' && armed(item))) stopArmed = null
    } else { failed = true; stopArmed = null }
    stale = false
  } catch {
    failed = true
    stopArmed = null   // what is on screen can no longer be confirmed
  }
  busy = false
  $.ui.invalidate('ui.render')
  if (verify && !failed) {
    const rows = ledgerRows()
    if (rows !== null && (rows <= AUTO_VERIFY_ROWS || verify === 'pressed')) await verifySignatures($)
  }
  if (again) {
    const nextVerify = againVerify
    again = false
    againVerify = false
    await refresh($, nextVerify)
  }
}

function newSession(id) {
  if (typeof id !== 'string' || id === sessionId) return
  sessionId = id
  live.main = 0
  live.sub = 0
  status = null
  verified = null
  verifying = false
  verifyFailed = false
  switching = false
  switchFailed = false
  stopArmed = null
  stopAnswer = null
  stamps.clear()
  usageSamples = []
  usage = null
  currentModel = null
  highPlanUsage = false
  compactThreshold = null
  thresholdAt = 0
  thresholdWindow = null
  liveContext = null
  compactWarned = false
}

// The counts and the gate's signed row for a launch, and the count at launch
// for its stamp. The stamp's word comes from the signed row alone.
async function launched($, id) {
  await refresh($, false)
  if (!active || typeof id !== 'string') return
  const burn = status && status.burn
  const window = burn ? leading(burn) : null
  stamps.set(id, { count: window ? window.count : null, limit: window ? window.limit : null })
  $.ui.invalidate('ui.render')
}

export function register(on, options = {}) {
  statusFields = typeof options.status_fields === 'string' ? options.status_fields : ''
  modelChoices = quickModels(options.quick_models)
  on('session.start', async ($, e, next) => {
    // AGENTGUARD_LIVE=0 turns the band and pane off; the gates enforce either way
    let setting = null
    try { setting = await $.env.get('AGENTGUARD_LIVE') } catch { setting = null }
    active = setting !== '0' && e.isInteractive !== false && (!e.surface || e.surface === 'terminal' || e.surface === 'desktop')
    await $.command.register({ name: 'agentguard', description: "Show AgentGuard's limits and signed decisions for this session", immediate: true })
    if (active) {
      try { newSession(await $.session.id()) } catch { sessionId = null }
      $.clock.every(REFRESH_MS, async () => {
        if (!active) return
        // While something is on the memory list it is re-read on every tick, idle or not, so it never goes stale on screen.
        if (stale || (status && status.growth && status.growth.findings && status.growth.findings.length)) return refresh($, false)
        await readUsage($)
        $.ui.invalidate('ui.render')
      })
      await refresh($, false)
    }
    return next(e)
  })

  // A new session id after /clear, /resume or /branch; the counts start over.
  // The event passes on unchanged; on any error in this hook, it passes on.
  on('classic.SessionStart', async ($, e, next) => {
    newSession(e.session_id)
    await refresh($, false)
    return next(e)
  }).catch(($, e, next) => next(e))

  // A sub-agent launch, after the plugin's PreToolUse gates have written their
  // signed row and before Claude Code settles the permission: the band and the
  // launch's row are brought up to date, then Claude Code's own permission
  // decision is returned exactly as it is. This hook never answers allow, ask
  // or deny itself; on any error in it, the decision still passes on.
  on('tool.check', { tool: ['Task', 'Agent'] }, async ($, e, next) => {
    await launched($, e.tool_use_id)
    return next(e)
  }).catch(($, e, next) => next(e))

  // Each request's tokens, split between the main conversation and sub-agents
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    const used = result && result.usage
    if (used) {
      const tokens = (used.input_tokens || 0) + (used.output_tokens || 0) + (used.cache_read_input_tokens || 0) + (used.cache_creation_input_tokens || 0)
      if (e.agentId) live.sub += tokens
      else live.main += tokens
      stale = true
      $.ui.invalidate('ui.render')
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (!e.agentId) await refresh($, false)
    return result
  })

  on('session.measure', async ($, e, next) => {
    await readUsage($)
    $.ui.invalidate('ui.render')
    return next(e)
  })

  // Observation only. The host and the person retain the whole switch decision.
  on('classic.PreModelSwitch', async ($, e, next) => {
    thresholdAt = 0  // the new model has its own compaction point: read it at the next tick
    if (active) { try { $.ui.log(switchNotice(e)) } catch { /* display failure cannot affect a switch */ } }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'agentguard' }, async ($) => {
    detailsOpen = true
    await $.ui.open({ id: PANE, title: 'AgentGuard', focus: true, closeOnEscape: true })
    await refresh($, true)
    return {}
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rest = await next(e)
    if (!active) return rest
    const { Box, Text } = $.ui.resolve(e)
    const width = Math.max(1, (e.props && e.props.bodyColumns) || 80)
    const line = Box({ flexDirection: 'row', flexWrap: 'nowrap', width, children: bandParts(width).map(part => Text({...text(part), wrap: 'truncate-end'})) })
    return rest ? Box({ flexDirection: 'column', children: [line, rest] }) : line
  })

  // AgentGuard's word under Claude Code's own row for each sub-agent launch
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const row = await next(e)
    if (!active || !e.props || !SPAWN_TOOLS.includes(e.props.tool)) return row
    const stamp = stampFor(e.props)
    if (!stamp) return row
    const { Box, Text } = $.ui.resolve(e)
    const parts = [{ text: '  ⎿  ', dim: true }, pill(stamp.label[0], stamp.label[1]), { text: ' AgentGuard', color: TEAL, bold: true }]
    const facts = []
    if (stamp.seen && stamp.seen.count !== null && stamp.seen.limit) facts.push('sub-agents ' + stamp.seen.count + ' of ' + stamp.seen.limit + ' at launch')
    if (stamp.signed) facts.push('signed #' + stamp.signed.sequence)
    if (facts.length) parts.push({ text: ' · ' + facts.join(' · '), dim: true, truncate: true })
    const mark = Box({ flexDirection: 'row', children: parts.map((part) => Text(text(part))) })
    return row ? Box({ flexDirection: 'column', children: [row, mark] }) : mark
  })

  // While Claude works, the spinner carries the sub-agent count once one has run
  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    const burn = status && status.burn
    if (!active || !burn || !burn.spawns || !e.props) return next(e)
    const window = leading(burn)
    return next({ ...e, props: { ...e.props, suffix: ' · sub-agents ' + window.count + '/' + window.limit + (e.props.suffix || '') } })
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    return Box({
      flexDirection: 'column',
      children: [
        ...paneLines().map((line) => (line.parts ? Box({ flexDirection: 'row', children: line.parts.map((part) => Text(text(part))) }) : Text(text(line)))),
        Box({flexDirection: 'column', children: modelChoices.map(model => Button({
          key: 'model:' + model.id, label: model.label, hotkey: model.hotkey, plain: true,
          onPress: async () => {
            detailsOpen = false
            await $.ui.close({id: PANE})
            return $.prompt.fill({text: '/model ' + model.id, mode: 'replace'})
          },
        }))}),
        // One action per line: the arrow keys move between lines, so three in a
        // row left Verify and Close out of reach.
        Box({
          flexDirection: 'column',
          children: [
            Button({ key: 'refresh', label: 'Refresh', hotkey: 'r', plain: true, onPress: () => { stopArmed = null; return refresh($, false) } }),
            Button({ key: 'verify', label: 'Verify signatures', hotkey: 'v', plain: true, onPress: () => refresh($, 'pressed') }),
            // Offered only while an older worker is the one deciding
            ...(canSwitch() ? [Button({ key: 'switch', label: 'Switch this machine to ' + olderWorker().plugin, hotkey: 'w', plain: true, onPress: () => askSwitch($) })] : []),
            // One Stop line per listed process. The first press arms it and says so; the second sends.
            ...memoryList().filter((item) => item.status !== 'stop_sent').map((item) => Button({
              key: 'stop:' + item.id, plain: true,
              label: stopSending ? 'Asking the worker…' : armed(item) ? 'Press again to stop ' + item.name + ' (process ' + item.pid + ')' : 'Stop ' + item.name + ' (process ' + item.pid + ', ' + gigabytes(item.sizeBytes) + ')',
              onPress: () => pressStop($, item.id),
            })),
            Button({ key: 'close', label: 'Close', hotkey: 'c', plain: true, onPress: () => { detailsOpen = false; stopArmed = null; return $.ui.close({ id: PANE }) } }),
          ],
        }),
      ],
    })
  })
}
