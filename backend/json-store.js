// JSON files that must survive a crash, a full disk and concurrent writers.
//
// servers.json and the launcher's registry / accounts / settings used to be
// written with a plain writeFile and read with "any error → empty". Two ways
// that lost everything:
//   - the app was killed (or the disk filled up) mid-write → truncated JSON;
//   - a read landed while another write was in progress → the launcher saw
//     "no instances", and the next write saved that empty list for good.
//
// So: writes go to a temp file, are flushed, then renamed over the original,
// with the previous good copy kept as `<file>.bak`. Reads only treat a missing
// file as empty; a damaged one falls back to the .bak, and anything else throws
// rather than pretending there was no data.

const path = require('path');
const fs = require('fs-extra');

let counter = 0;

async function writeJsonAtomic(file, data) {
  await fs.ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${++counter}.tmp`;
  try {
    const fd = await fs.open(tmp, 'w');
    try {
      await fs.writeFile(fd, JSON.stringify(data, null, 2));
      await fs.fsync(fd);
    } finally {
      await fs.close(fd);
    }
    // Only a readable copy is worth keeping — never replace a good .bak with
    // the damaged file we just recovered from.
    try {
      JSON.parse(await fs.readFile(file, 'utf8'));
      await fs.copy(file, `${file}.bak`, { overwrite: true });
    } catch { /* first write, or the current file is damaged */ }
    await fs.rename(tmp, file); // graceful-fs retries while a scanner holds it
  } catch (err) {
    await fs.remove(tmp).catch(() => {});
    throw err;
  }
}

const isLocked = (err) => ['EBUSY', 'EPERM', 'EACCES'].includes(err?.code);

/**
 * Parsed contents of `file`, or `fallback` when it doesn't exist. `valid`
 * checks the shape; a file that fails it (or doesn't parse) is recovered from
 * `<file>.bak`, and if that's no good either the damaged file is set aside as
 * `<file>.corrupt-<time>` so a later write can't destroy the only evidence.
 */
async function readJson(file, { fallback, valid = () => true }) {
  let text;
  for (let attempt = 0; ; attempt++) {
    try { text = await fs.readFile(file, 'utf8'); break; }
    catch (err) {
      if (err.code === 'ENOENT') return fallback();
      if (!isLocked(err) || attempt >= 4) throw err;
      await new Promise(r => setTimeout(r, 50 * (attempt + 1)));
    }
  }
  try {
    const data = JSON.parse(text);
    if (valid(data)) return data;
  } catch { /* damaged — recover below */ }

  try {
    const data = JSON.parse(await fs.readFile(`${file}.bak`, 'utf8'));
    if (valid(data)) {
      console.warn(`[store] ${path.basename(file)} was damaged — recovered from its backup copy.`);
      return data;
    }
  } catch { /* no usable backup */ }

  console.error(`[store] ${path.basename(file)} is damaged and has no usable backup — setting it aside.`);
  await fs.move(file, `${file}.corrupt-${Date.now()}`).catch(() => {});
  return fallback();
}

// Runs async functions one at a time, in order. A read-change-write that isn't
// serialized drops whatever another request saved in between.
function createQueue() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}

module.exports = { readJson, writeJsonAtomic, createQueue };
