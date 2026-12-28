'use strict';
// The Team caps cache as a status read sees it: the file the worker writes,
// read without the worker and without any request. The shape helpers here are
// shared with the worker's client (team-caps.cjs), which is the only module
// that reserves or releases; nothing here opens a socket or imports it. A hook
// that answers without the worker decides from here too, and writes nothing.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const SCHEMA = 'agentguard.plugin.team-caps.v1';
const KINDS = ['tokens', 'usd_cents'];
const count = value => Number.isSafeInteger(value) && value >= 0;
const hex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isoTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validWindows = value => Boolean(value) && typeof value === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(value.day ?? '') && /^\d{4}-\d{2}$/.test(value.month ?? '');
const validGrant = grant => Boolean(grant) && typeof grant.grant_id === 'string' && count(grant.granted) && count(grant.spent) && grant.spent <= grant.granted;
const validKind = kind => Boolean(kind) && typeof kind === 'object' && [null, true, false].includes(kind.capped) && Array.isArray(kind.grants) && kind.grants.every(validGrant) && count(kind.overdraft);
function validState(value, fingerprint) {
  return Boolean(value) && typeof value === 'object' && value.schema === SCHEMA && value.license_fingerprint === fingerprint
    && Boolean(value.kinds) && KINDS.every(kind => validKind(value.kinds[kind])) && (value.windows === null || validWindows(value.windows))
    && Boolean(value.token_marks) && typeof value.token_marks === 'object';
}
// What this machine may still spend of a kind: its grants' unspent part, less
// what it spent before the first grant arrived.
const available = kind => kind.grants.reduce((sum, grant) => sum + (grant.granted - grant.spent), 0) - kind.overdraft;
const reachedAt = (kind, now) => kind.reached_until !== null && kind.reached_until !== undefined && isoTime(kind.reached_until) && Date.parse(kind.reached_until) > now;

const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');
// Who reserves: the person by member ID when one is entered, otherwise this
// machine by its registration ID. Nothing for Free, Solo, an unpaid or an
// unregistered session. Read from local files only.
function teamHolder({data, sessionId, policy, now, licenseReader = require('./license.cjs').readSessionLicense}) {
  const key = require('./license.cjs').configuredKey(policy);
  const {memberIdFor, TEAM_TIERS} = require('./member-id.cjs');
  const license = key ? licenseReader({data, sessionId, policy, now}) : null;
  if (!key || license?.paid !== true || !TEAM_TIERS.test(license.tier ?? '')) return null;
  const memberId = memberIdFor(policy, license.tier), fingerprint = license.seatIdentity?.machineFingerprint;
  if (memberId) return {key, type: 'member', body: {member_id: memberId}};
  return hex64(fingerprint) ? {key, type: 'seat', body: {seat_id: sha256(`${key}\0${fingerprint}`)}} : null;
}
function windowsAt(now) {
  const day = new Date(now).toISOString().slice(0, 10);
  return {day, month: day.slice(0, 7)};
}
// The windows a cache moves to when its own have ended, or null. Windows the
// server named are kept for a while: this clock may be the one that is behind.
function nextWindows(state, now) {
  const current = windowsAt(now), {windows} = state;
  if (windows && (windows.day === current.day && windows.month === current.month || state.adopted_until && Date.parse(state.adopted_until) > now || current.day < windows.day)) return null;
  return current;
}
// One kind against one call: no cap, reached with nothing left to spend, covered by what is held, or short of it.
function decide(kind, amount, now) {
  if (kind.capped === false) return 'none';
  const left = available(kind);
  return left >= amount ? 'allow' : reachedAt(kind, now) ? 'block' : 'short';
}
// The cache as the worker would read it for this key now. Grants from a window that ended are not spent in a new one.
function readHeld(data, key, now) {
  let state;
  try { state = JSON.parse(fs.readFileSync(path.join(data, 'team-caps.json'), 'utf8')); } catch { return null; }
  if (!validState(state, sha256(key))) return null;
  if (nextWindows(state, now)) for (const kind of KINDS) Object.assign(state.kinds[kind], {grants: [], overdraft: 0});
  return state;
}

// Counts and times only; the member ID is not in the file. Null when this
// machine never reserved (Free, Solo, no caps published, or no worker yet).
function readTeamCapsStatus(data, now = Date.now()) {
  let value;
  try { value = JSON.parse(fs.readFileSync(path.join(data, 'team-caps.json'), 'utf8')); } catch { return null; }
  if (value?.schema !== SCHEMA || !value.kinds || typeof value.kinds !== 'object') return null;
  const kinds = {};
  for (const kind of KINDS) {
    const k = value.kinds[kind];
    if (!validKind(k)) continue;
    kinds[kind] = {capped: k.capped, available: Math.max(0, available(k)), remaining: count(k.remaining) ? k.remaining : null,
      windowResetsAt: isoTime(k.window_resets_at) ? k.window_resets_at : null, reached: reachedAt(k, now), grants: k.grants.length, failOpen: k.fail_open === true};
  }
  return {holder: ['member', 'seat'].includes(value.holder) ? value.holder : null, windows: validWindows(value.windows) ? value.windows : null,
    capSource: hex64(value.cap_source?.sha256) ? value.cap_source.sha256 : null, kinds,
    unavailable: value.unavailable && typeof value.unavailable === 'object' ? {since: isoTime(value.unavailable.since) ? value.unavailable.since : null, failOpen: value.unavailable.fail_open === true} : null,
    stopped: typeof value.stopped?.reason === 'string' ? value.stopped.reason.slice(0, 40) : null};
}
module.exports = {SCHEMA, KINDS, count, hex64, isoTime, validWindows, validGrant, validKind, validState, available, reachedAt, readTeamCapsStatus, teamHolder, windowsAt, nextWindows, decide, readHeld};
