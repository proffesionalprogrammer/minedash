// Finding, measuring and ending the real JVM behind a server.
//
// What MineDash spawns isn't always the JVM: Forge/NeoForge start through
// run.bat, so the child is cmd.exe with java.exe below it, and Windows doesn't
// end a process's children with it. Killing only the direct child left the JVM
// running — holding the world, the port and every jar open — with nothing in
// the app able to see it.

const { exec, execFile } = require('child_process');

const isWin = process.platform === 'win32';

function run(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve(err && !stdout ? null : String(stdout));
    });
  });
}

// Every process as { pid, ppid, name, memBytes, cmd }. One snapshot, walked in
// memory — this used to be one PowerShell launch per process in the tree.
async function snapshot() {
  if (isWin) {
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,CommandLine | ConvertTo-Json -Compress']);
    try {
      const list = JSON.parse(out);
      return (Array.isArray(list) ? list : [list]).map(p => ({
        pid: p.ProcessId, ppid: p.ParentProcessId, name: String(p.Name || '').toLowerCase(),
        memBytes: p.WorkingSetSize || 0, cmd: p.CommandLine || '',
      }));
    } catch (_) { return []; }
  }
  const out = await run('ps', ['-axo', 'pid=,ppid=,rss=,comm=,args=']);
  return String(out || '').split('\n').map(l => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map(m => ({ pid: +m[1], ppid: +m[2], memBytes: +m[3] * 1024, name: m[4].toLowerCase(), cmd: m[5] }));
}

function descendants(list, rootPid) {
  const out = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    const parent = queue.shift();
    for (const p of list) {
      if (p.ppid !== parent || seen.has(p.pid)) continue;
      seen.add(p.pid);
      out.push(p);
      queue.push(p.pid);
    }
  }
  return out;
}

/**
 * The JVM serving `rootPid` — itself or whatever it started. java.exe can be a
 * ~1 MB shim that launches the real one, so the biggest wins. Null until it's up.
 */
async function findJvm(rootPid) {
  const list = await snapshot();
  const self = list.find(p => p.pid === rootPid);
  const jvms = [self, ...descendants(list, rootPid)].filter(p => p && /java/.test(p.name));
  jvms.sort((a, b) => b.memBytes - a.memBytes);
  return jvms[0]?.pid || null;
}

// Resident memory of a process in bytes, or null when it's gone. tasklist costs
// a few milliseconds; the PowerShell query it replaces cost a third of a second
// of CPU, every two seconds, per running server.
async function memoryOf(pid) {
  if (isWin) {
    const out = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], 5000);
    // "java.exe","1234","Console","1","1,234,567 K" — the digit grouping
    // follows the user's locale, so keep only the digits.
    const cols = String(out || '').trim().match(/"[^"]*"/g);
    if (!cols || cols.length < 5 || cols[1] !== `"${pid}"`) return null;
    const kb = parseInt(cols[4].replace(/\D/g, ''), 10);
    return Number.isFinite(kb) ? kb * 1024 : null;
  }
  const kb = parseInt(await run('ps', ['-o', 'rss=', '-p', String(pid)], 5000), 10);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// End a process and everything below it. Resolves once the kill was issued.
function killTree(pid) {
  if (!pid) return Promise.resolve();
  if (isWin) return new Promise(r => exec(`taskkill /F /T /PID ${pid}`, { windowsHide: true }, () => r()));
  return snapshot().then((list) => {
    for (const p of [...descendants(list, pid).reverse(), { pid }]) {
      try { process.kill(p.pid, 'SIGKILL'); } catch (_) { /* already gone */ }
    }
  });
}

module.exports = { snapshot, findJvm, memoryOf, isAlive, killTree };
