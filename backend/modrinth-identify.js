// Which Modrinth project is each jar? Asked in bulk.
//
// The Mods tab and the launcher's content list used to look jars up one by one
// — two requests each, so opening a 300-mod pack fired 600 requests at an API
// that allows 300 a minute. Most came back 429, and the server side then saved
// those as "not on Modrinth" for good, leaving mods without icons or any
// client-only / wrong-version warning. Two bulk calls cover the whole folder.

const CHUNK = 200; // keeps the /projects query string well under URL limits

async function getJson(url, init) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Modrinth returned ${r.status}`);
  return r.json();
}

/**
 * Look up jars by SHA-1. Resolves to a Map of hash → {
 *   iconUrl, title, projectId, clientSide, serverSide, gameVersions, loaders
 * }. A hash that's absent from the Map is genuinely not on Modrinth. Throws if
 * Modrinth couldn't be asked, so callers never cache an outage as a miss.
 */
async function identifyBySha1(hashes, { api, headers }) {
  const out = new Map();
  const versions = {};
  for (let i = 0; i < hashes.length; i += CHUNK) {
    Object.assign(versions, await getJson(`${api}/version_files`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes: hashes.slice(i, i + CHUNK), algorithm: 'sha1' }),
    }));
  }
  const ids = [...new Set(Object.values(versions).map(v => v.project_id).filter(Boolean))];
  const projects = new Map();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const list = await getJson(`${api}/projects?ids=${encodeURIComponent(JSON.stringify(ids.slice(i, i + CHUNK)))}`, { headers });
    for (const p of list) projects.set(p.id, p);
  }
  for (const [hash, v] of Object.entries(versions)) {
    const p = projects.get(v.project_id);
    out.set(hash, {
      iconUrl: p?.icon_url || null,
      title: p?.title || null,
      projectId: v.project_id || null,
      clientSide: p?.client_side || null,
      serverSide: p?.server_side || null,
      gameVersions: v.game_versions || [],
      loaders: v.loaders || [],
    });
  }
  return out;
}

module.exports = { identifyBySha1 };
