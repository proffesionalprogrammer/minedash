// Paper servers and Hangar plugins — everything that talks to papermc.io.
//
// Paper builds come from the v3 "Fill" API. The v2 API (api.papermc.io) was shut
// down and answers 410 to everything, which broke both the version list and
// server creation. Fill rejects generic User-Agents, so always send ours.

const axios = require('axios');
const mcv = require('./mc-version');
const { downloadFile } = require('./download');

const FILL_API = 'https://fill.papermc.io/v3';
const HANGAR_API = 'https://hangar.papermc.io/api/v1';
const HEADERS = { 'User-Agent': 'MineDash/1.0 (+https://github.com/proffesionalprogrammer/minedash)' };

// Release versions that have a Paper build, newest first.
async function paperVersions() {
  const res = await axios.get(`${FILL_API}/projects/paper`, { headers: HEADERS, timeout: 20000 });
  return Object.values(res.data?.versions || {}).flat()
    .filter(v => mcv.isReleaseVersion(v))
    .sort(mcv.compareVersionsDesc);
}

// Download the newest build for `version`, verified against its SHA-256.
async function downloadPaper(version, destPath, onProgress) {
  const res = await axios.get(
    `${FILL_API}/projects/paper/versions/${encodeURIComponent(version)}/builds/latest`,
    { headers: HEADERS, timeout: 20000 },
  );
  const file = res.data?.downloads?.['server:default'];
  if (!file?.url) throw new Error(`No Paper build for Minecraft ${version}`);
  await downloadFile(file.url, destPath, { headers: HEADERS, sha256: file.checksums?.sha256 || null, onProgress });
}

// ── Hangar ────────────────────────────────────────────────────────────────────
// Two rules the API enforces with a 400: a version filter needs `platform`, and
// the project search spells it `version` while the version list spells it
// `platformVersion`. Sorts are ascending unless prefixed with "-".

async function searchPlugins({ query, limit, offset, gameVersion, category }) {
  const params = new URLSearchParams({
    query: query || '', limit: limit || '20', offset: offset || '0', sort: '-downloads', platform: 'PAPER',
  });
  if (gameVersion) params.set('version', gameVersion);
  if (category) params.set('category', String(category).replace(/-/g, '_'));
  const res = await axios.get(`${HANGAR_API}/projects?${params}`, { headers: HEADERS, timeout: 15000 });
  return res.data;
}

async function pluginVersions(slug, { gameVersion, limit = 25, channel } = {}) {
  const params = new URLSearchParams({ limit: String(limit), offset: '0', platform: 'PAPER' });
  if (gameVersion) params.set('platformVersion', gameVersion);
  if (channel) params.set('channel', channel);
  const res = await axios.get(
    `${HANGAR_API}/projects/${encodeURIComponent(slug)}/versions?${params}`,
    { headers: HEADERS, timeout: 15000 },
  );
  return res.data;
}

/**
 * The build to install: the newest one on the Release channel, else the newest
 * of any channel (many projects list snapshots first — ViaVersion publishes
 * several a day). Null when nothing supports `gameVersion`.
 */
async function bestPluginVersion(slug, gameVersion) {
  const release = (await pluginVersions(slug, { gameVersion, limit: 1, channel: 'Release' }).catch(() => null))?.result?.[0];
  return release || (await pluginVersions(slug, { gameVersion, limit: 1 }))?.result?.[0] || null;
}

module.exports = { HEADERS, paperVersions, downloadPaper, searchPlugins, pluginVersions, bestPluginVersion };
