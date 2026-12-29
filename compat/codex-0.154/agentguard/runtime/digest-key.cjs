'use strict';
// The local secret behind keyed digests. A plain SHA-256 of a short tool input
// or an agent name can be recovered by guessing; an HMAC under a key that never
// leaves this machine cannot. The key is a separate file, not derived from the
// signing seed, because hooks compute these digests and a hook process must
// never read the signing key. It lives beside the signing key, 0600, in the
// plugin's data folder, where the built-in plugin-state stop keeps the agent out.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const KEY_FILE = 'digest-key.hex';
const ALG = 'hmac-sha256';
const cache = new Map();
const FILE_ERRORS = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC']);

class DigestKeyFileError extends Error {
  constructor(fault, cause) {
    super(fault === 'damaged' ? 'digest_key_invalid' : `digest_key_${fault}`, {cause});
    this.fault = fault;
  }
}
function fileError(error, operation) {
  if (error.code === 'EISDIR') return new DigestKeyFileError('directory', error);
  if (FILE_ERRORS.has(error.code)) return new DigestKeyFileError(operation, error);
  return error;
}
function readKey(file) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isDirectory()) throw new DigestKeyFileError('directory');
      if (!stat.isFile() || stat.size > 128 || (process.getuid && stat.uid !== process.getuid())) throw new DigestKeyFileError('damaged');
      const text = fs.readFileSync(fd, 'utf8').trim();
      if (!/^[a-f0-9]{64}$/.test(text)) throw new DigestKeyFileError('damaged');
      return Buffer.from(text, 'hex');
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code === 'ELOOP') throw new DigestKeyFileError('damaged', error);
    throw fileError(error, 'read');
  }
}
function writeKey(file, replace = false) {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const contents = crypto.randomBytes(32).toString('hex') + '\n';
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, contents); } finally { fs.closeSync(fd); }
    if (replace) {
      try { fs.renameSync(temporary, file); return; }
      catch (error) {
        if (!['EISDIR', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        const entry = fs.lstatSync(file, {throwIfNoEntry: false});
        if (entry && !entry.isDirectory()) throw error;
        if (entry) fs.renameSync(file, `${file}.damaged-${crypto.randomUUID()}`);
        // Publish exclusively in case a hook creates the missing key first.
      }
    }
    try { fs.linkSync(temporary, file); }
    catch (error) {
      if (error.code !== 'EEXIST') {
        try { fs.copyFileSync(temporary, file, fs.constants.COPYFILE_EXCL); }
        catch (copyError) { if (copyError.code !== 'EEXIST') throw copyError; }
      }
    }
  } finally { try { fs.unlinkSync(temporary); } catch { /* Already gone. */ } }
}
// Created once, atomically: a complete key is linked into place, so a reader
// sees either no file or the whole key, and two first writers agree on one.
function digestKey(data) {
  const file = path.join(path.resolve(data), KEY_FILE);
  const cached = cache.get(file);
  if (cached) return cached;
  let key;
  try { key = readKey(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try { writeKey(file); } catch (writeError) { throw fileError(writeError, 'create'); }
    key = readKey(file);
  }
  cache.set(file, key);
  return key;
}
// Owner-only terminal action. Validate the file directly so a cached key
// cannot hide damage or cause an unnecessary replacement.
function repairDigestKey(data) {
  const file = path.join(path.resolve(data), KEY_FILE);
  try { readKey(file); return false; }
  catch (error) {
    if (!(error instanceof DigestKeyFileError) && error.code !== 'ENOENT') throw error;
    writeKey(file, error.code !== 'ENOENT');
    cache.delete(file);
    readKey(file);
    return true;
  }
}
// HMAC-SHA-256 over domain, U+0000 and the value, as the open receipt format
// salts its identifiers. Lowercase hexadecimal.
function keyedDigest(data, domain, value) {
  return crypto.createHmac('sha256', digestKey(data)).update(`${domain}\0${value}`).digest('hex');
}
module.exports = {KEY_FILE, ALG, DigestKeyFileError, digestKey, keyedDigest, repairDigestKey};
