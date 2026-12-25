// One way to download a file to disk, used by the server and the launcher.
//
// `response.data.pipe(writer)` only listens to the writer: when the connection
// dropped halfway the promise never settled, so installs hung forever, and a
// killed process left a truncated jar that every later start trusted. Here a
// stalled or broken body rejects, the bytes land in `<dest>.part`, the checksum
// (when known) is verified, and only then does the file get its real name.

const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');
const axios = require('axios');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const STALL_MS = 60000;

/**
 * Download `url` to `dest`. Throws on any failure (with `.status` for an HTTP
 * error) and never leaves a partial `dest` behind.
 *   headers, sha1, sha256 — optional
 *   onProgress(doneBytes, totalBytes) — total is 0 when the server doesn't say
 */
async function downloadFile(url, dest, { headers = {}, sha1 = null, sha256 = null, onProgress = null } = {}) {
  await fs.ensureDir(path.dirname(dest));
  const part = `${dest}.part`;
  // axios's `timeout` stops at the headers, so the body gets its own watchdog:
  // no bytes for STALL_MS aborts the request.
  const controller = new AbortController();
  let timer = null;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), STALL_MS);
  };
  arm();
  try {
    const res = await axios.get(url, {
      responseType: 'stream',
      maxRedirects: 10,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      signal: controller.signal,
      headers: { 'User-Agent': 'MineDash/1.0 (local server manager)', Accept: '*/*', ...headers },
    });
    const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
    const algo = sha256 ? 'sha256' : sha1 ? 'sha1' : null;
    const hash = algo ? crypto.createHash(algo) : null;
    let done = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        arm();
        done += chunk.length;
        hash?.update(chunk);
        onProgress?.(done, total);
        cb(null, chunk);
      },
    });
    await pipeline(res.data, meter, fs.createWriteStream(part));
    if (hash) {
      const got = hash.digest('hex');
      if (got !== String(sha256 || sha1).toLowerCase()) throw new Error('Downloaded file failed its checksum');
    }
    await fs.move(part, dest, { overwrite: true });
  } catch (err) {
    await fs.remove(part).catch(() => {});
    if (controller.signal.aborted) throw new Error('Download stalled — no data for 60 seconds');
    if (err.response) {
      const e = new Error(`HTTP ${err.response.status}`);
      e.status = err.response.status;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { downloadFile };
