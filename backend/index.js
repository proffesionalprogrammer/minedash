// Prefer IPv4 for every outbound HTTP call in this process (axios + native
// fetch + http.request all use dns.lookup). Several upstream hosts publish
// AAAA records that time out from residential networks (notably
// maven.neoforged.net), which previously broke NeoForge install + the
// version list. Setting this globally keeps every current and future
// call protected.
require('dns').setDefaultResultOrder('ipv4first');

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const fs = require('fs-extra');
const path = require('path');
const { spawn, exec, execSync } = require('child_process');
const { EventEmitter } = require('events');
const multer = require('multer');
const extract = require('extract-zip');
const AdmZip = require('adm-zip');
const archiver = require('archiver');
const axios = require('axios');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { ensureAuthlibInjector, jarPath: authlibJarPathFor } = require('./authlib-injector');
const { readJson, writeJsonAtomic, createQueue } = require('./json-store');
const { downloadFile } = require('./download');
const { identifyBySha1 } = require('./modrinth-identify');
const processTree = require('./process-tree');
const paper = require('./paper');

// ─── Crash guards ─────────────────────────────────────────────────────────────
// The backend is the single lifeline for the whole app: if this process dies,
// the renderer loses every API route and socket and shows "Failed to fetch"
// everywhere with no way to recover short of restarting MineDash. These two
// guards are deliberately asymmetric:
//
//  • unhandledRejection → LOG AND KEEP RUNNING. A rejected promise that nobody
//    caught is almost always recoverable — a failed upstream fetch, a missing
//    file in one route. In modern Node an unhandledRejection terminates the
//    whole process by default, which is exactly the failure mode this guards
//    against: one missing `.catch` taking down the entire app. A backend that's
//    missing one route's result beats a dead one. (Registering this listener
//    also suppresses Node's default-terminate behaviour.)
//
//  • uncaughtException → LOG AND EXIT, let Electron re-fork. A synchronous throw
//    that escaped every try/catch leaves the process in an undefined state, so
//    limping on is riskier than a clean restart. (Express already catches throws
//    inside route handlers, so this only fires for faults outside the request
//    lifecycle — timers, stream/event callbacks.) Exiting also makes a load-time
//    failure — e.g. a packaging bug that drops a dependency from app.asar, or a
//    require that throws during init — crash hard with a non-zero code instead
//    of leaving a zombie that's alive but never reached server.listen. Electron
//    watches for the exit and re-forks, with a crash-loop cap so an unstartable
//    backend doesn't respawn forever — see startBackend() in electron/main.js.
process.on('unhandledRejection', (reason) => {
  console.error('[backend] unhandledRejection — kept alive:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[backend] uncaughtException — exiting for a clean restart:', err);
  process.exit(1);
});

const app = express();
const server = http.createServer(app);

// ─── Async route safety net ────────────────────────────────────────────────────
// Express 4 does not await route handlers, so a throw or rejected promise inside
// an `async (req, res) => {…}` route never reaches an error handler — the request
// hangs until the socket times out, and (now that unhandledRejection only logs
// instead of crashing) the process stays up holding a dead request. Patch the
// routing methods so every handler's returned promise is caught and forwarded to
// next(err), which the JSON error handler at the bottom of the file turns into a
// clean 500. This covers all current and future routes (including the ones
// launcher.js / connect.js register on this same `app`) without wrapping each one,
// and is inert for handlers that already try/catch — their promise just resolves.
// Express settings getters (e.g. app.get('env')) pass through untouched because
// they carry no handler functions to wrap.
for (const _m of ['get', 'post', 'put', 'patch', 'delete', 'all']) {
  const _orig = app[_m].bind(app);
  app[_m] = (routePath, ...handlers) => _orig(
    routePath,
    ...handlers.map((h) =>
      (typeof h === 'function' && h.length < 4)
        ? function asyncWrapped(req, res, next) { return Promise.resolve(h(req, res, next)).catch(next); }
        : h,
    ),
  );
}

// ─── Path-segment validation for route params ───────────────────────────────────
// Any :param that becomes a filesystem path segment (server id, mod / backup /
// datapack file name) is validated once here instead of per-route, so a crafted
// value like ".." or "..%2f..%2fservers.json" is rejected with 400 before it can
// reach path.join — Express runs param callbacks before the route's own
// middleware/handler (and before multer parses an upload body). See
// isUnsafeSegment() near safeJoin() for the full rationale. The same param names
// appear in launcher.js / connect.js routes (instance ids, content filenames),
// which are slash-free in legitimate use, so guarding them here is pure upside.
const rejectUnsafeParam = (req, res, next, value) => {
  if (isUnsafeSegment(value)) return res.status(400).json({ error: 'Invalid name' });
  next();
};
for (const _p of ['id', 'serverId', 'modName', 'backupName', 'filename']) {
  app.param(_p, rejectUnsafeParam);
}

// Allow all origins, including null (file:// in packaged Electron app)
// ─── Who may talk to the backend ───────────────────────────────────────────────
// Listening on 127.0.0.1 keeps other machines out, but not other web pages: any
// site open in the user's browser can fetch('http://localhost:3001/...'), and a
// multipart upload or form POST doesn't even need a CORS preflight. So a
// request that carries an Origin must come from MineDash itself:
//   - the packaged app, whose Electron main process stamps APP_ORIGIN on every
//     request to the backend (a file:// page would otherwise send "null", which
//     a sandboxed iframe on any site can send too);
//   - the Vite dev server, in development.
// Requests with no Origin at all are same-machine tools (Electron's readiness
// poll, the game JVM, curl) — browsers attach one to every cross-site request
// that could change something.
const APP_ORIGIN = 'minedash://app'; // keep in sync with electron/main.js
const ALLOWED_ORIGINS = new Set([
  APP_ORIGIN,
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);
const originAllowed = (origin) => !origin || ALLOWED_ORIGINS.has(origin);
// DNS rebinding: a page on evil.example re-pointed at 127.0.0.1 is same-origin
// with itself, so its GETs carry no Origin — but its Host header still names
// evil.example.
const ALLOWED_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const hostAllowed = (host) => !host || ALLOWED_HOST.test(host);

const corsOptions = {
  origin: (origin, callback) => callback(null, originAllowed(origin)),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
};

const io = new Server(server, {
  cors: corsOptions,
  // The websocket transport skips CORS entirely, so check the handshake here.
  allowRequest: (req, callback) => {
    callback(null, originAllowed(req.headers.origin) && hostAllowed(req.headers.host));
  },
});

app.use((req, res, next) => {
  if (originAllowed(req.headers.origin) && hostAllowed(req.headers.host)) return next();
  res.status(403).json({ error: 'Requests to MineDash must come from the MineDash app.' });
});
app.use(cors(corsOptions));
app.use(express.json());
// While the data folder is being moved, and from then until the restart, this
// process still points at the old location: anything it wrote would be lost.
app.use((req, res, next) => {
  if (!storageFrozen || ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path === '/api/shutdown') return next();
  res.status(409).json({ error: storageMigrationActive ? "MineDash's data folder is being moved. Wait for it to finish." : "MineDash's data folder was moved. Restart MineDash first." });
});

// ─── Data Directory (supports packaged Electron via MINEDASH_DATA_DIR) ─────────
// In development:  data lives in backend/ alongside the source
// In production:   Electron passes userData path (e.g. AppData\Roaming\MineDash)
//
// The user can relocate the heavy data (instances, launcher profiles, backups,
// runtimes) to another drive via Settings → Storage. The chosen path lives in
// a small pointer file that ALWAYS stays in the default location — it has to,
// since it's what tells us where the real data dir is. Any problem reading the
// pointer or creating the target (unplugged drive, permissions, …) falls back
// to the default so a bad pointer can never brick startup.
const DEFAULT_DATA_DIR = process.env.MINEDASH_DATA_DIR || __dirname;
const STORAGE_POINTER_FILE = path.join(DEFAULT_DATA_DIR, 'storage-location.json');
let DATA_DIR = DEFAULT_DATA_DIR;
try {
  const ptr = fs.readJsonSync(STORAGE_POINTER_FILE);
  if (ptr && typeof ptr.dataDir === 'string' && ptr.dataDir.trim() && path.isAbsolute(ptr.dataDir)) {
    fs.ensureDirSync(ptr.dataDir);
    DATA_DIR = ptr.dataDir;
    console.log(`[MineDash] Using custom data directory: ${DATA_DIR}`);
  }
} catch (e) {
  if (e.code !== 'ENOENT') console.warn('[MineDash] storage-location.json ignored:', e.message);
}

// Set up multer for file uploads
const upload = multer({ dest: path.join(DATA_DIR, 'temp_uploads') });

// System Stats Interval
function getCpuUsage() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const type in cpu.times) {
      total += cpu.times[type];
    }
    idle += cpu.times.idle;
  }
  return { idle, total };
}

let lastCpu = getCpuUsage();

setInterval(async () => {
  try {
    const currentCpu = getCpuUsage();
    const idleDiff = currentCpu.idle - lastCpu.idle;
    const totalDiff = currentCpu.total - lastCpu.total;
    const usage = totalDiff === 0 ? 0 : 100 - Math.round((100 * idleDiff) / totalDiff);
    lastCpu = currentCpu;

    const totalMem = os.totalmem() / (1024 * 1024);
    const freeMem = os.freemem() / (1024 * 1024);
    const usedMem = totalMem - freeMem;
    
    io.emit('system_stats', {
      cpu: usage + '%',
      ram: Math.round(usedMem) + ' MB',
      ramTotal: Math.round(totalMem) + ' MB'
    });

    // Per-server memory, from the real JVM once it's been found.
    for (const id in activeProcesses) {
      const pid = serverJavaPids[id] || activeProcesses[id]?.pid;
      if (!pid) continue; // still installing
      const bytes = (await processTree.memoryOf(pid)) || 0;
      io.emit(`server_memory_${id}`, {
        ram: Math.round(bytes / (1024 * 1024)) + ' MB',
        ramPercent: ((bytes / os.totalmem()) * 100).toFixed(1) + '%',
      });
    }
  } catch (err) {
    console.error("Stats Error:", err);
  }
}, 2000);

const SERVERS_FILE = path.join(DATA_DIR, 'servers.json');
const INSTANCES_DIR = path.join(DATA_DIR, 'instances');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
// Managed JDK pool — one extracted JDK per major version. Used so each server
// can launch with the exact Java its MC version was built for, regardless of
// what the user has installed system-wide.
const RUNTIMES_DIR = path.join(DATA_DIR, 'runtimes');

// Ensure dirs exist
fs.ensureDirSync(INSTANCES_DIR);
fs.ensureDirSync(BACKUPS_DIR);

// A restore swaps the server folder in two renames (see the restore route). If
// MineDash died between them, the original is still beside the empty slot.
try {
  for (const name of fs.readdirSync(INSTANCES_DIR)) {
    if (name.endsWith('_restore_tmp')) fs.remove(path.join(INSTANCES_DIR, name)).catch(() => {});
    if (!name.endsWith('_restore_old')) continue;
    const original = path.join(INSTANCES_DIR, name.slice(0, -'_restore_old'.length));
    if (fs.existsSync(original)) fs.remove(path.join(INSTANCES_DIR, name)).catch(() => {});
    else fs.renameSync(path.join(INSTANCES_DIR, name), original);
  }
} catch (e) { console.warn('[MineDash] restore cleanup skipped:', e.message); }

// ─── Java Discovery ───────────────────────────────────────────────────────────
let _javaExe = null;
function getJavaPath() {
  if (_javaExe) return _javaExe;

  const isWin = process.platform === 'win32';
  const exe = isWin ? 'java.exe' : 'java';

  const found = (p) => {
    console.log(`[MineDash] Java found: ${p}`);
    _javaExe = p;
    return p;
  };

  // 1. JAVA_HOME env var
  if (process.env.JAVA_HOME) {
    const p = path.join(process.env.JAVA_HOME, 'bin', exe);
    if (fs.existsSync(p)) return found(p);
  }

  // 2. System PATH via where/which
  try {
    const out = execSync(isWin ? 'where java' : 'which java', { encoding: 'utf8', timeout: 3000 });
    const p = out.trim().split('\n')[0].trim();
    if (p && fs.existsSync(p)) return found(p);
  } catch (_) {}

  if (isWin) {
    // 3. Windows Registry — covers Oracle, Adoptium, Microsoft, Azul, Corretto
    try {
      const ps = `powershell -NoProfile -Command "$r = @('HKLM:\\SOFTWARE\\JavaSoft\\Java Runtime Environment','HKLM:\\SOFTWARE\\JavaSoft\\Java Development Kit','HKLM:\\SOFTWARE\\JavaSoft\\JRE','HKLM:\\SOFTWARE\\JavaSoft\\JDK'); foreach ($k in $r) { if (Test-Path $k) { $cv = (Get-ItemProperty $k -EA SilentlyContinue).CurrentVersion; if ($cv) { $jh = (Get-ItemProperty ($k+'\\\\'+$cv) -EA SilentlyContinue).JavaHome; if ($jh -and (Test-Path ($jh+'\\\\bin\\\\java.exe'))) { Write-Output ($jh+'\\\\bin\\\\java.exe'); exit } } } }"`;
      const out = execSync(ps, { encoding: 'utf8', timeout: 6000 }).trim();
      if (out && fs.existsSync(out)) return found(out);
    } catch (_) {}

    // 4. Minecraft launcher bundled runtimes (very common for MC users)
    const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const mcBase = path.join(appdata, '.minecraft', 'runtime');
    const mcRuntimes = [
      'java-runtime-gamma', 'java-runtime-delta', 'java-runtime-beta',
      'java-runtime-alpha', 'jre-legacy',
    ];
    for (const rt of mcRuntimes) {
      const p = path.join(mcBase, rt, 'windows-x64', rt, 'bin', exe);
      if (fs.existsSync(p)) return found(p);
      // Some builds use windows-x86
      const p86 = path.join(mcBase, rt, 'windows-x86', rt, 'bin', exe);
      if (fs.existsSync(p86)) return found(p86);
    }

    // 5. Common install roots (Oracle, Adoptium, Microsoft, Corretto, Azul, Scoop…)
    const roots = [
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Amazon Corretto',
      'C:\\Program Files\\Azul Systems',
      'C:\\Program Files\\Eclipse Foundation',
      'C:\\Program Files\\Zulu',
      'C:\\Program Files (x86)\\Java',
      path.join(os.homedir(), 'scoop', 'apps'),          // Scoop
      'C:\\ProgramData\\scoop\\apps',                     // Scoop (global)
      'C:\\ProgramData\\chocolatey\\lib',                 // Chocolatey
    ];
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      const subs = fs.readdirSync(root).sort().reverse(); // newest first
      for (const sub of subs) {
        // Standard layout: <root>\<version>\bin\java.exe
        const p = path.join(root, sub, 'bin', exe);
        if (fs.existsSync(p)) return found(p);
        // Scoop layout: <root>\<name>\current\bin\java.exe
        const pScoop = path.join(root, sub, 'current', 'bin', exe);
        if (fs.existsSync(pScoop)) return found(pScoop);
      }
    }

    // 6. PowerShell broad scan of Program Files (depth-limited, last resort)
    try {
      const ps = `powershell -NoProfile -Command "Get-ChildItem -Path 'C:\\Program Files','C:\\Program Files (x86)' -Filter java.exe -Recurse -ErrorAction SilentlyContinue -Depth 5 | Select-Object -First 1 -ExpandProperty FullName"`;
      const out = execSync(ps, { encoding: 'utf8', timeout: 10000 }).trim();
      if (out && fs.existsSync(out)) return found(out);
    } catch (_) {}

  } else {
    // Linux / macOS
    for (const p of [
      '/usr/bin/java', '/usr/local/bin/java',
      '/opt/java/bin/java', '/opt/jdk/bin/java',
      '/usr/lib/jvm/default/bin/java',
    ]) {
      if (fs.existsSync(p)) return found(p);
    }
    // update-alternatives symlink
    try {
      const out = execSync('readlink -f /usr/bin/java', { encoding: 'utf8', timeout: 3000 }).trim();
      if (out && fs.existsSync(out)) return found(out);
    } catch (_) {}
  }

  console.warn('[MineDash] Java not found anywhere — install Java 17+ and set JAVA_HOME');
  return (_javaExe = 'java');
}

// Managed Java pool + version helpers. Extracted to java-pool.js so the
// launcher (and its forked launch worker) can share the exact same pool —
// servers and launcher instances draw from the same DATA_DIR/runtimes/.
const javaPool = require('./java-pool');
javaPool.init(RUNTIMES_DIR);
const mcv = require('./mc-version');

// Reads what each jar in a mods/ folder declares (mod IDs + mandatory deps) so
// nothing that another installed mod requires can be stripped as "client-only".
// See backend/mod-deps.js for why Modrinth's server_side flag isn't enough.
const modDeps = require('./mod-deps');
const { runWithConcurrency } = require('./concurrency');
// Compatibility-checked updates, update backups and conflict repair — shared
// with the launcher. See mod-compat.js.
const modCompat = require('./mod-compat');
const { findModUpdates } = require('./modrinth-updates');

// Tracks whether this machine can actually reach Modrinth/Hangar/Mojang, so the
// UI can hide the panels that need them instead of filling with fetch errors.
const connectivity = require('./connectivity');
const {
  requiredJavaMajor,
  findManagedJava,
  getJavaVersionForPath,
  ensureManagedJavaSingleFlight,
} = javaPool;

// Resolve the best Java for a server's MC version. Strategy:
//   1. Managed JDK pool — preferred because we know its exact major matches.
//   2. The discovered system Java — only if its major exactly matches what the
//      MC version needs. We deliberately avoid "newer is fine" here because
//      that's exactly what broke for the user (Java 25 on Forge 1.20.1).
//   3. null — caller should trigger ensureManagedJava() to download it.
function resolveJavaForServer(serverConfig) {
  // `javaMajor` is set by the crash auto-fix when a mod needs a newer Java
  // than the Minecraft version does (UnsupportedClassVersionError).
  const base = requiredJavaMajor(serverConfig?.version);
  const requiredMajor = Number.isInteger(serverConfig?.javaMajor) && serverConfig.javaMajor > base ? serverConfig.javaMajor : base;
  const managed = findManagedJava(requiredMajor);
  if (managed) return { path: managed, major: requiredMajor, source: 'managed' };
  const sys = getJavaPath();
  if (sys && sys !== 'java') {
    const sysMajor = getJavaVersionForPath(sys);
    if (sysMajor === requiredMajor) return { path: sys, major: sysMajor, source: 'system' };
  }
  return { path: null, major: null, requiredMajor, source: 'missing' };
}

// Resolve the java exe to use for a given server. Falls back to the global
// system Java if the per-server override hasn't been set yet (e.g. the user
// hand-edited a server.json before MineDash got to populate it). Callers that
// need exact-version matching should use resolveJavaForServer().
function javaForServer(id) {
  return serverJavaPaths[id] || getJavaPath();
}

// Build a spawn env that points run.bat / run.sh at the per-server JDK by
// prepending its `bin` dir to PATH and setting JAVA_HOME. Forge/NeoForge's
// generated launch scripts call `java` from PATH, so this is how we make them
// pick up our managed JDK without rewriting their scripts.
function spawnEnvForServer(id) {
  const jp = serverJavaPaths[id];
  if (!jp) return process.env;
  const javaBin = path.dirname(jp);
  const javaHome = path.dirname(javaBin);
  const sep = process.platform === 'win32' ? ';' : ':';
  // Windows env-var lookups are case-insensitive but Node preserves the casing
  // we set. Use both PATH and Path so any tool that checks the wrong key works.
  const existingPath = process.env.PATH || process.env.Path || '';
  return {
    ...process.env,
    JAVA_HOME: javaHome,
    PATH: javaBin + sep + existingPath,
    Path: javaBin + sep + existingPath,
  };
}

// Total physical RAM on this machine, so the frontend RAM sliders can size
// their max to the user's actual hardware instead of a hardcoded cap.
// Offline mode: the renderer asks once on boot and then follows the
// `network_status` socket event. `recheck=1` forces an immediate probe, which
// the UI uses when the browser reports the interface came back.
app.get('/api/connectivity', async (req, res) => {
  if (req.query.recheck) {
    try { await connectivity.check(); } catch (_) {}
  }
  res.json(connectivity.getStatus());
});

app.get('/api/system/ram', (req, res) => {
  const totalBytes = os.totalmem();
  res.json({
    totalBytes,
    totalMb: Math.round(totalBytes / (1024 * 1024)),
    totalGb: Math.round(totalBytes / (1024 * 1024 * 1024)),
  });
});

// Version cache (10-minute TTL)
const versionCache = {};
const VERSION_CACHE_TTL = 10 * 60 * 1000;
// temp_uploads must live under the writable data dir — when packaged the
// backend code is inside app.asar (read-only) and writes to __dirname fail.
fs.ensureDirSync(path.join(DATA_DIR, 'temp_uploads'));
// Every import (worlds, files, mods, screenshots) stages here, so anything
// left at boot is a half-finished upload from a crash — possibly GBs of map.
try { fs.emptyDirSync(path.join(DATA_DIR, 'temp_uploads')); } catch (_) { /* best effort */ }

// In-memory process tracking
const activeProcesses = {};
const activeLogs = {};
const serverStates = {}; // Stores startTime, players array, etc.
const serverJavaPids = {}; // Maps server id -> actual Java process PID
// Per-server resolved Java executable. Populated by the /start endpoint after
// it confirms or auto-installs the right JDK for the server's MC version.
// Read by startProcess + the install* helpers so each server uses its own JDK.
const serverJavaPaths = {}; // Maps server id -> absolute java(.exe) path
const allChildProcesses = new Set(); // Every spawned child proc, for clean shutdown
const startingServers = new Set(); // Between "Start" and the process existing (Java download, …)
const busyServers = new Map(); // id -> why it can't be started right now (restoring, repairing, …)
const stopRequested = new Set(); // Stopped on purpose — not a crash, so never auto-restarted
const pendingRestarts = new Set(); // Stopping only to be started again
const mismatchAllowed = new Set(); // User chose to start on whatever Java is installed
let shuttingDown = false;

// Raw console output per server, for code that waits on a line ("Saved the game").
const consoleOutput = new EventEmitter();
consoleOutput.setMaxListeners(0);

// Auto-backup timers (serverId → { timer })
const autoBackupIntervals = {};

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });

// Append to a server's console: kept in the buffer the Overview tab loads and
// sent to whoever is watching. Emitting alone lost the line on the next visit.
function serverLog(id, text) {
  if (!activeLogs[id]) activeLogs[id] = [];
  activeLogs[id].push(text);
  if (activeLogs[id].length > 500) activeLogs[id].shift();
  io.emit(`console_${id}`, text);
}

// Write a console command. The pipe can close between our check and the write.
function sendCommand(proc, command) {
  try {
    if (!proc?.stdin || proc.stdin.writable === false) return false;
    proc.stdin.write(`${command}\n`);
    return true;
  } catch (_) { return false; }
}


// ─── Crash Pattern Definitions ────────────────────────────────────────────────
// Each entry may include a `detect(text)` function returning { message, ...extras }
// for crashes where the message depends on data we have to parse out of the log
// (e.g. naming the mod that triggered a mixin failure). Static-message patterns
// keep using `message` directly — `detect()` overrides if both are present.
const CRASH_PATTERNS = [
  {
    test: (t) => /java\.lang\.OutOfMemoryError/i.test(t),
    type: 'oom',
    message: 'Your server ran out of memory. Increase the Max RAM allocation in server settings.',
    tab: 'options',
  },
  {
    test: (t) => /Address already in use/i.test(t),
    type: 'port',
    message: "This server's port is already in use by another program or server. Change server-port in Options → Properties.",
    tab: 'options',
  },
  {
    test: (t) => /UnsupportedClassVersionError|class file version \d+\.\d+/i.test(t),
    type: 'java',
    message: 'Your Java version is too old for this server. Please update Java.',
    tab: null,
  },
  {
    // Mixin transformer / injection failures — usually caused by a mod whose
    // bytecode redirect can't find its target method (mod-vs-loader version
    // skew, or running too-new Java against an old Forge). The mixin config
    // name (e.g. modernfix-forge.mixins.json) points us at the offending mod.
    test: (t) =>
      /MixinTransformerError|Critical injection failure|failed injection check|InjectionError/i.test(t),
    type: 'mixin',
    tab: 'mods',
    detect: (t) => {
      // Find the first mixin config name mentioned in an injection-failure line.
      const m = t.match(/in\s+([A-Za-z0-9_.-]+)\.mixins\.json/i);
      if (m) {
        const config = m[1];
        const friendly = friendlyModNameFromMixinConfig(config);
        return {
          culprit: config,
          culpritShort: friendly,
          message: `${friendly} failed a mixin injection — it's not compatible with this Forge/loader build. Disable or update the mod.`,
        };
      }
      return {
        message: 'A mod failed mixin injection — likely outdated or incompatible with your Forge/loader build. Check the console for the mixin config name and disable or update that mod.',
      };
    },
  },
  {
    // Broad mod version mismatch — but NOT the missing dep crash (that's handled separately)
    test: (t) =>
      /incompatible mod set|ModLoadingException|Failed to create mod instance|forge\.fml\.ModLoadingException/i.test(t) &&
      !/Missing or unsupported mandatory dep|LoadingFailedException/i.test(t),
    type: 'version',
    message: 'A mod version mismatch was detected. Check that all mods are compatible with your Minecraft version.',
    tab: 'mods',
  },
];

// Turn "modernfix-forge" into "ModernFix"; "create-forge" into "Create"; etc.
// Strips loader suffixes and capitalises the leading word so the user sees a
// recognisable name instead of a raw mixin config filename.
function friendlyModNameFromMixinConfig(name) {
  if (!name) return 'A mod';
  const loaders = new Set(['forge', 'fabric', 'neoforge', 'quilt', 'common', 'core']);
  const parts = name.split('-').filter(p => !loaders.has(p.toLowerCase()));
  const base = (parts[0] || name).replace(/[._]+/g, ' ');
  return base.charAt(0).toUpperCase() + base.slice(1);
}

// Match the culprit mixin-config name against installed jars in mods/, returning
// the jar filename(s) that look like the source mod. Case-insensitive, ignores
// version suffixes and bracketed prefixes. Returns [] if we can't be confident.
function resolveCulpritJars(modsPath, culpritConfig) {
  if (!culpritConfig) return [];
  try {
    if (!fs.existsSync(modsPath)) return [];
    const stem = culpritConfig.split('-')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!stem) return [];
    const files = fs.readdirSync(modsPath).filter(f => /\.jar(\.disabled)?$/i.test(f));
    const matches = files.filter(f => {
      const normalised = f.toLowerCase().replace(/^\s*\[[^\]]*\]\s*/, '').replace(/[^a-z0-9]/g, '');
      // Require a prefix match so "modernfix" matches "ModernFix-1.20.1-forge.jar"
      // but doesn't accidentally hit "createmodernfixfork.jar" via substring.
      return normalised.startsWith(stem);
    });
    return matches;
  } catch (_) {
    return [];
  }
}

function detectCrash(logText, modsPath) {
  for (const pattern of CRASH_PATTERNS) {
    if (!pattern.test(logText)) continue;
    const base = { type: pattern.type, message: pattern.message, tab: pattern.tab };
    if (typeof pattern.detect === 'function') {
      const extras = pattern.detect(logText) || {};
      Object.assign(base, extras);
    }
    if (base.culprit && modsPath) {
      const jars = resolveCulpritJars(modsPath, base.culprit);
      if (jars.length > 0) base.culpritJars = jars;
    }
    return base;
  }
  return null;
}

// ─── Scheduled Tasks Engine ───────────────────────────────────────────────────
// Per-server tasks shaped { id, name, type: 'backup'|'restart'|'command', command?, schedule: { days[], hour, minute }, enabled }.
// One global ticker checks every minute. lastFireKey prevents duplicate firing within the same minute.
const taskLastFireKey = {}; // taskId -> "YYYY-M-D-H-M"

async function runScheduledTask(serverId, task) {
  try {
    if (task.type === 'backup') {
      serverLog(serverId, `[Scheduled] Backup "${task.name}" started.\n`);
      await createAutoBackup(serverId);
    } else if (task.type === 'restart') {
      serverLog(serverId, `[Scheduled] Restart "${task.name}" triggered.\n`);
      await restartServer(serverId);
    } else if (task.type === 'command') {
      const proc = activeProcesses[serverId];
      if (proc && task.command && sendCommand(proc, task.command.replace(/^\//, ''))) {
        serverLog(serverId, `[Scheduled] Ran "${task.command}" (${task.name})\n`);
      }
    }
  } catch (err) {
    console.error(`[MineDash Schedule] Task ${task.id} failed:`, err.message);
    serverLog(serverId, `[Scheduled] "${task.name}" failed: ${err.message}\n`);
  }
}

function checkScheduledTasks() {
  const now = new Date();
  const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
  const dow = now.getDay();
  getServers().then(servers => {
    for (const server of servers) {
      const tasks = server.scheduledTasks || [];
      for (const task of tasks) {
        if (!task.enabled) continue;
        const sch = task.schedule || {};
        if (sch.hour !== now.getHours() || sch.minute !== now.getMinutes()) continue;
        if (Array.isArray(sch.days) && sch.days.length > 0 && !sch.days.includes(dow)) continue;
        if (taskLastFireKey[task.id] === key) continue;
        taskLastFireKey[task.id] = key;
        runScheduledTask(server.id, task);
      }
    }
  }).catch(() => {});
}

// Checked every 15 s; taskLastFireKey makes sure a task fires once per minute.
// A single tick per minute drifts, and one that lands at :59.999 and next at
// :00.001 a minute later skips a whole minute — and whatever was due in it.
setInterval(checkScheduledTasks, 15 * 1000);

// ─── Auto-Backup Helpers ──────────────────────────────────────────────────────
const backupsRunning = new Set();

// Resolves true once the server's console prints a match for `re`, or false
// after `ms` (a hung server must not block the backup forever).
function waitForConsole(id, re, ms) {
  return new Promise((resolve) => {
    const done = (hit) => { clearTimeout(timer); consoleOutput.off(id, onText); resolve(hit); };
    const onText = (text) => { if (re.test(text)) done(true); };
    const timer = setTimeout(() => done(false), ms);
    consoleOutput.on(id, onText);
  });
}

// Zip a server into BACKUPS_DIR/<id>/<name>. Used by the Backups tab, the
// auto-backup timer and scheduled backups. Written as `.part` and renamed when
// complete, so an interrupted backup never shows up as one you could restore.
async function createBackup(serverId, backupName, level) {
  if (backupsRunning.has(serverId)) throw httpError(409, 'A backup of this server is already running.');
  backupsRunning.add(serverId);
  const serverPath = path.join(INSTANCES_DIR, serverId);
  const backupPath = path.join(BACKUPS_DIR, serverId, backupName);
  const partPath = `${backupPath}.part`;
  const proc = activeProcesses[serverId];
  const live = !!proc && !proc.placeholder;
  try {
    if (!await fs.pathExists(serverPath)) throw httpError(404, 'Server not found');
    await fs.ensureDir(path.dirname(backupPath));
    if (live) {
      // Pause auto-saving and flush everything, so the region files on disk are
      // complete and nothing writes to them while they're being read.
      serverLog(serverId, '[Backup] Flushing world data before backup...\n');
      const saved = waitForConsole(serverId, /Saved the (?:game|world)/i, 30000);
      sendCommand(proc, 'save-off');
      sendCommand(proc, 'save-all flush');
      await saved;
    }
    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(partPath);
      const archive = archiver('zip', { zlib: { level } });
      const fail = (err) => { archive.abort(); output.destroy(); reject(err); };
      output.on('close', resolve);
      output.on('error', fail); // disk full — unhandled, this ended the backend
      archive.on('error', fail);
      archive.on('warning', (err) => { if (err.code !== 'ENOENT') fail(err); });
      archive.pipe(output);
      // session.lock is a Java FileLock: nothing else can read it while the
      // server runs, and it's recreated on the next start.
      archive.glob('**', { cwd: serverPath, dot: true, ignore: ['session.lock', '**/session.lock', '.minedash-update-cache/**'] });
      archive.finalize();
    });
    await fs.move(partPath, backupPath);
  } catch (err) {
    await fs.remove(partPath).catch(() => {});
    throw err;
  } finally {
    if (live) sendCommand(proc, 'save-on');
    backupsRunning.delete(serverId);
  }
}

async function createAutoBackup(serverId) {
  const backupName = `auto-backup-${Date.now()}.zip`;
  try {
    await createBackup(serverId, backupName, 6);
    serverLog(serverId, `[Backup] Auto-backup created: ${backupName}\n`);

    // Enforce retention — delete oldest backups beyond keepLastNBackups
    const servers = await getServers();
    const config = servers.find(s => s.id === serverId);
    if (config && config.keepLastNBackups > 0) {
      const dir = path.join(BACKUPS_DIR, serverId);
      const pinned = new Set(config.pinnedBackups || []);
      const files = await fs.readdir(dir);
      const sorted = files
        .filter(f => f.endsWith('.zip') && !pinned.has(f))
        .map(f => ({ name: f, mtime: fs.statSync(path.join(dir, f)).mtime }))
        .sort((a, b) => b.mtime - a.mtime); // newest first
      for (const old of sorted.slice(config.keepLastNBackups)) {
        await fs.remove(path.join(dir, old.name));
        console.log(`[MineDash Backup] Pruned old backup: ${old.name}`);
      }
    }
  } catch (err) {
    console.error(`[MineDash Backup] Auto-backup failed for ${serverId}:`, err.message);
    serverLog(serverId, `[Backup] Auto-backup failed: ${err.message}\n`);
  }
}

// When the last automatic backup finished (ms), or 0.
async function lastAutoBackupAt(serverId) {
  try {
    const names = await fs.readdir(path.join(BACKUPS_DIR, serverId));
    return Math.max(0, ...names.map(n => Number(/^auto-backup-(\d+)\.zip$/.exec(n)?.[1]) || 0));
  } catch (_) { return 0; }
}

// Runs while the server does (startProcess starts it, the exit handler stops
// it). The first run is timed from the last automatic backup, not from now: a
// server restarted every day would otherwise never reach a 24-hour interval.
function startAutoBackupInterval(serverId, config) {
  stopAutoBackupInterval(serverId); // clear any existing timer
  const every = Number(config.backupIntervalHours) * 60 * 60 * 1000;
  if (!config.autoBackup || !(every > 0)) return;
  const handle = { timer: null };
  autoBackupIntervals[serverId] = handle;
  const schedule = (delay) => {
    handle.timer = setTimeout(async () => {
      await createAutoBackup(serverId);
      if (autoBackupIntervals[serverId] === handle) schedule(every);
    }, Math.min(delay, 2 ** 31 - 1));
  };
  lastAutoBackupAt(serverId).then((last) => {
    if (autoBackupIntervals[serverId] !== handle) return;
    const due = last ? last + every - Date.now() : Math.min(every, 60 * 60 * 1000);
    schedule(Math.min(every, Math.max(due, 5 * 60 * 1000)));
  });
  console.log(`[MineDash Backup] Auto-backup active for ${serverId}: every ${config.backupIntervalHours}h, keep last ${config.keepLastNBackups || '∞'}`);
}

function stopAutoBackupInterval(serverId) {
  clearTimeout(autoBackupIntervals[serverId]?.timer);
  delete autoBackupIntervals[serverId];
}


async function getServerPort(serverId) {
  try {
    const propsPath = path.join(INSTANCES_DIR, serverId, 'server.properties');
    const content = await fs.readFile(propsPath, 'utf8');
    const match = content.match(/^server-port\s*=\s*(\d+)/m);
    if (match) return parseInt(match[1]);
  } catch (_) {}
  return 25565;
}


// Look for the server's real JVM until it's up (run.bat → cmd.exe → java.exe).
// What it finds is also written to disk: if MineDash itself dies, a JVM started
// through run.bat outlives it, and the next start has to know about it.
function discoverJavaPid(id, proc) {
  let attempts = 0;
  const tryDiscover = async () => {
    if (activeProcesses[id] !== proc || ++attempts > 30) return;
    const pid = await processTree.findJvm(proc.pid);
    // The server may have stopped (or been started again) while we looked.
    if (activeProcesses[id] !== proc) return;
    if (pid) {
      serverJavaPids[id] = pid;
      console.log(`[MineDash PID] JVM for ${id}: ${pid}`);
      rememberJvm(id, pid);
      return;
    }
    setTimeout(tryDiscover, 2000);
  };
  setTimeout(tryDiscover, 1000);
}

// JVMs we started, by server: { [id]: { pid, started } }. `started` is the
// process's creation time — a PID alone could since belong to anything.
const RUNNING_FILE = path.join(DATA_DIR, 'running-servers.json');
const runningFileQueue = createQueue();
const readRunning = () => readJson(RUNNING_FILE, { fallback: () => ({}), valid: d => d && typeof d === 'object' });

const creationTime = (pid) => new Promise((resolve) => {
  if (process.platform !== 'win32') return resolve(null);
  exec(`powershell -NoProfile -NonInteractive -Command "$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -like 'java*') { $p.StartTime.ToFileTimeUtc() }"`,
    { windowsHide: true, timeout: 15000 }, (_err, out) => resolve(String(out || '').trim() || null));
});

function rememberJvm(id, pid) {
  runningFileQueue(async () => {
    const started = await creationTime(pid);
    if (!started || serverJavaPids[id] !== pid) return;
    await writeJsonAtomic(RUNNING_FILE, { ...(await readRunning()), [id]: { pid, started } });
  }).catch(() => {});
}

function forgetJvm(id) {
  return runningFileQueue(async () => {
    const all = await readRunning();
    if (!all[id]) return;
    delete all[id];
    await writeJsonAtomic(RUNNING_FILE, all);
  }).catch(() => {});
}

// End a JVM left over from a MineDash that crashed or was killed. It still
// holds the world and the port, and its console is gone, so it can't be asked
// to stop. Returns true if there was one.
async function closeLeftoverJvm(id) {
  const rec = (await readRunning().catch(() => ({})))[id];
  if (!rec) return false;
  const same = processTree.isAlive(rec.pid) && (await creationTime(rec.pid)) === rec.started;
  if (same) await processTree.killTree(rec.pid);
  await forgetJvm(id);
  return same;
}

// Debug endpoint to inspect PID state
app.get('/api/debug/pids', (req, res) => {
  const info = {};
  for (const id in activeProcesses) {
    const proc = activeProcesses[id];
    info[id] = {
      spawnedPid: proc ? proc.pid : null,
      javaPid: serverJavaPids[id] || null,
      usingPid: serverJavaPids[id] || (proc ? proc.pid : null),
    };
  }
  res.json(info);
});

// ─── servers.json ─────────────────────────────────────────────────────────────
// Read with getServers(); change with updateServers(), never by reading, waiting
// and saving — a clone or a map install takes minutes, and saving the list it
// read at the start erased every server created meanwhile.
let storageFrozen = false; // the data folder has moved (or is moving) elsewhere

async function getServers() {
  if (storageFrozen && !await fs.pathExists(SERVERS_FILE)) return [];
  const servers = await readJson(SERVERS_FILE, { fallback: () => [], valid: Array.isArray });
  // Older builds turned NeoForge 26.x into a nonexistent "1.26.x" — repair
  // it on read (persisted by the next save).
  for (const s of servers) if (s && s.version) s.version = mcv.normalizeMcVersion(s.version);
  return servers;
}

const serversQueue = createQueue();
// Run `change(servers)` on the current list and save it. Whatever `change`
// returns is returned; throw (e.g. httpError) to leave the file untouched.
function updateServers(change) {
  return serversQueue(async () => {
    if (storageFrozen) throw httpError(409, "MineDash's data folder was moved. Restart MineDash first.");
    const servers = await getServers();
    const result = await change(servers);
    await writeJsonAtomic(SERVERS_FILE, servers);
    return result;
  });
}

// Change one server's config: 404s if it's gone, tells every window, returns it.
async function updateServer(id, change) {
  const cfg = await updateServers(async (servers) => {
    const s = servers.find(x => x.id === id);
    if (!s) throw httpError(404, 'Server not found');
    await change(s, servers);
    return s;
  });
  io.emit('server_updated', { ...cfg, status: activeProcesses[id] ? 'online' : 'offline' });
  return cfg;
}

// Download official Mojang vanilla server JAR
async function downloadVanilla(version, destPath, onProgress) {
  const manifest = await axios.get('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', { timeout: 20000 });
  const entry = manifest.data.versions.find(v => v.id === version);
  if (!entry) throw new Error(`Minecraft ${version} isn't in Mojang's version list`);
  const ver = await axios.get(entry.url, { timeout: 20000 });
  const jar = ver.data.downloads?.server;
  if (!jar?.url) throw new Error(`Mojang doesn't publish a server for Minecraft ${version}`);
  await downloadFile(jar.url, destPath, { sha1: jar.sha1, onProgress });
}

// An onProgress that prints a line to the server console every 10%.
function progressLines(appendLog, what) {
  let last = 0;
  return (done, total) => {
    const pct = total ? Math.floor((done / total) * 10) * 10 : 0;
    if (pct <= last) return;
    last = pct;
    appendLog(`[MineDash] Downloading ${what}: ${pct}% of ${(total / 1048576).toFixed(0)} MB\n`);
  };
}

// Run a loader's installer jar in the server folder. `job` is the install's
// placeholder process, so stopping the server also stops the installer.
function runServerInstaller(id, jar, serverPath, appendLog, job) {
  return new Promise((resolve, reject) => {
    if (job.cancelled) return reject(new Error('cancelled'));
    const proc = spawn(javaForServer(id), ['-jar', jar, '--installServer'], { cwd: serverPath, env: spawnEnvForServer(id), windowsHide: true });
    allChildProcesses.add(proc);
    job.child = proc;
    proc.stdout.on('data', d => appendLog(d.toString()));
    proc.stderr.on('data', d => appendLog(d.toString()));
    // Without this, a missing/blocked java.exe took the whole backend down.
    proc.on('error', (err) => { allChildProcesses.delete(proc); reject(err); });
    proc.on('exit', (code) => {
      allChildProcesses.delete(proc);
      job.child = null;
      if (code === 0) resolve();
      else reject(new Error(`installer exited with code ${code}`));
    });
  });
}

// Forge/NeoForge's run.bat ends in `pause`, which would keep cmd.exe (and so
// "the server") alive after the JVM exits.
function removeBatPause(serverPath) {
  const p = path.join(serverPath, 'run.bat');
  if (!fs.existsSync(p)) return;
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/^\s*pause\s*$/gim, ''));
}

// Can this server be started as it is on disk?
function hasServerFiles(serverPath) {
  const script = process.platform === 'win32' ? 'run.bat' : 'run.sh';
  return ['server.jar', script].some(f => fs.existsSync(path.join(serverPath, f)));
}

// What a server needs on disk before its first start, by type. Each throws on
// failure. Also runs when server.jar has gone missing.
const SERVER_INSTALLERS = {
  vanilla: async ({ cfg, serverPath, appendLog }) => {
    appendLog(`[MineDash] Downloading Minecraft ${cfg.version} server...\n`);
    await downloadVanilla(cfg.version, path.join(serverPath, 'server.jar'), progressLines(appendLog, `Minecraft ${cfg.version}`));
  },
  paper: async ({ cfg, serverPath, appendLog }) => {
    appendLog(`[MineDash] Downloading Paper ${cfg.version}...\n`);
    await paper.downloadPaper(cfg.version, path.join(serverPath, 'server.jar'), progressLines(appendLog, `Paper ${cfg.version}`));
  },
  fabric: ({ cfg, serverPath, appendLog }) => installFabric(cfg.version, serverPath, appendLog),
  forge: ({ id, cfg, serverPath, appendLog, job }) => installForge(id, cfg, serverPath, appendLog, job),
  neoforge: ({ id, cfg, serverPath, appendLog, job }) => installNeoForge(id, cfg, serverPath, appendLog, job),
};

// Fabric Installer
async function installFabric(version, serverPath, appendLog) {
  appendLog(`[MineDash] Fetching latest Fabric installer for ${version}...\n`);
  const [loaders, installers] = await Promise.all([
    axios.get(`https://meta.fabricmc.net/v2/versions/loader/${version}`, { timeout: 20000 }),
    axios.get('https://meta.fabricmc.net/v2/versions/installer', { timeout: 20000 }),
  ]);
  const loader = (loaders.data || []).find(l => l.loader?.stable) || loaders.data?.[0];
  if (!loader) throw new Error(`Fabric doesn't support Minecraft ${version}`);
  const installer = installers.data.find(i => i.stable) || installers.data[0];
  appendLog(`[MineDash] Downloading Fabric ${loader.loader.version}...\n`);
  await downloadFile(
    `https://meta.fabricmc.net/v2/versions/loader/${version}/${loader.loader.version}/${installer.version}/server/jar`,
    path.join(serverPath, 'server.jar'),
  );
}

// Forge Installer
async function installForge(id, serverConfig, serverPath, appendLog, job) {
  const mcVersion = serverConfig.version;
  appendLog(`[MineDash] Fetching latest Forge installer for ${mcVersion}...\n`);
  const promoRes = await axios.get('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json', { timeout: 20000 });
  const promos = promoRes.data.promos || {};
  const forgeVersion = promos[`${mcVersion}-recommended`] || promos[`${mcVersion}-latest`];
  if (!forgeVersion) throw new Error(`Forge doesn't support Minecraft ${mcVersion}`);

  const fullVersion = `${mcVersion}-${forgeVersion}`;
  appendLog(`[MineDash] Downloading Forge Installer ${fullVersion}...\n`);
  await downloadFile(
    `https://maven.minecraftforge.net/net/minecraftforge/forge/${fullVersion}/forge-${fullVersion}-installer.jar`,
    path.join(serverPath, 'forge-installer.jar'),
  );
  appendLog(`[MineDash] Running Forge Installer... This may take a moment.\n`);
  await runServerInstaller(id, 'forge-installer.jar', serverPath, appendLog, job);

  // Newer Forge (1.17+) creates user_jvm_args.txt — apply RAM settings
  applyServerRamToJvmArgs(serverPath, serverConfig.minRam, serverConfig.maxRam);
  removeBatPause(serverPath);

  // Older Forge (pre-1.17) produces a forge jar directly — rename to server.jar
  if (!fs.existsSync(path.join(serverPath, 'run.bat')) && !fs.existsSync(path.join(serverPath, 'run.sh'))) {
    const forgeJar = fs.readdirSync(serverPath).find(f => f.startsWith('forge-') && f.endsWith('.jar') && !f.includes('installer'));
    if (forgeJar) {
      appendLog(`[MineDash] Renaming ${forgeJar} to server.jar...\n`);
      fs.renameSync(path.join(serverPath, forgeJar), path.join(serverPath, 'server.jar'));
    }
  }
}

// NeoForge Installer
async function installNeoForge(id, serverConfig, serverPath, appendLog, job) {
  appendLog(`[MineDash] Fetching latest NeoForge installer for ${serverConfig.version}...\n`);
  // MC 1.21.1 -> prefix "21.1.", MC 26.3 -> "26.3.0.", MC 26.1.1 -> "26.1.1."
  const nfPrefix = mcv.mcToNeoforgePrefix(serverConfig.version);
  if (!nfPrefix) throw new Error(`NeoForge doesn't support Minecraft ${serverConfig.version}`);
  const metaRes = await axios.get('https://maven.neoforged.net/api/maven/details/releases/net/neoforged/neoforge', { family: 4, timeout: 60000 });
  const targetVersion = mcv.newestNeoforgeBuild(
    (metaRes.data.files || []).filter(f => f.type === 'DIRECTORY').map(f => f.name), nfPrefix);
  if (!targetVersion) throw new Error(`No NeoForge build for Minecraft ${serverConfig.version}`);

  appendLog(`[MineDash] Downloading NeoForge Installer ${targetVersion}...\n`);
  await downloadFile(
    `https://maven.neoforged.net/releases/net/neoforged/neoforge/${targetVersion}/neoforge-${targetVersion}-installer.jar`,
    path.join(serverPath, 'neoforge-installer.jar'),
  );
  appendLog(`[MineDash] Running NeoForge Installer... This may take a moment.\n`);
  await runServerInstaller(id, 'neoforge-installer.jar', serverPath, appendLog, job);
  applyServerRamToJvmArgs(serverPath, serverConfig.minRam, serverConfig.maxRam);
  removeBatPause(serverPath);
}

// ======== Version API ========
async function fetchVersionsForType(type, opts = {}) {
  const { includeSnapshots = false } = opts;
  const cacheKey = type === 'vanilla' && includeSnapshots ? 'vanilla-all' : type;
  const cached = versionCache[cacheKey];
  if (cached && (Date.now() - cached.timestamp < VERSION_CACHE_TTL)) {
    return cached.data;
  }

  let versions = [];
  try {
    if (type === 'vanilla') {
      const res = await axios.get('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', { timeout: 20000 });
      // Manifest is already newest-first. Optionally include snapshots/old beta+alpha.
      versions = res.data.versions
        .filter(v => includeSnapshots ? true : v.type === 'release')
        .map(v => v.id);
    } else if (type === 'paper') {
      versions = await paper.paperVersions();
    } else if (type === 'fabric') {
      const res = await axios.get('https://meta.fabricmc.net/v2/versions/game', { timeout: 20000 });
      // Stable releases only — both 1.x and the yearly 26.x numbering.
      versions = res.data
        .filter(v => v.stable && mcv.isReleaseVersion(v.version))
        .map(v => v.version);
    } else if (type === 'forge') {
      const res = await axios.get('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json', { timeout: 20000 });
      const promos = res.data.promos || {};
      const versionSet = new Set();
      for (const key of Object.keys(promos)) {
        const mcVer = key.split('-')[0];
        // Only include proper MC release versions (1.x.y or 26.x.y)
        if (mcv.isReleaseVersion(mcVer)) {
          versionSet.add(mcVer);
        }
      }
      versions = Array.from(versionSet).sort(mcv.compareVersionsDesc);
    } else if (type === 'neoforge') {
      // maven.neoforged.net publishes AAAA records, but its IPv6 endpoints time out
      // from many residential networks. Force IPv4 so the request doesn't hang.
      const res = await axios.get('https://maven.neoforged.net/api/maven/details/releases/net/neoforged/neoforge', { family: 4, timeout: 60000 });
      const files = res.data.files || [];
      const versionSet = new Set();
      for (const f of files) {
        if (f.type === 'DIRECTORY') {
          // 21.1.77 → MC 1.21.1; 26.3.0.103 → MC 26.3 (see mc-version.js)
          const mcVer = mcv.neoforgeToMc(f.name);
          if (mcVer) versionSet.add(mcVer);
        }
      }
      versions = Array.from(versionSet).sort(mcv.compareVersionsDesc);
    }
  } catch (err) {
    console.error(`Failed to fetch versions for ${type}:`, err.message);
    // Re-throw so the route returns a visible 500 instead of silently serving []
    // and (more importantly) so we don't cache the empty result for 10 minutes.
    throw err;
  }

  // Don't cache empty results — a transient API failure would lock us into an
  // empty list for the full TTL even after the upstream recovers.
  if (versions.length > 0) {
    versionCache[cacheKey] = { data: versions, timestamp: Date.now() };
  }
  return versions;
}

app.get('/api/versions/:type', async (req, res) => {
  const { type } = req.params;
  const validTypes = ['vanilla', 'paper', 'forge', 'fabric', 'neoforge'];
  if (!validTypes.includes(type)) {
    return res.status(400).json({ error: 'Invalid server type' });
  }
  try {
    const includeSnapshots = req.query.includeSnapshots === '1' || req.query.includeSnapshots === 'true';
    const versions = await fetchVersionsForType(type, { includeSnapshots });
    res.json(versions);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch versions' });
  }
});

// API Routes
app.get('/api/servers', async (req, res) => {
  const servers = await getServers();
  const mapped = servers.map(s => ({
    ...s,
    status: activeProcesses[s.id] ? 'online' : 'offline'
  }));
  res.json(mapped);
});

const nameKey = (name) => String(name).trim().toLowerCase();
const newServerId = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 40) + '-' + Date.now();
function assertNameFree(servers, name, exceptId = null) {
  if (servers.some(s => s.id !== exceptId && nameKey(s.name) === nameKey(name))) {
    throw httpError(400, `A server named "${name}" already exists.`);
  }
}

app.post('/api/servers', async (req, res) => {
  const { version, type, minRam, maxRam, autoRestart, autoBackup, backupIntervalHours, keepLastNBackups } = req.body || {};
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (!version || typeof version !== 'string') return res.status(400).json({ error: 'Pick a Minecraft version' });
  if (!Object.hasOwn(SERVER_INSTALLERS, type)) return res.status(400).json({ error: 'Invalid server type' });
  assertNameFree(await getServers(), name);

  const id = newServerId(name);
  const serverPath = path.join(INSTANCES_DIR, id);
  try {
    await fs.ensureDir(path.join(serverPath, 'mods'));
    await fs.ensureDir(path.join(serverPath, 'config'));

    // Auto accept EULA and disable online mode
    await fs.writeFile(path.join(serverPath, 'eula.txt'), 'eula=true\n');
    await fs.writeFile(
      path.join(serverPath, 'server.properties'),
      'online-mode=false\nenforce-secure-profile=false\n'
    );

    // The server itself is installed on the first start (SERVER_INSTALLERS),
    // with progress in the console — on a slow connection, downloading it here
    // left the Create dialog spinning for minutes with nothing to show.
    if (type === 'paper') await fs.ensureDir(path.join(serverPath, 'plugins'));

    const newServer = {
      id,
      name,
      version,
      type,
      minRam: minRam || '2G',
      maxRam: maxRam || '4G',
      autoRestart: autoRestart || false,
      autoBackup: autoBackup || false,
      backupIntervalHours: backupIntervalHours ? Number(backupIntervalHours) : 6,
      // 0 means "keep all" — `|| 5` turned that choice into "keep 5".
      keepLastNBackups: keepLastNBackups != null && keepLastNBackups !== '' ? Number(keepLastNBackups) : 5,
      status: 'offline'
    };
    await updateServers((servers) => { assertNameFree(servers, name); servers.push(newServer); });
    io.emit('server_created', newServer);
    res.json(newServer);
  } catch (err) {
    await fs.remove(serverPath).catch(() => {});
    throw err;
  }
});

// ─── Modpack import (.mrpack) ────────────────────────────────────────────────
// Reusable multer instance scoped to mrpack uploads (16 MB max — index + small overrides).
const mrpackUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 64 * 1024 * 1024 }, // 64MB for fat modpacks-with-configs
});

function detectModpackType(deps = {}) {
  if (deps['neoforge']) return { type: 'neoforge', loaderVersion: deps['neoforge'] };
  if (deps['forge']) return { type: 'forge', loaderVersion: deps['forge'] };
  if (deps['fabric-loader']) return { type: 'fabric', loaderVersion: deps['fabric-loader'] };
  if (deps['quilt-loader']) return null; // Unsupported — caller decides what to do
  return null;
}

// Known client-only mod filename patterns. We use these to skip mods that
// would crash a dedicated server during `.mrpack` import. Patterns match the
// *start* of the filename (case-insensitive) followed by a non-alphanumeric
// boundary, so e.g. `oculus-1.7.0.jar` matches but `oculus-server-extras.jar`
// (hypothetical, doesn't exist) wouldn't be a false negative because we still
// catch the underscore/dot/dash boundary.
//
// This list isn't exhaustive — it covers the well-known offenders that show
// up in 90% of "modpack server crash" reports. Pure-rendering / pure-UI mods
// are the safest bets; mods with optional server-side functionality (JEI,
// JourneyMap, etc.) are intentionally NOT in here because some packs legit
// want them on the server side.
const CLIENT_ONLY_MOD_PATTERNS = [
  // Shaders / OpenGL rendering — load native client libs, no server use
  /^(oculus|iris)([-_.]|$)/i,
  /^(optifine|optifabric)([-_.]|$)/i,
  /^(sodium|rubidium|embeddium|magnesium|indium|nvidium)([-_.]|$)/i,
  /^reese[s']?[-_]sodium/i,
  /^sodium[-_]?(extra|extras|options)/i,
  /^iris[-_]flywheel/i,
  /^embeddium[-_]?(plus|extras|options)/i,
  /^oculus[-_]?(flywheel|extras)/i,
  /^immediatelyfast/i,
  /^entity[-_]?model[-_]?features/i,
  /^entity[-_]?texture[-_]?features/i,
  /^etf([-_.]|$)/i,
  /^emf([-_.]|$)/i,
  /^cull[-_]?less[-_]?leaves/i,
  /^cull[-_]?leaves/i,
  // Pure visual / UI / animation
  /^(modmenu|mod[-_]menu)([-_.]|$)/i,
  /^continuity([-_.]|$)/i,
  /^animatica([-_.]|$)/i,
  /^lambdabettergrass/i,
  /^lambdynamiclights/i,
  /^(distant[-_]?horizons|distanthorizons)([-_.]|$)/i,
  /^3dskinlayers/i,
  /^skin[-_]?layers/i,
  /^waveycapes/i,
  /^chat[-_]?heads/i,
  /^particle[-_]?rain/i,
  /^physics[-_]?mod/i,
  /^visuality([-_.]|$)/i,
  /^entity[-_]?culling/i,
  /^better[-_]?clouds/i,
  /^betterf3/i,
  /^bobby([-_.]|$)/i,
  /^borderless[-_]?mining/i,
  /^citresewn/i,
  /^particular([-_.]|$)/i,
  /^better[-_]?ping[-_]?display/i,
  /^better[-_]?mounthud/i,
  /^better[-_]?statistics[-_]?screen/i,
  /^better[-_]?recipe[-_]?book/i,
  /^better[-_]?title[-_]?screen/i,
  /^better[-_]?taskbar/i,
  /^puzzle([-_.]|$)/i,             // Puzzle (Sodium options UI) — distinct from puzzles-lib
  /^legendary[-_]?tooltips/i,
  /^item[-_]?borders/i,
  /^enchant[-_]?descriptions/i,
  /^idwtialsimmoedm/i,             // "I Don't Want To Indicate A Long..." inventory mod
  // Inventory/UI overlays
  /^inventory[-_]?profiles[-_]?next/i,
  /^invmove([-_.]|$)/i,
  /^controlling([-_.]|$)/i,
  /^zoomify([-_.]|$)/i,
  /^logical[-_]?zoom/i,
  /^ok[-_]?zoomer/i,
  /^smooth[-_]?swapping/i,
  /^enhanced[-_]?visuals/i,
  /^item[-_]?physic/i,
  /^itemphysiclite/i,
  /^drippy[-_]?loading[-_]?screen/i,
  /^drippyloadingscreen/i,
  /^loading[-_]?screen[-_]?tips/i,
  /^forgeconfigscreens/i,
  /^forge[-_]?config[-_]?screen/i,   // Forge Config Screen — pure client UI
  /^configured([-_.]|$)/i,           // Configured (UI for mod configs, client)
  /^colorwheel/i,                    // ColorWheel — FancyMenu colour picker (client UI)
  /^color[-_]?wheel/i,
  /^fancymenu/i,
  /^konkrete/i,                      // FancyMenu core dep, pure client UI lib
  /^optigui/i,
  /^smoothboot/i,
  /^smoothchunk/i,
  /^itemzoom/i,
  /^auudio/i,
  /^sound[-_]?physics[-_]?remastered/i,
  /^presence[-_]?footsteps/i,
  /^dynamic[-_]?surroundings/i,
  /^ambient[-_]?sounds/i,
  /^ambientsounds/i,
  /^not[-_]?enough[-_]?animations/i,
  /^not[-_]?enough[-_]?recipebook/i,
  /^enhanced[-_]?block[-_]?entities/i,
  /^better[-_]?animations[-_]?collection/i,
  // Maps / minimaps — Xaero's render in-client only; the server has no use for them
  /^xaeros?[-_]?(world)?map/i,
  /^xaeros?[-_]?minimap/i,
  /^xaero[-_]?map[-_]?plus/i,
  /^journeymap([-_.]|$)/i,
  // Skins / chat / input
  /^customskinloader/i,
  /^je[-_]?characters/i,
  /^jei[-_]?characters/i,
  /^better[-_]?compatibility[-_]?checker/i,
  /^chatpatches/i,
  /^chat[-_]?patches/i,
  /^skin[-_]?customization/i,
  /^skin[-_]?overlays/i,
  // First-person / camera
  /^firstperson([-_.]|$)/i,
  /^first[-_]?person[-_]?model/i,
  /^better[-_]?third[-_]?person/i,
  /^camera[-_]?utils/i,
  /^free[-_]?cam/i,
  /^freecam/i,
  /^replaymod/i,
  /^replay[-_]?mod/i,
  // Item / inventory display (pure client overlays)
  /^just[-_]?enough[-_]?profession[-_]?desc/i,
  /^just[-_]?enough[-_]?effect[-_]?desc/i,
  /^waila[-_]?harvestability/i,
];

function isClientOnlyModFilename(name) {
  if (!name) return false;
  // Strip any number of leading bracketed tags (`[Embeddium]`, `[Xaero's]`,
  // `[????]` from localized packs, etc.) plus surrounding whitespace before
  // matching, since our patterns are start-anchored. Without this, a jar
  // named "[??] sodiumextras-1.0.7.jar" sneaks past the deny-list and
  // crashes the dedicated server.
  let cleaned = name;
  while (true) {
    const stripped = cleaned.replace(/^\s*\[[^\]]*\]\s*/, '');
    if (stripped === cleaned) break;
    cleaned = stripped;
  }
  return CLIENT_ONLY_MOD_PATTERNS.some(re => re.test(cleaned));
}

// Per-server stash of mods we filtered out as client-only during modpack
// import. The launcher's syncClientMods reads from here so the user's client
// instance ends up with the FULL modpack (server mods + the client-side bits
// we kept out of the server) when they hit Play.
function clientModsStashDir(serverDir) {
  return path.join(serverDir, '.minedash-client-mods');
}

// Jars in mods/ that another installed mod declares as a mandatory dependency.
// NOTHING may strip these: Forge/NeoForge and Fabric validate mandatory deps on
// a dedicated server, so removing one turns "a client mod is in my mods folder"
// into "the server won't boot at all". Modrinth marking a mod server_side:
// unsupported does not exempt it — Athena, Fusion and friends are flagged that
// way and are still hard deps of the server mods that ship alongside them.
function protectedModFilesSafe(modsDir, loader) {
  try {
    return modDeps.protectedModFiles(modsDir, loader);
  } catch (e) {
    console.warn('[mod-deps] dependency scan failed, keeping every mod:', e.message);
    // Fail safe: an unreadable mods folder must never widen what we delete.
    try { return new Set(fs.readdirSync(modsDir)); } catch (_) { return new Set(); }
  }
}

// Pull back any jar we stashed as "client-only" that the installed server mods
// actually require. Runs after a modpack install and before every start, so a
// pack imported by an older build self-heals on the next launch.
// Synchronous on purpose — startProcess must not yield before spawning.
// Returns the list of restored filenames.
function restoreRequiredStashedMods(serverPath, loader) {
  const modsDir = path.join(serverPath, 'mods');
  const stashDir = clientModsStashDir(serverPath);
  if (!fs.existsSync(modsDir) || !fs.existsSync(stashDir)) return [];

  const restored = [];
  // Re-scan after each restore: a restored library can itself pull in another
  // stashed dependency, so loop until the missing set stops shrinking.
  for (let pass = 0; pass < 5; pass++) {
    let missing;
    try { missing = modDeps.missingModIds(modsDir, loader); } catch (_) { break; }
    if (!missing.length) break;
    const wanted = new Set(missing.map(m => m.id));

    let stashed = [];
    try { stashed = fs.readdirSync(stashDir).filter(f => /\.jar$/i.test(f)); } catch (_) { break; }

    let movedThisPass = 0;
    for (const f of stashed) {
      let info;
      try { info = modDeps.readJarModInfo(path.join(stashDir, f), loader); } catch (_) { continue; }
      if (!info.ids.some(id => wanted.has(id))) continue;
      try {
        fs.moveSync(path.join(stashDir, f), path.join(modsDir, f), { overwrite: true });
        restored.push(f);
        movedThisPass++;
      } catch (e) {
        console.warn(`[mod-deps] couldn't restore required mod ${f}:`, e.message);
      }
    }
    if (!movedThisPass) break;
  }
  return restored;
}

// Try every mirror in `urls[]` and save to <serverDir>/.minedash-client-mods/<basename>.
// Swallows errors — a missing client-only mod isn't fatal to a server import.
async function stashClientModFromUrls(serverDir, relPath, urls) {
  try {
    const base = path.basename(String(relPath || '').replace(/\\/g, '/'));
    if (!base || !/\.jar$/i.test(base)) return false;
    const dest = path.join(clientModsStashDir(serverDir), base);
    await fs.ensureDir(path.dirname(dest));
    await downloadFromAny(urls, dest);
    return true;
  } catch (e) {
    console.warn('[client-mods stash] failed to download', relPath, '-', e.message);
    return false;
  }
}

// Stash a client-only mod jar that lived inside overrides/ in the .mrpack
// (raw zip entry, no remote URL to fetch).
async function stashClientModFromZipEntry(serverDir, entry, relPath) {
  try {
    const base = path.basename(String(relPath || '').replace(/\\/g, '/'));
    if (!base || !/\.jar$/i.test(base)) return false;
    const dest = path.join(clientModsStashDir(serverDir), base);
    await fs.ensureDir(path.dirname(dest));
    await fs.writeFile(dest, entry.getData());
    return true;
  } catch (e) {
    console.warn('[client-mods stash] failed to extract', relPath, '-', e.message);
    return false;
  }
}

// Reject paths that try to escape the server directory.
function safeJoin(base, rel) {
  const normalized = path.normalize(rel).replace(/^([\\/]+)/, '');
  const joined = path.join(base, normalized);
  const resolved = path.resolve(joined);
  if (!resolved.startsWith(path.resolve(base) + path.sep) && resolved !== path.resolve(base)) {
    throw new Error(`Refusing unsafe path: ${rel}`);
  }
  return resolved;
}

// Reject a single path segment that could escape its directory before it reaches
// path.join. Route params like :modName / :backupName / :filename are decoded by
// Express, so a crafted value such as ".." or "..%2f..%2fservers.json" arrives as
// a literal traversal string — and since these segments are joined straight onto
// a base dir, "DELETE /.../mods/.." would resolve to the instance dir itself and
// fs.remove the whole server. The filenames MineDash actually uses (mod jars,
// backup zips, datapacks) never contain separators, "." or "..", so this only
// ever blocks malformed/crafted requests. Defense-in-depth alongside the
// loopback-only bind: a route should not depend on the listener address for its
// path safety. Returns true when the segment is unsafe.
function isUnsafeSegment(name) {
  return typeof name !== 'string' || name === '' || name === '.' || name === '..'
    || /[\\/\0]/.test(name);
}

// Try downloads[0]; on failure fall through to the rest. Each URL gets a few
// attempts before we move on — Modrinth usually lists only one CDN URL, so
// without per-URL retries a single transient blip mid-stream (very likely on
// the big main-mod jar) drops a needed mod from the install and the user sees
// it "removed". A definitive 4xx won't fix itself, so those skip straight to
// the next mirror.
async function downloadFromAny(urls, destPath) {
  const errors = [];
  const MAX_ATTEMPTS = 3;
  for (const url of urls) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        await downloadFile(url, destPath, { headers: MODRINTH_HEADERS });
        return;
      } catch (e) {
        const status = e.status;
        const code = status ? `HTTP ${status}` : e.code || e.message || 'ERR';
        errors.push(`${code} from ${new URL(url).host}`);
        await fs.remove(destPath).catch(() => {});
        if (status && status >= 400 && status < 500) break; // gone/forbidden — try next mirror
        if (attempt < MAX_ATTEMPTS) await new Promise(r => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw new Error(errors.join('; ') || 'no download URLs');
}

// Sessions the user cancelled mid-create via the streaming from-modpack-url
// route. installModpackAsServer polls this (through isCancelled) at checkpoints.
const cancelledServerCreates = new Set();

// Core modpack → new-server installer. Parses an in-memory .mrpack, validates
// it, creates the instance, downloads mods + overrides (honouring the user's
// client-mod filter), and persists the new server. When `sessionId` is set it
// streams status/progress/done over emitServerModpack so the UI shows a real
// fill bar; `isCancelled()` is polled at checkpoints so a Stop tears down the
// half-built instance. Returns { server, summary }, or null if cancelled.
// Throws Error (with optional .status) for client-facing validation failures.
async function installModpackAsServer({ buffer, name, ramGB, sessionId = null, isCancelled = () => false }) {
  const emit = (event, data = {}) => { if (sessionId) emitServerModpack(sessionId, event, data); };
  const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; return e; };

  let zip;
  try { zip = new AdmZip(buffer); }
  catch { throw fail('Uploaded file is not a valid .mrpack (zip)'); }
  const indexEntry = zip.getEntry('modrinth.index.json');
  if (!indexEntry) throw fail('modrinth.index.json missing — not a valid Modrinth modpack');

  let index;
  try { index = JSON.parse(indexEntry.getData().toString('utf8')); }
  catch { throw fail('Could not parse modrinth.index.json'); }

  const mcVersion = index.dependencies && index.dependencies.minecraft;
  if (!mcVersion) throw fail('Modpack does not declare a Minecraft version');

  const detected = detectModpackType(index.dependencies);
  if (!detected) {
    throw fail(index.dependencies && index.dependencies['quilt-loader']
      ? 'Quilt modpacks are not supported yet — only Fabric, Forge, and NeoForge.'
      : 'Unsupported modpack: no recognized loader in dependencies.');
  }

  const finalName = (name && name.trim()) || index.name || `Modpack ${Date.now()}`;
  assertNameFree(await getServers(), finalName);

  const id = newServerId(finalName);
  const serverPath = path.join(INSTANCES_DIR, id);
  try {
    await fs.ensureDir(serverPath);
    await fs.ensureDir(path.join(serverPath, 'mods'));
    await fs.ensureDir(path.join(serverPath, 'config'));
    await fs.writeFile(path.join(serverPath, 'eula.txt'), 'eula=true\n');
    await fs.writeFile(path.join(serverPath, 'server.properties'), 'online-mode=false\nenforce-secure-profile=false\n');

    // Whether to apply the heuristic client-only mod filter. User-toggleable in
    // Settings → General. Default on (matches historical behavior); turning it
    // off installs every server-runnable mod the pack ships, which is the escape
    // hatch for packs whose required mods were being wrongly stripped.
    let removeClientMods = true;
    try { removeClientMods = (await launcher.readSettings()).removeClientMods !== false; } catch {}

    // Download declared files. Two layers decide what lands on the server:
    //   1. env.server === 'unsupported' → always skipped (the server can't run
    //      it). Never toggleable.
    //   2. A filename deny-list (isClientOnlyModFilename) catches pure client
    //      mods (Oculus, Iris, Sodium, Rubidium…) that packs ship with missing
    //      or wrong env metadata. This layer is user-toggleable (removeClientMods)
    //      and also runs over `overrides/mods/` in the extractor below.
    // We deliberately DON'T strip mods just because env says client:required /
    // server:optional — the server can run those, and stripping them silently
    // dropped required mods from big packs (Pixelmon/Cobblemon server-optional
    // deps), which is the bug this filter caused.
    const files = Array.isArray(index.files) ? index.files : [];
    const skippedClient = [];
    // Stash client-only files (with download URLs) so syncClientMods can later
    // push them into the user's client profile when they hit Play.
    const clientOnlyFiles = [];
    const downloadable = files.filter(f => {
      if (!f || !Array.isArray(f.downloads) || f.downloads.length === 0) return false;
      const env = f.env || {};
      // A mod the server literally cannot run. This is NOT toggleable — it would
      // crash the server. Stash it (if the client needs it) for the launcher.
      if (env.server === 'unsupported') {
        // Stash it unconditionally: the launcher may want it for the client,
        // and — more importantly — the post-install reconciliation pass pulls
        // it back into mods/ if a server mod turns out to hard-require it.
        // Modrinth flags plenty of mandatory libraries (Athena, Fusion, Simply
        // Tooltips…) as server:unsupported, and a NeoForge server won't boot
        // when a declared dependency is absent.
        clientOnlyFiles.push(f);
        return false;
      }
      // Heuristic client-only removal — user-toggleable (Settings → General).
      // We deliberately do NOT strip mods just because env says client:required
      // / server:optional — the server CAN run those, and stripping them is what
      // silently broke large packs like Pixelmon/Cobblemon (their server-optional
      // dependencies vanished). We only drop mods the pack NAMES like known
      // client mods (Sodium, Iris, minimaps…), catching packs that lie about env.
      if (removeClientMods) {
        const rel = String(f.path || '').replace(/\\/g, '/');
        if (rel.startsWith('mods/') && isClientOnlyModFilename(path.basename(rel))) {
          skippedClient.push(f.path);
          clientOnlyFiles.push(f);
          return false;
        }
      }
      return true;
    });

    // Pre-collect override entries (overrides/ + server-overrides/) so the
    // progress total reflects every file we'll actually write.
    const overrideEntries = [];
    for (const root of ['overrides', 'server-overrides']) {
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        if (!entry.entryName.startsWith(root + '/')) continue;
        const rel = entry.entryName.slice(root.length + 1);
        if (!rel) continue;
        overrideEntries.push({ entry, rel });
      }
    }

    const total = downloadable.length + overrideEntries.length;
    let done = 0;
    const tick = () => { done++; emit('progress', { task: done, total }); };
    emit('status', { message: 'Downloading mods…' });
    emit('progress', { task: 0, total });

    let downloaded = 0;
    let failed = [];
    // Modrinth lists multiple mirrors in downloads[] — try all of them before giving up.
    for (const f of downloadable) {
      if (isCancelled()) { await fs.remove(serverPath).catch(() => {}); return null; }
      try {
        await downloadFromAny(f.downloads, safeJoin(serverPath, f.path));
        downloaded++;
      } catch (e) {
        failed.push({ path: f.path, error: e.message });
      }
      tick();
    }

    // Stash client-only mods so the launcher can later push the full modpack
    // (server + client bits) into the user's client profile.
    let clientStashed = 0;
    for (const f of clientOnlyFiles) {
      if (await stashClientModFromUrls(serverPath, f.path, f.downloads)) clientStashed++;
    }

    // Extract overrides/ (and server-overrides/) into the server directory.
    // We deliberately ignore client-overrides/. Inside overrides/mods/ we
    // also run the filename deny-list because that's where most "Oculus is
    // crashing my server" reports come from — pack authors drop Oculus.jar
    // into overrides/mods/ and the dedicated server explodes the moment it
    // tries to load it. Those filtered jars get stashed for the client.
    if (overrideEntries.length) emit('status', { message: 'Extracting overrides…' });
    for (const { entry, rel } of overrideEntries) {
      const relNorm = rel.replace(/\\/g, '/');
      if (removeClientMods && relNorm.startsWith('mods/') && isClientOnlyModFilename(path.basename(relNorm))) {
        skippedClient.push(entry.entryName);
        if (await stashClientModFromZipEntry(serverPath, entry, relNorm)) clientStashed++;
        tick();
        continue;
      }
      try {
        const dest = safeJoin(serverPath, rel);
        await fs.ensureDir(path.dirname(dest));
        await fs.writeFile(dest, entry.getData());
      } catch (e) {
        failed.push({ path: entry.entryName, error: e.message });
      }
      tick();
    }

    // Also extract client-overrides/mods/ jars to the stash so the launcher
    // gets configs/mods the pack author meant only for the client side.
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      if (!entry.entryName.startsWith('client-overrides/')) continue;
      const rel = entry.entryName.slice('client-overrides/'.length);
      const relNorm = rel.replace(/\\/g, '/');
      if (!relNorm.startsWith('mods/')) continue;
      if (await stashClientModFromZipEntry(serverPath, entry, relNorm)) clientStashed++;
    }

    // Final cancel checkpoint before we persist anything. If the user clicked
    // Stop while mods were downloading, tear down the half-built instance and
    // never save it — otherwise it would surface in the Servers tab with all
    // its mods despite being cancelled.
    if (isCancelled()) { await fs.remove(serverPath).catch(() => {}); return null; }

    // Put back anything the client-only filters removed that the pack's server
    // mods actually declare as a mandatory dependency. Without this a pack like
    // Slime Adventures installs "successfully" and then dies on first start with
    // "Missing or unsupported mandatory dependencies: athena, fusion, ...".
    emit('status', { message: 'Checking mod dependencies…' });
    const restoredRequired = restoreRequiredStashedMods(serverPath, detected.type);

    emit('status', { message: 'Creating server…' });
    const newServer = {
      id,
      name: finalName,
      version: mcVersion,
      type: detected.type,
      minRam: `${ramGB}G`,
      maxRam: `${ramGB}G`,
      autoRestart: false,
      autoBackup: false,
      backupIntervalHours: 6,
      keepLastNBackups: 5,
      status: 'offline',
    };

    await updateServers((servers) => { assertNameFree(servers, finalName); servers.push(newServer); });
    io.emit('server_created', newServer);

    const summary = {
      modpackName: index.name || 'Unknown',
      modpackVersion: index.versionId || '',
      type: detected.type,
      mcVersion,
      loaderVersion: detected.loaderVersion,
      downloaded,
      attempted: downloadable.length,
      // Mods we deliberately skipped because they'd crash a dedicated server
      // (Oculus, Iris, Sodium…) — surfaced so the user sees "we did this for
      // you" rather than wondering why some files didn't show up.
      failed,
      skippedClientOnly: skippedClient.filter(p => !restoredRequired.includes(path.basename(String(p).replace(/\\/g, '/')))),
      // How many of those skipped mods we stashed for client-side install.
      clientModsStashed: clientStashed,
      // Client-flagged mods we put back because a server mod requires them.
      restoredRequired,
    };
    emit('done', { server: newServer, summary });
    return { server: newServer, summary };
  } catch (err) {
    await fs.remove(serverPath).catch(() => {});
    throw err;
  }
}

// Multipart upload path (drag-drop / file picker). Blocking — fine for a local
// .mrpack with no big client-side download. Large remote packs use the
// streaming from-modpack-url route below instead.
app.post('/api/servers/from-modpack', mrpackUpload.single('mrpack'), async (req, res) => {
  // The browser aborts its fetch when the user clicks Stop; the socket closes
  // and we get 'aborted'/'close'. Flip a flag so installModpackAsServer's
  // checkpoints tear down the partial instance instead of saving it.
  let clientGone = false;
  req.on('aborted', () => { clientGone = true; });
  res.on('close', () => { if (!res.writableEnded) clientGone = true; });
  try {
    if (!req.file) return res.status(400).json({ error: 'No .mrpack file uploaded' });
    const userName = (req.body && req.body.name) ? String(req.body.name).trim() : '';
    // RAM (GB) from FormData; default 4 GB. Clamp to a sane range.
    const ramGB = Math.max(1, Math.min(32, parseInt(req.body?.ram, 10) || 4));
    const result = await installModpackAsServer({
      buffer: req.file.buffer, name: userName, ramGB, isCancelled: () => clientGone,
    });
    if (!result) return; // cancelled mid-flight; client already gone
    res.json(result);
  } catch (err) {
    console.error('[MineDash Modpack] Import failed:', err);
    res.status(err.status || 500).json({ error: err.message || 'Failed to import modpack' });
  }
});

// Streaming path for Browse → "Install as server". Returns a sessionId
// immediately, then downloads the .mrpack AND every mod SERVER-SIDE while
// emitting real progress over modpack_install_<sessionId>. This replaces the
// old flow where the browser downloaded a 400 MB+ pack itself and held one
// blocking request open through the whole server-side install — which failed
// with "Failed to fetch" on big packs (Pixelmon/Cobblemon) and could only show
// a fake indeterminate bar.
app.post('/api/servers/from-modpack-url', async (req, res) => {
  const { url, name, ram } = req.body || {};
  if (!url || typeof url !== 'string') return res.status(400).json({ error: 'url is required' });
  const ramGB = Math.max(1, Math.min(32, parseInt(ram, 10) || 4));
  const sessionId = crypto.randomUUID();
  res.json({ sessionId });

  (async () => {
    const isCancelled = () => cancelledServerCreates.has(sessionId);
    try {
      emitServerModpack(sessionId, 'status', { message: 'Downloading modpack…' });
      const response = await fetch(url, { headers: MODRINTH_HEADERS });
      if (!response.ok) throw new Error(`Modpack download failed (${response.status})`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (isCancelled()) { emitServerModpack(sessionId, 'cancelled', {}); return; }
      // installModpackAsServer emits its own 'done' on success.
      const result = await installModpackAsServer({ buffer, name, ramGB, sessionId, isCancelled });
      if (!result) emitServerModpack(sessionId, 'cancelled', {});
    } catch (err) {
      console.error('[MineDash Modpack] Streaming create failed:', err);
      emitServerModpack(sessionId, 'error', { message: err.message || 'Failed to create server from modpack' });
    } finally {
      cancelledServerCreates.delete(sessionId);
    }
  })();
});

// Cancel an in-flight streaming "install as server".
app.delete('/api/servers/from-modpack-url/:sessionId', (req, res) => {
  cancelledServerCreates.add(req.params.sessionId);
  res.json({ success: true });
});

// ─── Clone an existing server ────────────────────────────────────────────────
app.post('/api/servers/:id/clone', async (req, res) => {
  const { id } = req.params;
  const cleanName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!cleanName) return res.status(400).json({ error: 'New name is required' });

  const servers = await getServers();
  const source = servers.find(s => s.id === id);
  if (!source) return res.status(404).json({ error: 'Source server not found' });
  assertNameFree(servers, cleanName);
  // Refuse to clone a running server — JVM holds file locks on world data
  if (serverIsRunning(id)) {
    return res.status(409).json({ error: 'Stop the source server before cloning to avoid corrupted world data.' });
  }
  const newId = newServerId(cleanName);
  const srcDir = path.join(INSTANCES_DIR, id);
  const dstDir = path.join(INSTANCES_DIR, newId);
  if (!await fs.pathExists(srcDir)) return res.status(404).json({ error: 'Source server files not found' });

  busyServers.set(id, 'being cloned');
  try {
    // Copy instance dir, skipping transient/runtime files that would just bloat the clone.
    const skip = new Set(['logs', 'crash-reports', '.minedash-update-cache']);
    await fs.copy(srcDir, dstDir, {
      filter: (src) => {
        const rel = path.relative(srcDir, src);
        return !rel || (!skip.has(rel.split(path.sep)[0]) && path.basename(rel) !== 'session.lock');
      },
    });

    const newServer = {
      ...source,
      id: newId,
      name: cleanName,
      status: 'offline',
      customUrl: '', // don't inherit — would collide with the source
      pinnedBackups: [], // pins are per-instance, fresh start
      // Re-id scheduled tasks so fire-tracking doesn't conflate with the source
      scheduledTasks: (source.scheduledTasks || []).map(t => ({
        ...t,
        id: 'task-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      })),
    };
    // Two servers can't share a map port.
    if (source.bluemapEnabled && source.bluemapPort) {
      newServer.bluemapPort = await pickBlueMapPort(servers, newId);
      await writeBlueMapConfig(dstDir, source.type, newServer.bluemapPort);
    }
    await updateServers((list) => { assertNameFree(list, cleanName); list.push(newServer); });
    io.emit('server_created', newServer);
    res.json(newServer);
  } catch (err) {
    await fs.remove(dstDir).catch(() => {});
    throw err;
  } finally {
    busyServers.delete(id);
  }
});

// ─── Console-based dependency auto-installer ─────────────────────────────────

// Dep-crash detection + missing-mod parsing — now shared with the launcher
// worker so both server and client crash recovery use the same regexes.
const { stripMcCodes, parseMissingModIds, hasDependencyCrash } = require('./dep-crash');

// The validated mod-ID -> Modrinth project resolver lives in modrinth-resolve.js
// (shared with the launcher's crash auto-fix). Read its header before touching
// it: a mod ID is not a Modrinth slug.
const modrinthResolve = require('./modrinth-resolve');
const crashFix = require('./crash-fix');

// Forge/NeoForge servers start through run.bat/run.sh, which read the heap from
// user_jvm_args.txt (written once at install) — so a RAM change has to land
// there too. Replaces any -Xms/-Xmx lines, keeps everything else.
function applyServerRamToJvmArgs(serverPath, minRam, maxRam) {
  const argsPath = path.join(serverPath, 'user_jvm_args.txt');
  try {
    if (!fs.existsSync(argsPath)) return;
    const kept = fs.readFileSync(argsPath, 'utf8').split(/\r?\n/).filter(l => !/^\s*-Xm[sx]\S*\s*$/.test(l));
    while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
    fs.writeFileSync(argsPath, `${kept.join('\n')}\n-Xms${minRam}\n-Xmx${maxRam}\n`);
  } catch (_) { /* best effort — the next install rewrites it anyway */ }
}
const { pickBestModrinthVersion } = modrinthResolve;
// MODRINTH_API / MODRINTH_HEADERS are declared further down; read at call time.
const findModrinthCandidates = (modId, loader, gameVersion) =>
  modrinthResolve.findModrinthCandidates(modId, loader, gameVersion, { api: MODRINTH_API, headers: MODRINTH_HEADERS });

// Search Modrinth for a mod by its in-game mod ID and install the best compatible version.
async function findAndInstallMissingDeps(missingModIds, serverConfig, serverPath, appendLog) {
  const modsPath = path.join(serverPath, 'mods');
  await fs.ensureDir(modsPath);
  const meta = await readModMetadata(modsPath);

  const loaderMap = { forge: 'forge', neoforge: 'neoforge', fabric: 'fabric', quilt: 'quilt' };
  const loader = loaderMap[serverConfig.type] || '';
  const gameVersion = serverConfig.version;
  const installed = [];

  // 'fabric' as a dependency means Fabric API (a real mod), not the Fabric loader — remap to its Modrinth slug
  const MOD_ID_REMAP = { fabric: 'fabric-api' };

  for (const modId of missingModIds) {
    const lookupId = MOD_ID_REMAP[modId] || modId;

    // Already satisfied? Ask the jars themselves rather than guessing from
    // filenames — the old substring test matched 'fusion' against 'confusion.jar'
    // and skipped a mod that was genuinely missing.
    let providedIds = new Set();
    try { providedIds = modDeps.scanModsDir(modsPath, loader).provided; } catch (_) {}
    if (providedIds.has(modId) || providedIds.has(lookupId)) continue;

    appendLog(`[MineDash] Searching Modrinth for missing mod '${lookupId}'...\n`);

    try {
      const candidates = await findModrinthCandidates(lookupId, loader, gameVersion);
      if (candidates.length === 0) {
        appendLog(`[MineDash] Could not find '${lookupId}' on Modrinth.\n`);
        continue;
      }

      let success = null;
      for (const { project } of candidates) {
        const vParams = new URLSearchParams();
        if (gameVersion) vParams.set('game_versions', JSON.stringify([gameVersion]));
        if (loader) vParams.set('loaders', JSON.stringify([loader]));
        const vRes = await fetch(`${MODRINTH_API}/project/${project.id}/version?${vParams}`, { headers: MODRINTH_HEADERS });
        if (!vRes.ok) continue;
        const versions = await vRes.json();
        if (!Array.isArray(versions) || versions.length === 0) continue;

        const best = pickBestModrinthVersion(versions);
        if (!best) continue;
        const file = best.files.find(f => f.primary) || best.files[0];
        if (!file) continue;

        const dlRes = await fetch(file.url, { headers: MODRINTH_HEADERS });
        if (!dlRes.ok) continue;

        const destPath = path.join(modsPath, file.filename);
        await fs.writeFile(destPath, Buffer.from(await dlRes.arrayBuffer()));

        // The decisive check: does this jar actually provide the mod ID the
        // server is missing? Two unrelated projects are both called "Fusion";
        // installing the wrong one leaves the server just as broken while
        // reporting success.
        let jarIds = [];
        try { jarIds = modDeps.readJarModInfo(destPath, loader).ids; } catch (_) {}
        if (jarIds.length > 0 && !jarIds.includes(modId) && !jarIds.includes(lookupId)) {
          await fs.remove(destPath).catch(() => {});
          continue;
        }

        meta[file.filename] = {
          iconUrl: project.icon_url || null,
          title: project.title || lookupId,
          projectId: project.id,
        };
        installed.push({ filename: file.filename, title: project.title || lookupId });
        appendLog(`[MineDash] \u2713 Auto-installed: ${project.title || lookupId} (${file.filename})\n`);
        success = { project, best };
        break;
      }

      if (!success) {
        appendLog(`[MineDash] No compatible '${lookupId}' for ${loader || 'this loader'} ${gameVersion || ''} on Modrinth.\n`);
        continue;
      }

      // Recurse into this dep's own required deps
      const subDeps = (success.best.dependencies || [])
        .filter(d => d.dependency_type === 'required' && d.project_id)
        .map(d => d.project_id);
      if (subDeps.length > 0) {
        const sub = await resolveAndInstallDeps(subDeps, gameVersion, loader, modsPath, meta, new Set([success.project.id]));
        installed.push(...sub);
      }
    } catch (err) {
      appendLog(`[MineDash] Error while installing '${modId}': ${err.message}\n`);
    }
  }

  if (installed.length > 0) await writeModMetadata(modsPath, meta);
  return installed;
}

// Track which mod IDs we've already attempted per server so we don't loop forever
const depInstallHistory = {};
// Server IDs currently being deleted — the async exit handler checks this so it
// doesn't auto-install deps into / auto-restart a server whose files are about
// to be wiped, or worse, get re-created mid-deletion.
const deletingServers = new Set();

// Start Server Loop
function startProcess(id, serverConfig, serverPath) {
  const jarPath = path.join(serverPath, 'server.jar');
  const batPath = path.join(serverPath, 'run.bat');
  const shPath = path.join(serverPath, 'run.sh');

  const hasJar = fs.existsSync(jarPath);
  const hasBat = fs.existsSync(batPath);
  const hasSh = fs.existsSync(shPath);

  let mcProcess;

  serverStates[id] = {
    startTime: Date.now(),
    players: []
  };

  // Reconcile the mods folder before the JVM sees it. Vanilla has no mods/.
  //
  // Two halves, in this order:
  //   1. RESTORE — pull back any jar a previous build stashed as "client-only"
  //      that the installed server mods actually declare as a mandatory
  //      dependency. Forge/NeoForge validate those on a dedicated server, so a
  //      wrongly-stashed library (Athena, Fusion, …) means the server refuses
  //      to boot. This is what makes packs imported by older builds self-heal.
  //   2. MOVE OUT — only when the user has left "Remove client-only mods" on
  //      (Settings → General). A mod something else requires is NEVER moved,
  //      whatever Modrinth's server_side flag says, and neither is a mod the
  //      user force-installed on purpose.
  if (serverConfig.type !== 'vanilla') {
    try {
      const modsDir = path.join(serverPath, 'mods');
      if (fs.existsSync(modsDir)) {
        const restored = restoreRequiredStashedMods(serverPath, serverConfig.type);
        if (restored.length) {
          serverLog(id, `[MineDash] Restored ${restored.length} required mod(s) the client-only filter had removed: ${restored.join(', ')}\n`);
        }

        let removeClientMods = true;
        try { removeClientMods = launcher.readSettingsSync().removeClientMods !== false; } catch (_) {}

        if (removeClientMods) {
          const stashDir = clientModsStashDir(serverPath);
          // Cached metadata — may be empty for fresh installs; that's fine,
          // the filename deny-list still applies and the next mods-tab visit
          // populates it for the next start.
          let cachedMeta = {};
          try {
            const metaPath = path.join(modsDir, MOD_META_FILE);
            if (fs.existsSync(metaPath)) {
              cachedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            }
          } catch (_) {}

          const protectedFiles = protectedModFilesSafe(modsDir, serverConfig.type);
          const moved = [];
          const keptRequired = [];
          for (const f of fs.readdirSync(modsDir)) {
            if (!f.endsWith('.jar')) continue;
            const baseKey = f.replace(/\.disabled$/, '');
            const m = cachedMeta[baseKey] || {};
            // The user ticked "install anyway" on the client-only warning —
            // that's an explicit decision, so leave the jar alone.
            if (m.userForced) continue;
            const isClientByMeta =
              m.serverSide === 'unsupported' ||
              (m.clientSide === 'required' && m.serverSide !== 'required' && m.serverSide !== 'optional');
            if (!isClientByMeta && !isClientOnlyModFilename(f)) continue;
            if (protectedFiles.has(f)) { keptRequired.push(f); continue; }
            try {
              fs.mkdirSync(stashDir, { recursive: true });
              fs.renameSync(path.join(modsDir, f), path.join(stashDir, f));
              moved.push(f);
            } catch (e) {
              console.warn(`[client-mods cleanup] couldn't move ${f}:`, e.message);
            }
          }
          if (keptRequired.length) {
            serverLog(id, `[MineDash] Kept ${keptRequired.length} client-side mod(s) another mod depends on: ${keptRequired.join(', ')}\n`);
          }
          if (moved.length) {
            serverLog(id, `[MineDash] Moved ${moved.length} client-only mod(s) out of mods/ to keep the dedicated server from crashing: ${moved.join(', ')}\n`);
          }
        }
      }
    } catch (e) {
      console.warn('[client-mods cleanup] scan failed:', e.message);
    }
  }

  // This run's output only. activeLogs[id] carries across restarts, so an old
  // crash report in it must not make a later clean stop look like a crash.
  let runLogText = '';
  let lineRest = '';
  const setPlayers = (update) => {
    const state = serverStates[id];
    if (!state) return; // output can still arrive after the server is gone
    const next = update(state.players);
    if (next === state.players) return;
    state.players = next;
    io.emit(`players_update_${id}`, next);
  };
  const appendLog = (text) => {
    serverLog(id, text);
    consoleOutput.emit(id, text);
    runLogText += text;
    if (runLogText.length > 400000) runLogText = runLogText.slice(-300000);

    // Whole lines only: output arrives in arbitrary chunks, so a join can be
    // split across two of them, and one chunk can hold several joins. Anchored
    // on the log prefix so a chat message can't fake one.
    const lines = (lineRest + text).split('\n');
    lineRest = lines.pop().slice(-2000);
    for (const line of lines) {
      const m = /\]:?\s+(?:\[[^\]]*\]:?\s+)*([.\w]{1,17})(?: \(formerly known as [^)]*\))? (joined|left) the game\s*$/.exec(line);
      if (!m) continue;
      const [, player, what] = m;
      if (what === 'left') setPlayers(ps => (ps.includes(player) ? ps.filter(p => p !== player) : ps));
      else setPlayers(ps => (ps.includes(player) ? ps : [...ps, player]));
    }
  };

  io.emit('server_status_change', { id, status: 'online' });

  // Nothing to run yet (first start of a modded server, or server.jar was
  // deleted) — install it, then start. The placeholder stands in for the
  // process meanwhile so the server reads as running and Stop cancels it. It
  // used to be a real `node` child, which PCs without Node.js don't have: the
  // unhandled spawn error ended the backend, so no modded server could ever be
  // installed there.
  const install = SERVER_INSTALLERS[serverConfig.type];
  if (!hasServerFiles(serverPath) && install) {
    const job = {
      placeholder: true, pid: null, child: null, cancelled: false,
      stdin: { writable: true, write: (cmd) => { if (/^stop\b/.test(cmd)) job.kill(); return true; } },
      kill: () => { job.cancelled = true; processTree.killTree(job.child?.pid); },
    };
    activeProcesses[id] = job;
    (async () => {
      let failure = null;
      try {
        await install({ id, cfg: serverConfig, serverPath, appendLog, job });
        if (!hasServerFiles(serverPath)) failure = 'the installer finished without producing a server';
      } catch (err) { failure = err.message; }
      if (activeProcesses[id] !== job) return; // deleted meanwhile
      delete activeProcesses[id];
      if (!failure && !job.cancelled && !shuttingDown) {
        appendLog('[MineDash] Installed successfully!\n');
        startProcess(id, serverConfig, serverPath);
        return;
      }
      delete serverStates[id];
      stopRequested.delete(id);
      appendLog(job.cancelled
        ? '[MineDash] Installation cancelled.\n'
        : `[MineDash] Installation failed: ${failure}. Press Start to try again.\n`);
      io.emit('server_status_change', { id, status: 'offline' });
      if (!job.cancelled) io.emit(`crash_detected_${id}`, { type: 'install', message: `Couldn't install the server: ${failure}. Press Start to try again.`, tab: null });
    })();
    return;
  }

  // `windowsHide: true` keeps cmd.exe and java.exe from popping their own
  // console window beside the in-app console — stdout/stderr are already
  // piped into the React ConsoleViewer, so a separate OS window adds nothing
  // and looks broken (closing it kills the server).
  //
  // We also pass `nogui` to run.bat so it gets forwarded through `%*` to the
  // underlying JVM command. Modern Forge run.bat hardcodes `nogui` before
  // `%*` so it was fine without this, but NeoForge's run.bat doesn't — so
  // the bundled Minecraft server.jar booted its Swing "Minecraft server" GUI
  // window beside the in-app console. Duplicates are harmless to MC's arg
  // parser, so always appending nogui keeps both loaders behaving the same.
  // Server-side Ely.by skins (opt-in per server). Inject the authlib-injector
  // agent so offline players' Ely.by skins resolve for everyone on this server.
  // JAVA_TOOL_OPTIONS reaches the JVM identically for run.bat / run.sh / -jar.
  // IMPORTANT: this only makes sense with online-mode=false — on an online-mode
  // server authlib-injector forces Ely.by auth and would reject premium players,
  // so we never inject unless the user explicitly enabled it for this server.
  let spawnEnv = spawnEnvForServer(id);
  if (serverConfig.elybySkins) {
    try {
      const jar = authlibJarPathFor(DATA_DIR);
      if (fs.existsSync(jar)) {
        const prefix = spawnEnv.JAVA_TOOL_OPTIONS ? spawnEnv.JAVA_TOOL_OPTIONS + ' ' : '';
        // Full API root, not the `ely.by` shorthand — the shorthand relies on an
        // HTTP redirect from https://ely.by that isn't guaranteed; the explicit
        // root resolves the auth/session endpoints directly. (See launcher.js
        // ELYBY_API_ROOT for the full rationale.)
        spawnEnv = { ...spawnEnv, JAVA_TOOL_OPTIONS: `${prefix}-javaagent:${jar}=https://authserver.ely.by/api/authlib-injector` };
      }
    } catch {}
  }

  if (hasBat && process.platform === 'win32') {
    // ".\" because cmd doesn't look in the current folder when
    // NoDefaultCurrentDirectoryInExePath is set.
    mcProcess = spawn('cmd.exe', ['/c', '.\\run.bat', 'nogui'], { cwd: serverPath, env: spawnEnv, windowsHide: true });
  } else if (hasSh && process.platform !== 'win32') {
    mcProcess = spawn('sh', ['run.sh', 'nogui'], { cwd: serverPath, env: spawnEnv });
  } else if (hasJar) {
    mcProcess = spawn(javaForServer(id), [
      `-Xms${serverConfig.minRam}`,
      `-Xmx${serverConfig.maxRam}`,
      '-jar',
      'server.jar',
      'nogui'
    ], { cwd: serverPath, env: spawnEnv, windowsHide: true });
  } else {
    delete serverStates[id];
    appendLog('[MineDash] This server has no server.jar or run script, and its type can\'t be installed automatically.\n');
    io.emit('server_status_change', { id, status: 'offline' });
    return;
  }

  activeProcesses[id] = mcProcess;
  // A server that dies while we write to it reports it here; unhandled, that
  // would end the backend and every other server with it.
  mcProcess.stdin.on('error', () => {});
  // A multi-byte character split across two chunks must not turn into "??".
  mcProcess.stdout.setEncoding('utf8');
  mcProcess.stderr.setEncoding('utf8');
  const outputEnded = new Promise(r => mcProcess.once('close', r));
  startAutoBackupInterval(id, serverConfig);
  discoverJavaPid(id, mcProcess);

  mcProcess.on('error', (err) => {
    appendLog(`[MineDash] Failed to start server process: ${err.message}\n`);
    if (err.code === 'ENOENT') {
      appendLog(`[MineDash] Java was not found. Make sure Java is installed and on your system PATH.\n`);
    }
    if (mcProcess.pid) return; // e.g. a failed kill — it's still running
    delete activeProcesses[id];
    delete serverStates[id];
    stopAutoBackupInterval(id);
    io.emit('server_status_change', { id, status: 'offline' });
  });

  mcProcess.stdout.on('data', (data) => {
    appendLog(data.toString());
  });

  mcProcess.stderr.on('data', (data) => {
    appendLog(data.toString());
  });

  // Start again after an automatic fix or a crash. Goes through launchServer so
  // it uses the current config and Java, and can't race the user's own Start.
  const startAgain = (ms) => setTimeout(() => {
    if (activeProcesses[id] || startingServers.has(id)) return;
    launchServer(id).catch(err => serverLog(id, `[MineDash] Couldn't restart: ${err.message}\n`));
  }, ms);

  mcProcess.on('exit', async (code) => {
    // The process is gone but its last lines — usually the crash itself — can
    // still be in the pipe.
    await Promise.race([outputEnded, new Promise(r => setTimeout(r, 1500))]);
    if (activeProcesses[id] === mcProcess) delete activeProcesses[id];
    delete serverStates[id];
    delete serverJavaPids[id];
    forgetJvm(id);
    stopAutoBackupInterval(id);
    const stoppedOnPurpose = stopRequested.delete(id) || shuttingDown;
    appendLog(`\n[Server process exited with code ${code}]\n`);
    io.emit('server_status_change', { id, status: 'offline' });

    // If the server is being deleted, skip everything below — dep auto-install
    // would re-create files in a folder that's about to be wiped, and the
    // auto-restart timer would resurrect a deleted server.
    if (deletingServers.has(id)) return;

    // Stop / Restart were pressed: whatever the exit code, nothing needs
    // fixing and nothing should bring it back except the restart itself.
    if (stoppedOnPurpose) {
      if (code === 0) delete depInstallHistory[id];
      return;
    }

    // ── Dependency crash detection ─────────────────────────────────────────
    // NOTE: Forge exits with code 0 even on dep failures, so check log content too.
    // This run's output only: the console buffer spans restarts, and an old
    // crash still in it made a clean stop start the server again.
    const logText = runLogText;
    busyServers.set(id, 'being repaired after a crash — it will start again by itself');
    try {
      if (code !== 0 || hasDependencyCrash(logText)) {
        if (!depInstallHistory[id]) depInstallHistory[id] = new Set();

        // A mod that's present but the wrong version for another, or that
        // declares it breaks another, can't be fixed by installing anything —
        // installing is what the code below does. Repair those first: roll back
        // the update that caused it, or swap in a version that fits.
        const repairLoader = SERVER_MOD_LOADERS[serverConfig.type];
        if (repairLoader && hasDependencyCrash(logText)) {
          try {
            const actions = await modCompat.repairMods({
              modsDir: path.join(serverPath, 'mods'),
              backupDir: path.join(serverPath, '.minedash-update-backup'),
              cacheDir: path.join(serverPath, '.minedash-update-cache'),
              loader: repairLoader, side: 'server', gameVersion: serverConfig.version,
              api: MODRINTH_API, headers: MODRINTH_HEADERS,
              tried: depInstallHistory[id], missing: false, crashLog: logText,
              log: (msg) => appendLog(`[MineDash] ${msg}`),
              hooks: serverModHooks(serverPath),
            });
            if (actions.length > 0) {
              appendLog(`[MineDash] Fixed: ${actions.map(a => a.text).join('; ')}\n`);
              appendLog('[MineDash] Restarting server...\n');
              startAgain(3000);
              return;
            }
          } catch (err) {
            appendLog(`[MineDash] Mod conflict repair failed: ${err.message}\n`);
          }
        }

        const allMissing = parseMissingModIds(logText);
        // The jars know better than the log's wording, which changes between
        // loader versions.
        if (repairLoader && hasDependencyCrash(logText)) {
          try {
            for (const m of modDeps.missingModIds(path.join(serverPath, 'mods'), repairLoader)) {
              if (!allMissing.includes(m.id)) allMissing.push(m.id);
            }
          } catch (_) { /* the log's own list still applies */ }
        }
        // Filter out IDs we've already tried for this server (avoid infinite loop)
        const toInstall = allMissing.filter(mid => !depInstallHistory[id].has(mid));

        if (toInstall.length > 0) {
          toInstall.forEach(mid => depInstallHistory[id].add(mid));
          appendLog(`\n[MineDash] Missing mods detected: ${toInstall.join(', ')}\n`);
          appendLog('[MineDash] Auto-installing missing dependencies...\n');

          const installed = await findAndInstallMissingDeps(toInstall, serverConfig, serverPath, appendLog);

          if (installed.length > 0) {
            appendLog(`[MineDash] Installed ${installed.length} mod(s): ${installed.map(m => m.title).join(', ')}\n`);
            appendLog('[MineDash] Restarting server...\n');
            startAgain(3000);
            return; // Skip normal auto-restart — we're handling it
          } else {
            appendLog('[MineDash] Could not find the missing mods on Modrinth. Please install them manually.\n');
          }
        }
      } else if (code === 0 && !hasDependencyCrash(logText)) {
        // Clean successful run — reset dep history so future restarts start fresh
        delete depInstallHistory[id];
      }
      // ──────────────────────────────────────────────────────────────────────

      // ── Everything else that crashes (backend/crash-fix.js) ────────────────
      // A mod whose mixins no longer fit, a mod throwing during setup, a
      // client-only mod on the server, a jar for another loader, duplicates,
      // corrupt jars/configs, the wrong Java, out of memory. Only fixes that
      // can't cost a world anything; the rest becomes a plain-English banner.
      let crashBannerSent = false;
      if (crashFix.endedInCrash(code, runLogText)) {
        if (!depInstallHistory[id]) depInstallHistory[id] = new Set();
        const tried = depInstallHistory[id];
        const relaunches = [...tried].filter(k => k.startsWith('relaunch|')).length;
        try {
          const findings = relaunches < 6 ? crashFix.diagnose(runLogText, { side: 'server' }) : [];
          if (findings.length) {
            const loader = SERVER_MOD_LOADERS[serverConfig.type] || serverConfig.type;
            const { actions, report } = await crashFix.fixCrash(findings, {
              modsDir: path.join(serverPath, 'mods'),
              root: serverPath,
              backupDir: path.join(serverPath, '.minedash-update-backup'),
              cacheDir: path.join(serverPath, '.minedash-update-cache'),
              loader, side: 'server', gameVersion: serverConfig.version,
              api: MODRINTH_API, headers: MODRINTH_HEADERS,
              tried,
              log: (msg) => appendLog(`[MineDash] ${msg}`),
              hooks: {
                ...serverModHooks(serverPath),
                onDisabled: async () => {},
                versionOfJar: async (p) => {
                  try { return await modrinthResolve.versionForSha1(await fileSha1(p), { api: MODRINTH_API, headers: MODRINTH_HEADERS }); } catch (_) { return null; }
                },
                useJava: async (major) => {
                  try {
                    serverJavaPaths[id] = await ensureManagedJavaSingleFlight(major, () => {});
                    await updateServer(id, (s) => { s.javaMajor = major; });
                    return true;
                  } catch (err) {
                    appendLog(`[MineDash] Couldn't install Java ${major}: ${err.message}\n`);
                    return false;
                  }
                },
                raiseRam: async () => {
                  const toGb = (s) => { const m = /^(\d+)\s*([GgMm])?/.exec(String(s || '')); if (!m) return null; return (m[2] || 'G').toUpperCase() === 'M' ? Math.round(+m[1] / 1024) : +m[1]; };
                  const cur = toGb(serverConfig.maxRam) || 4;
                  const cap = Math.max(2, Math.floor((os.totalmem() / (1024 ** 3)) * 0.6));
                  const next = Math.min(cur + 2, cap);
                  if (next <= cur) return null;
                  await updateServer(id, (s) => { s.minRam = s.maxRam = `${next}G`; });
                  applyServerRamToJvmArgs(serverPath, `${next}G`, `${next}G`);
                  return `${next} GB`;
                },
                stashClientMod: async (file) => {
                  const stash = clientModsStashDir(serverPath);
                  await fs.ensureDir(stash);
                  await fs.move(path.join(serverPath, 'mods', file), path.join(stash, file), { overwrite: true });
                  return true;
                },
              },
            });
            if (actions.length) {
              tried.add(`relaunch|${relaunches}`);
              appendLog(`[MineDash] Fixed: ${actions.map(a => a.text).join('; ')}\n`);
              appendLog('[MineDash] Restarting server...\n');
              startAgain(3000);
              return;
            }
            if (report.length) {
              appendLog(`[MineDash] ${report.join(' ')}\n`);
              io.emit(`crash_detected_${id}`, { type: 'autofix', message: report.join(' '), tab: SERVER_MOD_LOADERS[serverConfig.type] ? 'mods' : null });
              crashBannerSent = true;
            }
          }
        } catch (err) {
          appendLog(`[MineDash] Crash auto-fix failed: ${err.message}\n`);
        }
      }

      // ── Plain-English crash detection (only if dep installer didn't handle it) ─
      if (!crashBannerSent && code !== 0 && !hasDependencyCrash(logText)) {
        const crash = detectCrash(logText, path.join(serverPath, 'mods'));
        if (crash) {
          io.emit(`crash_detected_${id}`, crash);
        }
      }
      // ──────────────────────────────────────────────────────────────────────────

      // Normal auto-restart logic
      const config = (await getServers()).find(s => s.id === id);
      if (config && config.autoRestart && code !== 0) {
        serverLog(id, `\n[Auto-Restart] Server crashed. Restarting in 5 seconds...\n`);
        startAgain(5000);
      }
    } catch (err) {
      console.error(`[MineDash] exit handling for ${id} failed:`, err);
    } finally {
      busyServers.delete(id);
    }
  });

  return mcProcess;
}

// Start a server the way the Start button does. Every start goes through here —
// restarts, scheduled restarts, crash recovery, backup restore — so they all get
// the current config, the right Java and the same "already running" checks.
// Throws an httpError when it can't.
async function launchServer(id, { allowMismatch = mismatchAllowed.has(id) } = {}) {
  if (shuttingDown) throw httpError(409, 'MineDash is shutting down.');
  if (activeProcesses[id]) throw httpError(400, 'Server is already running');
  if (startingServers.has(id)) throw httpError(409, 'Server is already starting');
  if (busyServers.has(id)) throw httpError(409, `This server is ${busyServers.get(id)}.`);
  startingServers.add(id);
  try {
    const serverConfig = (await getServers()).find(s => s.id === id);
    if (!serverConfig) throw httpError(404, 'Server not found');
    if (allowMismatch) mismatchAllowed.add(id);
    await resolveJavaForStart(id, serverConfig, allowMismatch);

    // The Java download can take minutes — use the config as it is now, and
    // don't bring back a server that was deleted meanwhile.
    const current = (await getServers()).find(s => s.id === id);
    if (!current || deletingServers.has(id)) throw httpError(404, 'Server not found');
    if (await closeLeftoverJvm(id)) {
      serverLog(id, '[MineDash] This server was still running from an earlier session — closed it before starting.\n');
    }
    const serverPath = path.join(INSTANCES_DIR, id);
    await fs.ensureDir(serverPath);
    stopRequested.delete(id);
    startProcess(id, current, serverPath);
  } finally {
    startingServers.delete(id);
  }
}

// Ask a server to stop and wait for it. False if it's still up after `ms`.
async function stopAndWait(id, ms) {
  const proc = activeProcesses[id];
  if (!proc) return true;
  stopRequested.add(id);
  sendCommand(proc, 'stop');
  const until = Date.now() + ms;
  while (activeProcesses[id] === proc) {
    if (Date.now() > until) return false;
    await new Promise(r => setTimeout(r, 250));
  }
  return true;
}

// End a server's whole process tree now, without saving.
async function forceStop(id) {
  const proc = activeProcesses[id];
  if (!proc) return;
  stopRequested.add(id);
  if (proc.placeholder) { proc.kill(); return; }
  await processTree.killTree(proc.pid);
  // The JVM can outlive a run.bat wrapper that already exited.
  if (processTree.isAlive(serverJavaPids[id])) await processTree.killTree(serverJavaPids[id]);
}

// Stop (if running) and start again. Pressing Stop meanwhile cancels the start.
async function restartServer(id) {
  if (pendingRestarts.has(id)) return;
  pendingRestarts.add(id);
  try {
    if (!await stopAndWait(id, 120000)) {
      serverLog(id, "[MineDash] The server didn't stop within 2 minutes, so it wasn't restarted. Use Force stop if it's stuck.\n");
      return;
    }
    if (pendingRestarts.has(id)) await launchServer(id);
  } finally {
    pendingRestarts.delete(id);
  }
}

app.post('/api/servers/:id/start', async (req, res) => {
  const { id } = req.params;
  await launchServer(id, {
    ...(req.query.allowMismatch === 'true' || req.body?.allowMismatch === true ? { allowMismatch: true } : {}),
  });
  res.json({ message: 'Server started', javaPath: serverJavaPaths[id] });
});

// Resolve the Java exe a server should run on into serverJavaPaths[id]. We
// prefer an exact-major match — both "too old" and "too new" Java break
// specific Forge builds (e.g. Java 25 + Forge 1.20.1 = mixin transformer
// crashes). If we don't have the right major locally yet, download it from
// Adoptium into the managed pool. Progress streams to the server console so the
// user sees what's happening on first start.
async function resolveJavaForStart(id, serverConfig, allowMismatch) {
  const resolved = resolveJavaForServer(serverConfig);
  if (resolved.path) {
    serverJavaPaths[id] = resolved.path;
  } else if (!allowMismatch) {
    const requiredMajor = resolved.requiredMajor;
    const pushLog = (line) => serverLog(id, line);
    pushLog(`[MineDash] Auto-installing Java ${requiredMajor} for Minecraft ${serverConfig.version}...\n`);
    let lastReportedPct = -1;
    try {
      const installedPath = await ensureManagedJavaSingleFlight(requiredMajor, (p) => {
        if (p.phase === 'metadata') {
          pushLog(`[MineDash] Looking up the latest Java ${requiredMajor} on Adoptium...\n`);
        } else if (p.phase === 'download') {
          // Throttle: log every 10% so the console doesn't get flooded.
          if (typeof p.percent === 'number' && p.percent - lastReportedPct >= 10) {
            lastReportedPct = p.percent;
            const mb = p.total ? ` (${Math.round(p.downloaded / 1024 / 1024)}/${Math.round(p.total / 1024 / 1024)} MB)` : '';
            pushLog(`[MineDash] Downloading Java ${requiredMajor}: ${p.percent}%${mb}\n`);
          }
        } else if (p.phase === 'extract') {
          pushLog(`[MineDash] Extracting Java ${requiredMajor}...\n`);
        } else if (p.phase === 'done') {
          pushLog(`[MineDash] Java ${requiredMajor} installed.\n`);
        }
      });
      serverJavaPaths[id] = installedPath;
    } catch (err) {
      pushLog(`[MineDash] Auto-install of Java ${requiredMajor} failed: ${err.message}\n`);
      // Surface the failure to the user (the console already shows the reason).
      // They can still force a start on whatever system Java they have via
      // allowMismatch=true.
      throw httpError(500, `Couldn't install Java ${requiredMajor}: ${err.message}`, {
        code: 'java-install-failed',
        requiredMajor,
        mcVersion: serverConfig.version,
      });
    }
  } else {
    // allowMismatch=true and we don't have a managed match — fall back to
    // whatever system Java is on PATH. Old behavior.
    serverJavaPaths[id] = getJavaPath();
  }
}

// `?force=1` ends the process tree without saving — for a server that's hung
// and ignores "stop".
app.post('/api/servers/:id/stop', async (req, res) => {
  const { id } = req.params;
  const proc = activeProcesses[id];
  pendingRestarts.delete(id);
  if (!proc) return res.status(400).json({ error: 'Server is not running' });
  if (req.query.force === '1') {
    serverLog(id, '[MineDash] Force stopping — anything since the last save is lost.\n');
    await forceStop(id);
    return res.json({ message: 'Server force stopped' });
  }
  stopRequested.add(id);
  sendCommand(proc, 'stop');
  res.json({ message: 'Stop command sent' });
});

app.post('/api/servers/:id/restart', async (req, res) => {
  const { id } = req.params;
  if (!activeProcesses[id]) return res.status(400).json({ error: 'Server is not running' });
  restartServer(id).catch(err => serverLog(id, `[MineDash] Couldn't restart: ${err.message}\n`));
  res.json({ message: 'Restart command sent' });
});

// fs.remove, retried: Windows keeps a dead process's files locked for a moment.
async function removeWithRetry(target, tries = 10) {
  for (let i = 1; ; i++) {
    try { await fs.remove(target); return; }
    catch (err) {
      if (i >= tries) throw err;
      await new Promise(r => setTimeout(r, 500));
    }
  }
}

app.delete('/api/servers/:id', async (req, res) => {
  const { id } = req.params;
  if (!(await getServers()).some(s => s.id === id)) return res.status(404).json({ error: 'Server not found' });
  if (busyServers.has(id)) return res.status(409).json({ error: `This server is ${busyServers.get(id)}. Try again in a moment.` });

  // Mark as deleting BEFORE killing the process so the async exit handler
  // (which fires after kill) skips dep auto-install and auto-restart logic.
  deletingServers.add(id);
  try {
    pendingRestarts.delete(id);
    // The whole tree: with only cmd.exe gone, the JVM kept running and kept
    // the folder locked, so the "deleted" server lived on.
    const proc = activeProcesses[id];
    await forceStop(id);
    for (let i = 0; i < 40 && proc && activeProcesses[id] === proc && !proc.placeholder; i++) {
      await new Promise(r => setTimeout(r, 250));
    }
    await closeLeftoverJvm(id);

    await updateServers((servers) => {
      const idx = servers.findIndex(s => s.id === id);
      if (idx !== -1) servers.splice(idx, 1);
    });
    let warning;
    try { await removeWithRetry(path.join(INSTANCES_DIR, id)); }
    catch (err) {
      console.error('Failed to delete server files:', err);
      warning = `The server was removed, but some of its files are in use and are still at ${path.join(INSTANCES_DIR, id)}`;
    }

    stopAutoBackupInterval(id);
    for (const map of [activeProcesses, activeLogs, serverStates, serverJavaPids, serverJavaPaths, depInstallHistory, folderSizeCache]) delete map[id];
    stopRequested.delete(id);
    mismatchAllowed.delete(id);
    io.emit('server_deleted', id);
    res.json({ message: 'Server deleted', warning });
  } finally {
    deletingServers.delete(id);
  }
});

// Logs Endpoint
app.get('/api/servers/:id/logs', (req, res) => {
  const { id } = req.params;
  res.json(activeLogs[id] || []);
});

// Stats Endpoint for a specific server (uptime, players)
app.get('/api/servers/:id/stats', (req, res) => {
  const { id } = req.params;
  const state = serverStates[id];
  if (!state) return res.json({ uptime: '0s', players: [] });

  const diffMs = Date.now() - state.startTime;
  const totalSeconds = Math.floor(diffMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  
  let uptimeStr = `${minutes}m ${seconds}s`;
  if (hours > 0) uptimeStr = `${hours}h ${minutes}m ${seconds}s`;

  res.json({
    uptime: uptimeStr,
    players: state.players
  });
});

// Player Command endpoint
app.post('/api/servers/:id/command', async (req, res) => {
  const { id } = req.params;
  // One line, one command — a pasted newline would run whatever follows it.
  const command = String(req.body?.command ?? '').split(/[\r\n]/)[0].trim().replace(/^\//, '');
  const mcProcess = activeProcesses[id];

  if (!command) return res.status(400).json({ error: 'No command given' });
  if (!mcProcess || mcProcess.placeholder) return res.status(400).json({ error: 'Server is offline' });

  // Typing "stop" is the same decision as pressing Stop.
  if (/^stop$/i.test(command)) { stopRequested.add(id); pendingRestarts.delete(id); }
  serverLog(id, `[Console] Ran command: /${command}\n`);
  if (!sendCommand(mcProcess, command)) return res.status(409).json({ error: 'The server is shutting down.' });
  res.json({ message: 'Command sent' });
});

// ─── Player Lists ────────────────────────────────────────────────────────────
// whitelist.json / ops.json / banned-players.json / banned-ips.json — written
// by the server itself when running; we either send the matching console
// command (live) or modify the JSON file directly (offline). For offline-mode
// player adds we ask Mojang for the UUID; if a player is unknown to Mojang we
// fall back to the offline UUID derivation so cracked names still work.

const PLAYER_LIST_FILES = {
  whitelist: 'whitelist.json',
  ops: 'ops.json',
  banned: 'banned-players.json',
  'banned-ips': 'banned-ips.json',
};

async function readPlayerListFile(serverPath, file) {
  try {
    const p = path.join(serverPath, file);
    if (!(await fs.pathExists(p))) return [];
    const txt = await fs.readFile(p, 'utf8');
    const parsed = JSON.parse(txt);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

async function writePlayerListFile(serverPath, file, list) {
  const p = path.join(serverPath, file);
  await fs.writeFile(p, JSON.stringify(list, null, 2));
}

function offlineUuid(name) {
  // Same derivation Minecraft uses for offline-mode players: md5 of
  // "OfflinePlayer:<name>", with version/variant nibbles fixed to mark it as
  // a type-3 UUID. Mirrors UUID.nameUUIDFromBytes(...) in the vanilla code.
  const md5 = crypto.createHash('md5').update('OfflinePlayer:' + name).digest();
  md5[6] = (md5[6] & 0x0f) | 0x30;
  md5[8] = (md5[8] & 0x3f) | 0x80;
  const hex = md5.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function resolveMojangProfile(name) {
  try {
    const r = await axios.get(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`, {
      timeout: 5000,
      headers: { 'User-Agent': 'MineDash/1.0' },
    });
    const id = r.data?.id;
    const canonical = r.data?.name || name;
    if (!id) return null;
    const dashed = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
    return { uuid: dashed, name: canonical };
  } catch (_) {
    return null;
  }
}

app.get('/api/servers/:id/player-lists', async (req, res) => {
  const serverPath = path.join(INSTANCES_DIR, req.params.id);
  try {
    const [whitelist, ops, banned, bannedIps] = await Promise.all([
      readPlayerListFile(serverPath, PLAYER_LIST_FILES.whitelist),
      readPlayerListFile(serverPath, PLAYER_LIST_FILES.ops),
      readPlayerListFile(serverPath, PLAYER_LIST_FILES.banned),
      readPlayerListFile(serverPath, PLAYER_LIST_FILES['banned-ips']),
    ]);
    res.json({ whitelist, ops, banned, bannedIps, running: !!activeProcesses[req.params.id] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/servers/:id/player-lists/:list', async (req, res) => {
  const { id, list } = req.params;
  const { name, reason } = req.body || {};
  if (!PLAYER_LIST_FILES[list]) return res.status(400).json({ error: 'Unknown list' });
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Name (or IP) is required' });
  }
  const trimmed = name.trim();
  // These end up in a console command, where a newline starts another one.
  if (/[\r\n]/.test(trimmed) || /[\r\n]/.test(String(reason || ''))) {
    return res.status(400).json({ error: 'Names and reasons must be a single line' });
  }

  const mcProcess = activeProcesses[id];
  if (mcProcess && !mcProcess.placeholder) {
    // Live server: send the matching command. The server rewrites the file
    // itself and any UUID lookups happen inside Minecraft.
    let cmd;
    if (list === 'whitelist') cmd = `whitelist add ${trimmed}`;
    else if (list === 'ops') cmd = `op ${trimmed}`;
    else if (list === 'banned') cmd = `ban ${trimmed}${reason ? ' ' + reason : ''}`;
    else if (list === 'banned-ips') cmd = `ban-ip ${trimmed}${reason ? ' ' + reason : ''}`;
    serverLog(id, `[MineDash] /${cmd}\n`);
    sendCommand(mcProcess, cmd);
    return res.json({ message: 'Command sent', via: 'command' });
  }

  // Offline server: modify the JSON file directly.
  const serverPath = path.join(INSTANCES_DIR, id);
  await fs.ensureDir(serverPath);
  const file = PLAYER_LIST_FILES[list];
  const current = await readPlayerListFile(serverPath, file);

  let entry;
  if (list === 'banned-ips') {
    if (current.some(e => e.ip?.toLowerCase() === trimmed.toLowerCase())) {
      return res.status(409).json({ error: `${trimmed} is already banned` });
    }
    entry = {
      ip: trimmed,
      created: new Date().toISOString().replace(/\.\d{3}Z$/, ' +0000'),
      source: 'MineDash',
      expires: 'forever',
      reason: reason || 'Banned by an operator.',
    };
  } else {
    const profile = (await resolveMojangProfile(trimmed)) || { uuid: offlineUuid(trimmed), name: trimmed };
    if (current.some(e => e.uuid === profile.uuid || e.name?.toLowerCase() === profile.name.toLowerCase())) {
      return res.status(409).json({ error: `${profile.name} is already on this list` });
    }
    if (list === 'whitelist') {
      entry = { uuid: profile.uuid, name: profile.name };
    } else if (list === 'ops') {
      entry = { uuid: profile.uuid, name: profile.name, level: 4, bypassesPlayerLimit: false };
    } else {
      entry = {
        uuid: profile.uuid,
        name: profile.name,
        created: new Date().toISOString().replace(/\.\d{3}Z$/, ' +0000'),
        source: 'MineDash',
        expires: 'forever',
        reason: reason || 'Banned by an operator.',
      };
    }
  }

  current.push(entry);
  await writePlayerListFile(serverPath, file, current);
  res.json({ message: 'Entry added', via: 'file', entry });
});

app.delete('/api/servers/:id/player-lists/:list/:name', async (req, res) => {
  const { id, list, name } = req.params;
  if (!PLAYER_LIST_FILES[list]) return res.status(400).json({ error: 'Unknown list' });
  const trimmed = name.trim(); // Express already decoded it
  if (/[\r\n]/.test(trimmed)) return res.status(400).json({ error: 'Invalid name' });

  const mcProcess = activeProcesses[id];
  if (mcProcess && !mcProcess.placeholder) {
    let cmd;
    if (list === 'whitelist') cmd = `whitelist remove ${trimmed}`;
    else if (list === 'ops') cmd = `deop ${trimmed}`;
    else if (list === 'banned') cmd = `pardon ${trimmed}`;
    else if (list === 'banned-ips') cmd = `pardon-ip ${trimmed}`;
    serverLog(id, `[MineDash] /${cmd}\n`);
    sendCommand(mcProcess, cmd);
    return res.json({ message: 'Command sent', via: 'command' });
  }

  const serverPath = path.join(INSTANCES_DIR, id);
  const file = PLAYER_LIST_FILES[list];
  const current = await readPlayerListFile(serverPath, file);
  const before = current.length;
  const filtered = list === 'banned-ips'
    ? current.filter(e => e.ip?.toLowerCase() !== trimmed.toLowerCase())
    : current.filter(e => e.name?.toLowerCase() !== trimmed.toLowerCase() && e.uuid !== trimmed);
  if (filtered.length === before) {
    return res.status(404).json({ error: 'Entry not found' });
  }
  await writePlayerListFile(serverPath, file, filtered);
  res.json({ message: 'Entry removed', via: 'file' });
});

// Mod metadata helpers — keyed by filename (without .disabled suffix)
const MOD_META_FILE = '.mod-metadata.json';
async function readModMetadata(modsPath) {
  try {
    const p = path.join(modsPath, MOD_META_FILE);
    if (await fs.pathExists(p)) return JSON.parse(await fs.readFile(p, 'utf8'));
  } catch (_) {}
  return {};
}
async function writeModMetadata(modsPath, meta) {
  const file = path.join(modsPath, MOD_META_FILE);
  await fs.writeFile(`${file}.tmp`, JSON.stringify(meta, null, 2));
  await fs.move(`${file}.tmp`, file, { overwrite: true });
}

// SHA1 of a file, streamed (so we don't load 100 MB jars into RAM).
async function fileSha1(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    const s = fs.createReadStream(filePath);
    s.on('data', d => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

// Identify jars that have no metadata yet (hash → Modrinth, in bulk) and cache
// the answer in .mod-metadata.json, so later loads are instant. Real misses are
// cached too, as `lookedUp: LOOKUP_VERSION`; when Modrinth can't be asked
// nothing is, and the next load tries again. Entries marked by older builds
// (`lookedUp: true` with no project) are asked about once more — those builds
// recorded rate limits and outages as "not on Modrinth".
const LOOKUP_VERSION = 2;
async function enrichModMetadata(modsPath, meta, jarFiles) {
  const todo = jarFiles.filter((f) => {
    const m = meta[f.replace(/\.disabled$/, '')];
    if (!m) return true;
    if (m.lookedUp === LOOKUP_VERSION) return false;
    const hasSideInfo = Object.prototype.hasOwnProperty.call(m, 'clientSide');
    return !(m.projectId && (m.iconUrl || m.lookedUp) && hasSideInfo);
  });
  if (todo.length === 0) return false;

  const hashes = new Map(); // filename -> sha1
  await runWithConcurrency(todo.map(f => async () => {
    try { hashes.set(f, await fileSha1(path.join(modsPath, f))); } catch (_) { /* vanished mid-listing */ }
  }), 8);
  let found;
  try { found = await identifyBySha1([...new Set(hashes.values())], { api: MODRINTH_API, headers: MODRINTH_HEADERS }); }
  catch (err) { connectivity.noteUpstreamFailure(err); return false; }

  const added = {};
  for (const [f, sha1] of hashes) {
    const base = f.replace(/\.disabled$/, '');
    const existing = meta[base] || {};
    const info = found.get(sha1) || {};
    added[base] = meta[base] = {
      ...existing,
      iconUrl: info.iconUrl || existing.iconUrl || null,
      title: info.title || existing.title || null,
      projectId: info.projectId || existing.projectId || null,
      clientSide: info.clientSide || existing.clientSide || null,
      serverSide: info.serverSide || existing.serverSide || null,
      gameVersions: info.gameVersions || existing.gameVersions || [],
      loaders: info.loaders || existing.loaders || [],
      lookedUp: LOOKUP_VERSION,
    };
  }
  // Merge into the file as it is now: a mod installed while we were asking
  // has written its own entry.
  try { await writeModMetadata(modsPath, { ...(await readModMetadata(modsPath)), ...added }); } catch (_) {}
  return true;
}

// Compute issue flags for a single mod, given its metadata and the server's MC version + loader.
// Returns { clientOnly, wrongVersion, wrongLoader }. Each flag is set only when we have enough
// data to be confident — a mod with no Modrinth match doesn't get flagged as wrong-version
// just because we don't know its game_versions.
function computeModIssues(filename, meta, serverMcVersion, serverLoader, protectedFiles) {
  const baseName = filename.replace(/\.disabled$/, '');
  const m = meta || {};
  let clientOnly = false;
  // Modrinth project says it can't run on a server.
  if (m.serverSide === 'unsupported') clientOnly = true;
  // Or it's required on the client but not the server.
  if (m.clientSide === 'required' && m.serverSide !== 'required' && m.serverSide !== 'optional') clientOnly = true;
  // Fall back to the well-known filename deny-list (Oculus, Sodium, Iris, …).
  if (!clientOnly && isClientOnlyModFilename(baseName)) clientOnly = true;

  // ...but a jar another installed mod declares as a mandatory dependency is
  // NOT removable, whatever Modrinth says about its side. Athena, Fusion and
  // Simply Tooltips are all server_side:unsupported and all hard deps of the
  // mods that ship with them; dropping them is what breaks the server.
  const requiredByOther = !!(protectedFiles && protectedFiles.has(filename));
  if (requiredByOther) clientOnly = false;

  // Wrong-version / wrong-loader checks only when Modrinth gave us version info.
  let wrongVersion = false;
  let wrongLoader = false;
  if (Array.isArray(m.gameVersions) && m.gameVersions.length > 0 && serverMcVersion) {
    if (!m.gameVersions.includes(serverMcVersion)) wrongVersion = true;
  }
  if (Array.isArray(m.loaders) && m.loaders.length > 0 && serverLoader) {
    // 'datapack' / 'minecraft' / 'iris' etc. are not real server loaders — skip if the mod
    // doesn't claim ANY of the standard server loaders (likely a datapack-style jar).
    const realLoaders = m.loaders.filter(l => ['forge', 'neoforge', 'fabric', 'quilt'].includes(l));
    if (realLoaders.length > 0 && !realLoaders.includes(serverLoader)) wrongLoader = true;
  }

  return { clientOnly, wrongVersion, wrongLoader, requiredByOther };
}

// Mods Endpoints
app.get('/api/servers/:id/mods', async (req, res) => {
  const { id } = req.params;
  const modsPath = path.join(INSTANCES_DIR, id, 'mods');

  try {
    await fs.ensureDir(modsPath);
    const meta = await readModMetadata(modsPath);
    const files = await fs.readdir(modsPath);
    const jarFiles = files.filter(f => f.endsWith('.jar') || f.endsWith('.zip') || f.endsWith('.jar.disabled'));

    // Fill in missing icons/titles by hashing jars and asking Modrinth.
    // Cached permanently in .minedash-mods.json so this only runs once per mod.
    await enrichModMetadata(modsPath, meta, jarFiles);

    const servers = await getServers();
    const cfg = servers.find(s => s.id === id);
    const serverMcVersion = cfg?.version || null;
    const loaderMap = { forge: 'forge', neoforge: 'neoforge', fabric: 'fabric', quilt: 'quilt' };
    const serverLoader = loaderMap[cfg?.type] || null;

    // Which jars other installed mods hard-require — those can't be flagged
    // as removable client-only mods without breaking the server.
    const protectedFiles = protectedModFilesSafe(modsPath, serverLoader);

    const mods = jarFiles.map(f => {
      const stats = fs.statSync(path.join(modsPath, f));
      const isDisabled = f.endsWith('.disabled');
      const baseKey = isDisabled ? f.replace(/\.disabled$/, '') : f;
      const m = meta[baseKey] || {};
      const issues = computeModIssues(f, m, serverMcVersion, serverLoader, protectedFiles);
      return {
        name: f,
        displayName: m.title || (isDisabled ? f.replace('.disabled', '') : f),
        enabled: !isDisabled,
        size: (stats.size / (1024 * 1024)).toFixed(2) + ' MB',
        iconUrl: m.iconUrl || null,
        projectId: m.projectId || null,
        clientOnly: issues.clientOnly,
        wrongVersion: issues.wrongVersion,
        wrongLoader: issues.wrongLoader,
        requiredByOther: issues.requiredByOther,
      };
    });
    res.json(mods);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read mods' });
  }
});

// Stream the entire mods folder as a ZIP download
app.get('/api/servers/:id/mods/export-zip', async (req, res) => {
  const { id } = req.params;
  const modsPath = path.join(INSTANCES_DIR, id, 'mods');
  try {
    if (!await fs.pathExists(modsPath)) {
      return res.status(404).json({ error: 'Mods folder not found' });
    }
    const servers = await getServers();
    const server = servers.find(s => s.id === id);
    const safeName = (server?.name || 'server').replace(/[^a-zA-Z0-9_-]+/g, '_');
    const filename = `${safeName}-mods.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', (err) => {
      console.error('Mods ZIP export error:', err);
      res.destroy(err); // headers are already out — break the download instead of faking a complete one
    });
    archive.pipe(res);

    const files = await fs.readdir(modsPath);
    for (const f of files) {
      if (f.endsWith('.jar') || f.endsWith('.jar.disabled')) {
        archive.file(path.join(modsPath, f), { name: f });
      }
    }
    archive.finalize();
  } catch (error) {
    console.error('Mods ZIP export error:', error);
    res.status(500).json({ error: 'Failed to export mods' });
  }
});

// ─── Installed plugins (Paper) ────────────────────────────────────────────────
const PLUGIN_META_FILE = '.minedash-plugins.json';
const pluginsDirOf = (id) => path.join(INSTANCES_DIR, id, 'plugins');
const isPluginJar = (f) => /\.jar(\.disabled)?$/i.test(f) && !f.startsWith('.');
const readPluginMeta = async (dir) => { try { return await fs.readJson(path.join(dir, PLUGIN_META_FILE)); } catch (_) { return {}; } };
const writePluginMeta = (dir, meta) => fs.writeJson(path.join(dir, PLUGIN_META_FILE), meta, { spaces: 2 });

// The name and version a plugin jar declares in its plugin.yml. Paper refuses
// to load two jars with the same name, so this is what makes a jar "the same
// plugin", whatever its file is called.
const pluginInfoCache = new Map(); // path -> { stamp, info }
function readPluginInfo(jarPath) {
  try {
    const st = fs.statSync(jarPath);
    const stamp = `${st.mtimeMs}:${st.size}`;
    const hit = pluginInfoCache.get(jarPath);
    if (hit?.stamp === stamp) return hit.info;
    const zip = new AdmZip(jarPath);
    const entry = zip.getEntry('paper-plugin.yml') || zip.getEntry('plugin.yml');
    const text = entry ? entry.getData().toString('utf8') : '';
    const field = (key) => (new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm').exec(text)?.[1] || '').replace(/^(['"])(.*)\1$/, '$2') || null;
    const info = { name: field('name'), version: field('version') };
    pluginInfoCache.set(jarPath, { stamp, info });
    return info;
  } catch (_) { return { name: null, version: null }; }
}

// Turn "EBUSY: resource busy…" into something to act on.
function lockedMessage(err, id, what) {
  const locked = ['EBUSY', 'EPERM', 'EACCES'].includes(err.code);
  if (locked && activeProcesses[id]) return `Stop the server first — it has this ${what} open.`;
  return locked ? `Another program has this ${what} open. Close it and try again.` : err.message;
}

app.get('/api/servers/:id/plugins', async (req, res) => {
  const dir = pluginsDirOf(req.params.id);
  await fs.ensureDir(dir);
  const meta = await readPluginMeta(dir);
  const plugins = [];
  for (const f of (await fs.readdir(dir)).filter(isPluginJar)) {
    const m = meta[f.replace(/\.disabled$/i, '')] || {};
    const info = readPluginInfo(path.join(dir, f));
    let size = 0;
    try { size = (await fs.stat(path.join(dir, f))).size; } catch (_) { continue; }
    plugins.push({
      name: f,
      displayName: m.title || info.name || f,
      version: info.version,
      slug: m.slug || null,
      iconUrl: m.iconUrl || null,
      enabled: !/\.disabled$/i.test(f),
      size: (size / (1024 * 1024)).toFixed(2) + ' MB',
    });
  }
  plugins.sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }));
  res.json(plugins);
});

app.post('/api/servers/:id/plugins/:filename/toggle', async (req, res) => {
  const { id, filename } = req.params;
  const from = path.join(pluginsDirOf(id), filename);
  if (!isPluginJar(filename) || !await fs.pathExists(from)) return res.status(404).json({ error: 'Plugin not found' });
  const newName = /\.disabled$/i.test(filename) ? filename.replace(/\.disabled$/i, '') : `${filename}.disabled`;
  try { await fs.move(from, path.join(pluginsDirOf(id), newName)); }
  catch (err) { return res.status(409).json({ error: lockedMessage(err, id, 'plugin') }); }
  res.json({ newName, enabled: !/\.disabled$/i.test(newName) });
});

app.delete('/api/servers/:id/plugins/:filename', async (req, res) => {
  const { id, filename } = req.params;
  const dir = pluginsDirOf(id);
  if (!isPluginJar(filename) || !await fs.pathExists(path.join(dir, filename))) return res.status(404).json({ error: 'Plugin not found' });
  try { await fs.remove(path.join(dir, filename)); }
  catch (err) { return res.status(409).json({ error: lockedMessage(err, id, 'plugin') }); }
  const meta = await readPluginMeta(dir);
  delete meta[filename.replace(/\.disabled$/i, '')];
  await writePluginMeta(dir, meta).catch(() => {});
  res.json({ ok: true });
});

// Toggle mod enabled/disabled
app.post('/api/servers/:id/mods/:modName/toggle', async (req, res) => {
  const { id, modName } = req.params;
  const modsPath = path.join(INSTANCES_DIR, id, 'mods');
  const currentPath = path.join(modsPath, modName);
  
  try {
    if (!await fs.pathExists(currentPath)) {
      return res.status(404).json({ error: 'Mod not found' });
    }
    
    let newName;
    if (modName.endsWith('.disabled')) {
      newName = modName.replace(/\.disabled$/, '');
    } else {
      newName = modName + '.disabled';
    }

    const newPath = path.join(modsPath, newName);
    if (await fs.pathExists(newPath)) return res.status(409).json({ error: `"${newName}" already exists — delete one of the two copies.` });
    await fs.rename(currentPath, newPath);
    res.json({ message: 'Mod toggled', newName, enabled: !newName.endsWith('.disabled') });
  } catch (error) {
    res.status(500).json({ error: lockedMessage(error, id, 'mod') });
  }
});

app.delete('/api/servers/:id/mods/:modName', async (req, res) => {
  const { id, modName } = req.params;
  const modPath = path.join(INSTANCES_DIR, id, 'mods', modName);
  
  try {
    if (await fs.pathExists(modPath)) {
      await fs.remove(modPath);
      res.json({ message: 'Mod deleted' });
    } else {
      res.status(404).json({ error: 'Mod not found' });
    }
  } catch (error) {
    res.status(500).json({ error: lockedMessage(error, id, 'mod') });
  }
});

// Move every client-only mod out of mods/ into the client-mods stash. Non-destructive —
// the user can restore by hand from .minedash-client-mods/ if anything was a false positive.
app.post('/api/servers/:id/mods/clean-client-only', async (req, res) => {
  const { id } = req.params;
  const serverPath = path.join(INSTANCES_DIR, id);
  const modsPath = path.join(serverPath, 'mods');
  try {
    if (!await fs.pathExists(modsPath)) return res.json({ moved: [] });

    const servers = await getServers();
    const cfg = servers.find(s => s.id === id);
    const meta = await readModMetadata(modsPath);
    const files = (await fs.readdir(modsPath)).filter(f => f.endsWith('.jar') || f.endsWith('.jar.disabled'));
    // Refresh metadata so newly-installed mods get flagged correctly.
    await enrichModMetadata(modsPath, meta, files);

    const loaderMap = { forge: 'forge', neoforge: 'neoforge', fabric: 'fabric', quilt: 'quilt' };
    const serverLoader = loaderMap[cfg?.type] || null;
    const stashDir = clientModsStashDir(serverPath);
    // Mods other mods depend on are never "cleanable" — see computeModIssues.
    const protectedFiles = protectedModFilesSafe(modsPath, serverLoader);

    const moved = [];
    const kept = [];
    for (const f of files) {
      const baseKey = f.replace(/\.disabled$/, '');
      const m = meta[baseKey] || {};
      const issues = computeModIssues(f, m, cfg?.version || null, serverLoader, protectedFiles);
      if (issues.requiredByOther) { kept.push(f); continue; }
      if (!issues.clientOnly) continue;
      try {
        await fs.ensureDir(stashDir);
        await fs.move(path.join(modsPath, f), path.join(stashDir, f), { overwrite: true });
        moved.push(f);
      } catch (e) {
        console.warn(`[clean-client-only] couldn't move ${f}:`, e.message);
      }
    }
    res.json({ moved, kept });
  } catch (err) {
    console.error('[clean-client-only] failed:', err);
    res.status(500).json({ error: err.message || 'Failed to clean client-only mods' });
  }
});

// For every mod marked wrongVersion / wrongLoader, look up a compatible version on Modrinth
// for the server's MC + loader, delete the old jar, and install the replacement.
// Returns { repaired: [...], failed: [...] }.
app.post('/api/servers/:id/mods/repair-versions', async (req, res) => {
  const { id } = req.params;
  if (activeProcesses[id]) return res.status(409).json({ error: 'Stop the server before replacing mods.' });
  const serverPath = path.join(INSTANCES_DIR, id);
  const modsPath = path.join(serverPath, 'mods');
  try {
    if (!await fs.pathExists(modsPath)) return res.json({ repaired: [], failed: [] });

    const servers = await getServers();
    const cfg = servers.find(s => s.id === id);
    if (!cfg) return res.status(404).json({ error: 'Server not found' });

    const meta = await readModMetadata(modsPath);
    const files = (await fs.readdir(modsPath)).filter(f => f.endsWith('.jar') || f.endsWith('.jar.disabled'));
    await enrichModMetadata(modsPath, meta, files);

    const loaderMap = { forge: 'forge', neoforge: 'neoforge', fabric: 'fabric', quilt: 'quilt' };
    const serverLoader = loaderMap[cfg.type];
    const gameVersion = cfg.version;
    if (!serverLoader || !gameVersion) {
      return res.status(400).json({ error: 'Server has no loader/version set' });
    }

    const repaired = [];
    const failed = [];

    for (const f of files) {
      const baseKey = f.replace(/\.disabled$/, '');
      const m = meta[baseKey] || {};
      const issues = computeModIssues(f, m, gameVersion, serverLoader);
      if (!issues.wrongVersion && !issues.wrongLoader) continue;
      if (!m.projectId) {
        failed.push({ filename: f, reason: 'Not on Modrinth — replace manually' });
        continue;
      }
      try {
        const vParams = new URLSearchParams();
        vParams.set('game_versions', JSON.stringify([gameVersion]));
        vParams.set('loaders', JSON.stringify([serverLoader]));
        const vRes = await fetch(`${MODRINTH_API}/project/${m.projectId}/version?${vParams}`, { headers: MODRINTH_HEADERS });
        if (!vRes.ok) { failed.push({ filename: f, reason: 'Modrinth lookup failed' }); continue; }
        const versions = await vRes.json();
        if (!Array.isArray(versions) || versions.length === 0) {
          failed.push({ filename: f, reason: `No version compatible with ${serverLoader} ${gameVersion}` });
          continue;
        }
        const best = pickBestModrinthVersion(versions);
        if (!best) { failed.push({ filename: f, reason: 'No version returned' }); continue; }
        const file = best.files.find(x => x.primary) || best.files[0];
        if (!file) { failed.push({ filename: f, reason: 'No primary file in version' }); continue; }

        // Skip if the "new" file is the same as the old one (defensive — shouldn't happen
        // since we only got here because issues are flagged, but a malformed metadata
        // entry could trick us).
        if (file.filename === baseKey) {
          failed.push({ filename: f, reason: 'Already on the correct version' });
          continue;
        }

        // The replacement is downloaded and verified before the old jar moves,
        // and the old one is kept in the update backup rather than deleted.
        // A disabled jar stays disabled.
        const newFilename = f.endsWith('.disabled') ? file.filename + '.disabled' : file.filename;
        const staging = path.join(modsPath, `.${newFilename}.minedash-tmp`);
        await modrinthResolve.downloadVersionFile(file, staging, { headers: MODRINTH_HEADERS });
        await modCompat.replaceWithBackup({
          modsDir: modsPath, backupDir: path.join(serverPath, '.minedash-update-backup'),
          oldName: f, newName: newFilename, newJarPath: staging,
        });
        delete meta[baseKey];
        meta[file.filename] = {
          iconUrl: m.iconUrl || null,
          title: m.title || null,
          projectId: m.projectId,
          clientSide: m.clientSide || null,
          // serverSide may change between versions in theory; clear it so enrichment
          // re-fetches the project record next time.
        };
        repaired.push({ from: f, to: newFilename, title: m.title || file.filename });
      } catch (err) {
        failed.push({ filename: f, reason: err.message });
      }
    }

    if (repaired.length > 0) await writeModMetadata(modsPath, meta);
    res.json({ repaired, failed });
  } catch (err) {
    console.error('[repair-versions] failed:', err);
    res.status(500).json({ error: err.message || 'Failed to repair mod versions' });
  }
});

// ─── Mod updates (servers) ────────────────────────────────────────────────────
// The launcher has had per-mod update checking since v1.3.0; servers only had
// "repair versions", which replaces jars that are outright wrong for the loader
// or MC version but leaves a correct-but-stale mod alone. These two routes are
// the server-side equivalent of the launcher's check-updates / update-mods pair.
//
// Modrinth's /version_files/update endpoint does the matching: give it every
// jar's SHA1 plus the loader and game version, and it answers with the newest
// compatible version of whatever project each hash belongs to. Jars it doesn't
// recognise (CurseForge-only mods, hand-built jars) are simply absent from the
// response, which is right — we have no basis to offer an update for those.

app.post('/api/servers/:id/mods/check-updates', async (req, res) => {
  const { id } = req.params;
  const modsPath = path.join(INSTANCES_DIR, id, 'mods');

  const servers = await getServers();
  const cfg = servers.find(s => s.id === id);
  if (!cfg) return res.status(404).json({ error: 'Server not found' });

  const loaderMap = { forge: 'forge', neoforge: 'neoforge', fabric: 'fabric', quilt: 'quilt' };
  const serverLoader = loaderMap[cfg.type];
  const gameVersion = cfg.version;
  if (!serverLoader || !gameVersion) {
    return res.status(400).json({ error: 'This server has no mod loader — there are no mods to update.' });
  }
  if (!await fs.pathExists(modsPath)) return res.json({ updates: [], checked: 0 });

  // Disabled jars are included: someone who turned a mod off still wants to
  // know an update exists, and the update keeps the .disabled suffix.
  const files = (await fs.readdir(modsPath)).filter(f => /\.jar(\.disabled)?$/i.test(f) && !f.startsWith('.'));
  if (files.length === 0) return res.json({ updates: [], checked: 0 });

  const meta = await readModMetadata(modsPath);

  // Modrinth answers keyed by hash, so keep the reverse map. Two byte-identical
  // jars under different names collide here and the last one wins — harmless,
  // since they're the same mod and the loser surfaces on the next check.
  const hashToFile = new Map();
  await runWithConcurrency(files.map(f => async () => {
    try { hashToFile.set(await fileSha1(path.join(modsPath, f)), f); } catch {}
  }), 8);
  if (hashToFile.size === 0) return res.json({ updates: [], checked: 0 });

  // Only strictly newer releases come back — see modrinth-updates.js for why
  // the raw endpoint answer can be a downgrade.
  let found;
  try {
    found = await findModUpdates({
      api: MODRINTH_API, headers: MODRINTH_HEADERS,
      hashes: Array.from(hashToFile.keys()), loader: serverLoader, gameVersion,
    });
    connectivity.noteUpstreamSuccess();
  } catch (err) {
    if (err.status) {
      connectivity.noteUpstreamSuccess();
      return res.status(502).json({ error: err.message });
    }
    connectivity.noteUpstreamFailure(err);
    return res.status(502).json({ error: `Modrinth unreachable: ${err.message}` });
  }

  // Newest isn't the same as usable: each candidate jar is checked against the
  // installed mods and stepped back to the newest version that fits (and never
  // moved from a release to a beta). See mod-compat.js vetUpdates.
  const cacheDir = path.join(INSTANCES_DIR, id, '.minedash-update-cache');
  await modCompat.pruneCache(cacheDir);
  const candidates = Object.entries(found)
    .map(([sha1, { version: ver, installed }]) => ({ filename: hashToFile.get(sha1), newest: ver, installed }))
    .filter(c => c.filename);
  let vetted;
  try {
    vetted = await modCompat.vetUpdates({
      modsDir: modsPath, loader: serverLoader, side: 'server', gameVersion, candidates, cacheDir,
      api: MODRINTH_API, headers: MODRINTH_HEADERS,
    });
  } catch (err) {
    return res.status(502).json({ error: `Couldn't check update compatibility: ${err.message}` });
  }

  const updates = [];
  const held = [];
  for (const v of vetted) {
    const baseKey = v.filename.replace(/\.disabled$/, '');
    const m = meta[baseKey] || {};
    if (v.offer) {
      updates.push({
        filename: v.filename,
        title: m.title || baseKey,
        iconUrl: m.iconUrl || null,
        enabled: !v.filename.endsWith('.disabled'),
        projectId: v.offer.project_id,
        versionId: v.offer.id,
        versionNumber: v.offer.version_number,
        newFilename: v.file?.filename || null,
        datePublished: v.offer.date_published,
        heldBack: v.heldBack.filter(h => !/build$/.test(h.reason)),
      });
    } else if (!v.skip) {
      held.push({ filename: v.filename, title: m.title || baseKey, iconUrl: m.iconUrl || null, reason: v.reason });
    }
  }
  updates.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  held.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  res.json({ updates, held, checked: hashToFile.size });
});

const SERVER_MOD_LOADERS = { forge: 'forge', neoforge: 'neoforge', fabric: 'fabric', quilt: 'quilt' };

// Hooks for modCompat.repairMods on a server: which Modrinth project a jar is,
// and keeping .mod-metadata.json in step when a jar is swapped.
function serverModHooks(serverPath) {
  const modsPath = path.join(serverPath, 'mods');
  return {
    async projectFor(filename) {
      let projectId = null;
      try { projectId = (await readModMetadata(modsPath))[filename.replace(/\.disabled$/, '')]?.projectId || null; } catch (_) {}
      let version = null;
      try {
        version = await modrinthResolve.versionForSha1(await fileSha1(path.join(modsPath, filename)),
          { api: MODRINTH_API, headers: MODRINTH_HEADERS });
      } catch (_) {}
      if (version?.project_id) projectId = version.project_id;
      return projectId ? { projectId, version } : null;
    },
    async onReplaced({ from, to, version }) {
      const meta = await readModMetadata(modsPath);
      const fromKey = from.replace(/\.disabled$/, '');
      const toKey = to.replace(/\.disabled$/, '');
      const m = meta[fromKey] || {};
      if (fromKey !== toKey) delete meta[fromKey];
      meta[toKey] = {
        ...m,
        ...(version ? { projectId: version.project_id || m.projectId || null, gameVersions: version.game_versions || [], loaders: version.loaders || [] } : {}),
        lookedUp: true,
      };
      await writeModMetadata(modsPath, meta);
    },
  };
}

// Apply updates found above. Body: { updates: [{ filename, versionId }] }.
// Refuses while the server runs — swapping a jar out from under a live JVM
// leaves the running server on the old code and, on Windows, usually fails
// outright because the file is locked.
//
// A new version can need mods the old one didn't. After the swap the updated
// jars are run through mod-deps: anything they need that's sitting in the
// client-mod stash is restored, and whatever is still missing comes back as
// `missingDeps[]` for the Mods tab to offer (POST /mods/install-missing).
app.post('/api/servers/:id/mods/update', async (req, res) => {
  const { id } = req.params;
  if (activeProcesses[id]) {
    return res.status(409).json({ error: 'Stop the server before updating mods.' });
  }
  const requested = Array.isArray(req.body?.updates) ? req.body.updates : [];
  if (requested.length === 0) return res.status(400).json({ error: 'No updates supplied' });

  const serverPath = path.join(INSTANCES_DIR, id);
  const modsPath = path.join(serverPath, 'mods');
  if (!await fs.pathExists(modsPath)) return res.status(404).json({ error: 'This server has no mods folder' });
  const cfg = (await getServers()).find(s => s.id === id);
  if (!cfg) return res.status(404).json({ error: 'Server not found' });
  // Always the server's own loader: a universal jar declares different
  // dependencies per loader and only the running one's apply.
  const loader = SERVER_MOD_LOADERS[cfg.type] || cfg.type;
  const meta = await readModMetadata(modsPath);

  const updated = [];
  const failed = [];
  for (const u of requested) {
    // basename() so a crafted "filename" can't reach outside mods/.
    const oldName = typeof u?.filename === 'string' ? path.basename(u.filename) : '';
    const versionId = typeof u?.versionId === 'string' ? u.versionId : '';
    if (!oldName || !versionId || !/^[\w-]+$/.test(versionId)) {
      failed.push({ filename: oldName || '(unknown)', reason: 'Invalid update entry' });
      continue;
    }
    const wasDisabled = oldName.endsWith('.disabled');
    const oldBase = oldName.replace(/\.disabled$/, '');
    // A stale list (updated in another tab, or deleted since the check) would
    // otherwise drop a fresh jar in beside nothing — or beside the new one.
    if (!await fs.pathExists(path.join(modsPath, oldName))) {
      failed.push({ filename: oldName, reason: 'No longer installed — run the check again' });
      continue;
    }
    try {
      const vRes = await fetch(`${MODRINTH_API}/version/${versionId}`, { headers: MODRINTH_HEADERS });
      if (!vRes.ok) { failed.push({ filename: oldName, reason: `Version lookup failed (${vRes.status})` }); continue; }
      const ver = await vRes.json();
      const file = (ver.files || []).find(x => x.primary) || (ver.files || [])[0];
      if (!file?.url) { failed.push({ filename: oldName, reason: 'No downloadable file in version' }); continue; }

      const newBase = path.basename(file.filename);
      const newName = wasDisabled ? `${newBase}.disabled` : newBase;
      // Staged under a dot-name (invisible to the loader and to the analyzer),
      // SHA1-verified, and reusing the jar "Check updates" already downloaded.
      const tmpPath = path.join(modsPath, `.${newName}.minedash-tmp`);
      try {
        await modrinthResolve.downloadVersionFile(file, tmpPath, {
          headers: MODRINTH_HEADERS, cacheDir: path.join(serverPath, '.minedash-update-cache'),
        });
      } catch (e) {
        await fs.remove(tmpPath).catch(() => {});
        failed.push({ filename: oldName, reason: `${e.message} — try again` });
        continue;
      }

      // The new jar must fit beside everything else: no declared break, no
      // wrong version for another mod, and — the invariant in CLAUDE.md — no
      // other mod losing a dependency (a library split out, a renamed modid).
      // A new requirement of the new jar itself is fine; it comes back as
      // missingDeps below. A disabled jar isn't loaded, so it can't conflict.
      let bad = [];
      if (!wasDisabled) {
        try {
          const before = modDeps.analyzeModsDir(modsPath, loader);
          const after = modDeps.analyzeModsDir(modsPath, loader, { replace: { [oldName]: { file: newBase, path: tmpPath } } });
          bad = modCompat.blocking(modDeps.introducedProblems(before, after), newBase);
        } catch (e) { console.warn('[mod-deps] update pre-check failed:', e.message); }
      }
      if (bad.length > 0) {
        await fs.remove(tmpPath).catch(() => {});
        failed.push({ filename: oldName, reason: `${modDeps.describeProblem(bad[0])} — kept the current version` });
        continue;
      }

      // The old jar goes to .minedash-update-backup/ rather than being
      // deleted, so an update that breaks the server can be rolled back exactly.
      try {
        await modCompat.replaceWithBackup({
          modsDir: modsPath, backupDir: path.join(serverPath, '.minedash-update-backup'),
          oldName, newName, newJarPath: tmpPath,
        });
      } catch (e) {
        await fs.remove(tmpPath).catch(() => {});
        failed.push({ filename: oldName, reason: `Couldn't swap the jar: ${e.message}` });
        continue;
      }

      const m = meta[oldBase] || {};
      if (newBase !== oldBase) delete meta[oldBase];
      meta[newBase] = {
        ...m,
        projectId: ver.project_id || m.projectId || null,
        gameVersions: ver.game_versions || [],
        loaders: ver.loaders || [],
        lookedUp: true,
      };
      updated.push({ from: oldName, to: newName, title: m.title || newBase, versionNumber: ver.version_number });
    } catch (err) {
      failed.push({ filename: oldName, reason: err.message });
    }
  }

  if (updated.length > 0) await writeModMetadata(modsPath, meta);

  let restored = [];
  let missingDeps = [];
  if (updated.length > 0) {
    // The stash is local and exact (the jar a pack shipped), so prefer it over
    // a Modrinth search. Same helper that runs before every start.
    try { restored = restoreRequiredStashedMods(serverPath, loader); }
    catch (e) { console.warn('[mod-deps] post-update restore failed:', e.message); }
    try {
      missingDeps = modDeps.missingDepsOf(modsPath, loader, updated.map(u => u.to)).map(d => ({
        id: d.id,
        requiredBy: d.requiredBy.map(f => ({ filename: f, title: meta[f.replace(/\.disabled$/, '')]?.title || f })),
      }));
    } catch (e) { console.warn('[mod-deps] post-update scan failed:', e.message); }
  }
  res.json({ updated, failed, restored, missingDeps });
});

// Install mandatory dependencies that nothing in mods/ provides. Body:
// { modIds?: string[] } — omit to install everything that's missing. The IDs
// are intersected with what's *actually* missing right now, so a stale list
// (or a crafted one) can't pull arbitrary projects onto the server.
//
// Resolution goes through findAndInstallMissingDeps, the same validated path
// the crash auto-installer uses: a mod ID is not a Modrinth slug, so every
// candidate is checked for project type / loader / version and the downloaded
// jar must really declare the ID, or it's deleted and the next one tried.
app.post('/api/servers/:id/mods/install-missing', async (req, res) => {
  const { id } = req.params;
  const cfg = (await getServers()).find(s => s.id === id);
  if (!cfg) return res.status(404).json({ error: 'Server not found' });
  const loader = SERVER_MOD_LOADERS[cfg.type];
  if (!loader) return res.status(400).json({ error: 'This server has no mod loader.' });

  const serverPath = path.join(INSTANCES_DIR, id);
  const modsPath = path.join(serverPath, 'mods');
  let restored = [];
  try { restored = restoreRequiredStashedMods(serverPath, loader); } catch (_) {}

  const missingNow = () => {
    try { return modDeps.missingModIds(modsPath, loader); } catch (_) { return []; }
  };
  const wanted = Array.isArray(req.body?.modIds) ? new Set(req.body.modIds.map(String)) : null;
  const targets = missingNow().map(m => m.id).filter(mid => !wanted || wanted.has(mid));
  if (targets.length === 0) return res.json({ installed: [], restored, stillMissing: [] });

  // Mirror progress into the server console — resolving a handful of mods can
  // take a while, and the console is where the crash auto-installer talks too.
  const log = [];
  const appendLog = (text) => {
    log.push(text);
    if (!activeLogs[id]) activeLogs[id] = [];
    activeLogs[id].push(text);
    if (activeLogs[id].length > 500) activeLogs[id].shift();
    io.emit(`console_${id}`, text);
  };

  let installed = [];
  try {
    installed = await findAndInstallMissingDeps(targets, cfg, serverPath, appendLog);
    connectivity.noteUpstreamSuccess();
  } catch (err) {
    connectivity.noteUpstreamFailure(err);
    return res.status(502).json({ error: `Couldn't reach Modrinth: ${err.message}` });
  }
  const stillMissing = missingNow().filter(m => targets.includes(m.id)).map(m => m.id);
  res.json({ installed, restored, stillMissing, log });
});

// Multer's .array('modFile', 50) accepts multiple files appended under the
// same field name (what FormData does when you append more than once). A
// single-file call still works — req.files becomes a 1-element array. The
// modpack-extract path remains single-file because extracting two zips into
// the same dir would interleave their overrides unpredictably.
app.post('/api/servers/:id/mods/upload', upload.array('modFile', 50), async (req, res) => {
  const { id } = req.params;
  const files = req.files || [];
  const serverPath = path.join(INSTANCES_DIR, id);
  const modsPath = path.join(serverPath, 'mods');
  if (files.length === 0) return res.status(400).json({ error: 'No file uploaded' });

  try {
    await fs.ensureDir(modsPath);

    // Modpack extraction stays single-file — multi-zip would scramble overrides.
    if (req.body.isModpack === 'true') {
      if (files.length !== 1 || !files[0].originalname.endsWith('.zip')) {
        for (const f of files) await fs.remove(f.path).catch(() => {});
        return res.status(400).json({ error: 'Modpack import accepts exactly one .zip file' });
      }
      await extract(files[0].path, { dir: serverPath });
      await fs.remove(files[0].path);
      return res.json({ message: 'Modpack extracted successfully' });
    }

    // Per-file move with partial-success reporting so the UI can say e.g.
    // "12 mods uploaded, 1 failed" instead of failing the whole batch on
    // one bad file. Names matter on the server side because pre-existing
    // mods with the same filename get overwritten — intentional, the
    // common case is replacing a mod jar with a new version.
    const installed = [];
    const failed = [];
    for (const f of files) {
      try {
        // originalname is client-supplied in the multipart body — block any value
        // that would let path.join escape mods/ and overwrite an arbitrary file.
        if (isUnsafeSegment(f.originalname)) throw new Error('Invalid file name');
        await fs.move(f.path, path.join(modsPath, f.originalname), { overwrite: true });
        installed.push(f.originalname);
      } catch (err) {
        failed.push({ filename: f.originalname, reason: err.message });
        await fs.remove(f.path).catch(() => {});
      }
    }
    res.status(failed.length === 0 ? 200 : 207).json({
      message: `${installed.length} file(s) uploaded${failed.length ? `, ${failed.length} failed` : ''}`,
      installed,
      failed,
    });
  } catch (error) {
    console.error(error);
    for (const f of files) await fs.remove(f.path).catch(() => {});
    res.status(500).json({ error: 'Upload failed: ' + (error.message || error) });
  }
});

// Backups Endpoints
app.get('/api/servers/:id/backups', async (req, res) => {
  const { id } = req.params;
  const serverBackupsDir = path.join(BACKUPS_DIR, id);

  try {
    await fs.ensureDir(serverBackupsDir);
    const servers = await getServers();
    const cfg = servers.find(s => s.id === id);
    const pinned = new Set((cfg && cfg.pinnedBackups) || []);

    const files = await fs.readdir(serverBackupsDir);
    const backups = files.filter(f => f.endsWith('.zip')).map(f => {
      const stats = fs.statSync(path.join(serverBackupsDir, f));
      const isAuto = f.startsWith('auto-backup-');
      return {
        name: f,
        size: (stats.size / (1024 * 1024)).toFixed(2) + ' MB',
        sizeBytes: stats.size,
        date: stats.mtime,
        dateMs: stats.mtime.getTime(),
        type: isAuto ? 'auto' : 'manual',
        pinned: pinned.has(f),
      };
    });
    res.json(backups);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read backups' });
  }
});

// Toggle pin (protect from auto-cleanup pruning)
app.post('/api/servers/:id/backups/:backupName/pin', async (req, res) => {
  const { id, backupName } = req.params;
  const pinned = !!req.body?.pinned;
  if (!await fs.pathExists(path.join(BACKUPS_DIR, id, backupName))) return res.status(404).json({ error: 'Backup not found' });
  await updateServer(id, (s) => {
    const names = new Set(s.pinnedBackups || []);
    if (pinned) names.add(backupName); else names.delete(backupName);
    s.pinnedBackups = [...names];
  });
  res.json({ pinned });
});

// Rename a backup file. Keeps pinnedBackups in sync.
app.post('/api/servers/:id/backups/:backupName/rename', async (req, res) => {
  try {
    const { id, backupName } = req.params;
    const { newName } = req.body;

    if (typeof newName !== 'string' || !newName.trim()) {
      return res.status(400).json({ error: 'newName is required' });
    }
    // Sanitize: strip path separators, illegal Windows chars; force .zip
    let safe = newName.trim().replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ');
    if (!safe.toLowerCase().endsWith('.zip')) safe += '.zip';
    if (safe.length === 0 || safe === '.zip') {
      return res.status(400).json({ error: 'Invalid backup name' });
    }
    if (safe === backupName) return res.json({ name: safe });

    const dir = path.join(BACKUPS_DIR, id);
    const oldPath = path.join(dir, backupName);
    const newPath = path.join(dir, safe);

    if (!await fs.pathExists(oldPath)) return res.status(404).json({ error: 'Backup not found' });
    if (await fs.pathExists(newPath)) return res.status(409).json({ error: 'A backup with that name already exists' });

    await fs.move(oldPath, newPath);

    // Keep pinnedBackups in sync if the renamed file was pinned
    const cfg = (await getServers()).find(s => s.id === id);
    if (cfg?.pinnedBackups?.includes(backupName)) {
      await updateServer(id, (s) => {
        s.pinnedBackups = (s.pinnedBackups || []).map(n => (n === backupName ? safe : n));
      });
    }

    res.json({ name: safe });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/servers/:id/backups', async (req, res) => {
  const { id } = req.params;
  const backupName = `backup-${Date.now()}.zip`;
  try {
    await createBackup(id, backupName, 9);
  } catch (err) {
    console.error('Backup failed:', err);
    const full = err.code === 'ENOSPC' ? 'the drive is full' : err.message;
    throw err.status ? err : httpError(500, `Failed to create backup: ${full}`);
  }
  serverLog(id, `\n[Backup] Successfully created ${backupName}\n`);
  res.json({ message: 'Backup created', name: backupName });
});

app.delete('/api/servers/:id/backups/:backupName', async (req, res) => {
  const { id, backupName } = req.params;
  const backupPath = path.join(BACKUPS_DIR, id, backupName);

  try {
    if (await fs.pathExists(backupPath)) {
      await fs.remove(backupPath);
      res.json({ message: 'Backup deleted' });
    } else {
      res.status(404).json({ error: 'Backup not found' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete backup' });
  }
});

// Backup Download Endpoint
app.get('/api/servers/:id/backups/:backupName/download', async (req, res) => {
  const { id, backupName } = req.params;
  const backupPath = path.join(BACKUPS_DIR, id, backupName);
  if (!await fs.pathExists(backupPath)) return res.status(404).json({ error: 'Backup not found' });
  // res.download handles non-ASCII names and read errors; `allow` because the
  // data folder itself may sit under a dot-folder.
  res.download(backupPath, backupName, { dotfiles: 'allow' });
});

// Backup Restore Endpoint
app.post('/api/servers/:id/backups/:backupName/restore', async (req, res) => {
  const { id, backupName } = req.params;
  const backupPath = path.join(BACKUPS_DIR, id, backupName);
  const serverPath = path.join(INSTANCES_DIR, id);
  if (!await fs.pathExists(backupPath)) return res.status(404).json({ error: 'Backup not found' });
  if (busyServers.has(id)) return res.status(409).json({ error: `This server is ${busyServers.get(id)}.` });
  if (startingServers.has(id)) return res.status(409).json({ error: 'This server is starting. Try again in a moment.' });

  const tmpDir = `${serverPath}_restore_tmp`;
  const oldDir = `${serverPath}_restore_old`;
  busyServers.set(id, 'being restored from a backup');
  let wasRunning = false;
  try {
    wasRunning = !!activeProcesses[id];
    // Never touch the files of a server that's still up.
    if (!await stopAndWait(id, 60000)) {
      throw httpError(409, "The server didn't stop, so nothing was restored. Stop it (or use Force stop) and try again.");
    }
    serverLog(id, `\n[MineDash] Restoring backup ${backupName}...\n`);

    // Extract beside the server first, then swap folders. The current files are
    // only let go once the restored ones are in place — clearing the folder and
    // copying into it lost everything when the drive filled up halfway.
    await removeWithRetry(tmpDir);
    await fs.ensureDir(tmpDir);
    await extract(backupPath, { dir: tmpDir });
    await removeWithRetry(oldDir);
    const hadFiles = await fs.pathExists(serverPath);
    if (hadFiles) await fs.rename(serverPath, oldDir);
    try { await fs.rename(tmpDir, serverPath); }
    catch (err) {
      if (hadFiles) await fs.rename(oldDir, serverPath);
      throw err;
    }
    removeWithRetry(oldDir).catch(() => {}); // cleaned up at the next start otherwise
    serverLog(id, `[MineDash] Backup restored successfully!\n`);
    io.emit('server_worlds_changed', { serverId: id, reason: 'restore' });
  } catch (error) {
    console.error('Restore failed:', error);
    await fs.remove(tmpDir).catch(() => {});
    serverLog(id, `[MineDash] Restore failed: ${error.message}\n`);
    if (error.status) throw error;
    const why = ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)
      ? "another program has the server's folder open. Close it (Explorer, an editor) and try again"
      : error.code === 'ENOSPC' ? 'the drive is full' : error.message;
    throw httpError(500, `Couldn't restore the backup: ${why}. Your server's current files weren't changed.`);
  } finally {
    busyServers.delete(id);
  }

  if (wasRunning) launchServer(id).catch(err => serverLog(id, `[MineDash] Couldn't restart: ${err.message}\n`));
  res.json({ message: 'Backup restored successfully', wasRunning });
});

// Network Info Endpoint (for Radmin VPN / LAN hosting)
app.get('/api/network', (req, res) => {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        addresses.push({
          name: name,
          ip: addr.address,
          netmask: addr.netmask,
          // Not any "VPN": NordVPN's address was offered to friends as Radmin's.
          isRadmin: name.toLowerCase().includes('radmin'),
          isHamachi: name.toLowerCase().includes('hamachi'),
        });
      }
    }
  }
  
  addresses.sort((a, b) => {
    if (a.isRadmin && !b.isRadmin) return -1;
    if (!a.isRadmin && b.isRadmin) return 1;
    if (a.isHamachi && !b.isHamachi) return -1;
    if (!a.isHamachi && b.isHamachi) return 1;
    return 0;
  });
  
  res.json({ addresses });
});

async function getFolderSize(dir) {
  let size = 0;
  try {
    const files = await fs.readdir(dir, { withFileTypes: true });
    for (const file of files) {
      if (file.name === 'dummy.js') continue;
      const p = path.join(dir, file.name);
      if (file.isDirectory()) {
        size += await getFolderSize(p);
      } else {
        const stats = await fs.stat(p);
        size += stats.size;
      }
    }
  } catch (err) {
    // Ignore errors for unreadable files
  }
  return size;
}

// Storage Endpoint
// The recursive walk is expensive on modded instances (tens of thousands of
// world/library files), so results are cached briefly and concurrent requests
// share one in-flight walk.
const folderSizeCache = {}; // id -> { size, at } | { promise }
const FOLDER_SIZE_TTL_MS = 15000;
app.get('/api/servers/:id/storage', async (req, res) => {
  const { id } = req.params;
  const serverPath = path.join(INSTANCES_DIR, id);
  if (!fs.existsSync(serverPath)) return res.json({ size: '0 MB' });

  const cached = folderSizeCache[id];
  if (cached?.size !== undefined && Date.now() - cached.at < FOLDER_SIZE_TTL_MS) {
    return res.json({ size: cached.size });
  }
  if (cached?.promise) {
    return res.json({ size: await cached.promise });
  }

  const promise = getFolderSize(serverPath).then((sizeBytes) => {
    const size = (sizeBytes / (1024 * 1024)).toFixed(2) + ' MB';
    folderSizeCache[id] = { size, at: Date.now() };
    return size;
  });
  folderSizeCache[id] = { promise };
  res.json({ size: await promise });
});

// Properties Endpoints
app.get('/api/servers/:id/properties', async (req, res) => {
  const { id } = req.params;
  const propPath = path.join(INSTANCES_DIR, id, 'server.properties');
  try {
    if (!fs.existsSync(propPath)) return res.json({});
    const content = await fs.readFile(propPath, 'utf8');
    const props = {};
    content.split('\n').forEach(line => {
      line = line.trim();
      if (line && !line.startsWith('#')) {
        const [k, ...v] = line.split('=');
        // Show "§" and "é" as themselves, not as the \u00A7 Minecraft writes.
        // Other escapes (minecraft\:normal) stay as they are in the file.
        props[k.trim()] = v.join('=').trimStart().replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
      }
    });
    res.json(props);
  } catch (err) {
    res.status(500).json({ error: 'Failed to read properties' });
  }
});

app.put('/api/servers/:id/properties', async (req, res) => {
  const { id } = req.params;
  // Values are escaped to ASCII: Minecraft before 1.20.2 reads this file as
  // Latin-1, which turned a UTF-8 "§6Hello" MOTD into "Â§6Hello". \uXXXX reads
  // the same on every version. A newline would start a new property.
  const newProps = {};
  for (const [k, v] of Object.entries(req.body && typeof req.body === 'object' ? req.body : {})) {
    if (!/^[\w.-]+$/.test(k)) continue;
    newProps[k] = String(v ?? '').replace(/[\r\n]+/g, ' ')
      .replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  }
  const propPath = path.join(INSTANCES_DIR, id, 'server.properties');
  try {
    let content = '';
    if (fs.existsSync(propPath)) {
      content = await fs.readFile(propPath, 'utf8');
    }
    const lines = content.split('\n');
    const outputLines = [];
    const existingKeys = new Set();

    for (let line of lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const key = trimmed.split('=')[0].trim();
        existingKeys.add(key);
        if (newProps[key] !== undefined) {
          outputLines.push(`${key}=${newProps[key]}`);
        } else {
          outputLines.push(line);
        }
      } else {
        if (line || outputLines.length > 0) outputLines.push(line);
      }
    }
    
    for (const key in newProps) {
      if (!existingKeys.has(key)) {
        outputLines.push(`${key}=${newProps[key]}`);
      }
    }

    // Temp-then-rename: a half-written server.properties is a server that
    // starts on defaults, with a new world.
    await fs.outputFile(`${propPath}.tmp`, outputLines.join('\n'));
    await fs.move(`${propPath}.tmp`, propPath, { overwrite: true });
    res.json({ message: 'Properties updated' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to write properties' });
  }
});

// Regenerate world — deletes world folders and optionally sets a new seed
app.post('/api/servers/:id/regenerate-world', async (req, res) => {
  const { id } = req.params;
  const seedValue = String(req.body?.seed ?? '').replace(/[\r\n]/g, '').trim();
  if (!(await getServers()).some(s => s.id === id)) return res.status(404).json({ error: 'Server not found' });
  if (serverIsRunning(id)) {
    return res.status(409).json({ error: 'Stop the server before regenerating the world.' });
  }

  const serverPath = path.join(INSTANCES_DIR, id);
  const propPath = path.join(serverPath, 'server.properties');
  // Same reading of level-name as the Worlds tab. An empty value used to match
  // the next line of the file instead.
  const levelName = await serverWorlds.readLevelName(serverPath);
  if (isUnsafeSegment(levelName)) return res.status(400).json({ error: `level-name "${levelName}" isn't a folder MineDash can delete.` });

  // Delete world folders (vanilla stores all dims in one folder; Bukkit splits
  // them). A failure is reported — claiming success left the old world in place.
  try {
    for (const folder of [levelName, `${levelName}_nether`, `${levelName}_the_end`]) {
      await fs.remove(path.join(serverPath, folder));
    }
  } catch (err) {
    return res.status(500).json({ error: `Couldn't delete the world: ${lockedMessage(err, id, 'world')}` });
  }

  let lines = [];
  try { lines = (await fs.readFile(propPath, 'utf8')).split(/\r?\n/); } catch (_) { /* never started */ }
  const at = lines.findIndex(l => /^level-seed\s*=/.test(l));
  if (at === -1) lines.push(`level-seed=${seedValue}`); else lines[at] = `level-seed=${seedValue}`;
  await fs.outputFile(propPath, lines.join('\n'));

  // Purge BlueMap's rendered tiles + render-state so the new world renders from
  // scratch instead of showing the old world's map. The config (port,
  // accept-download) lives in config/bluemap or plugins/BlueMap and is left intact;
  // the render data + webroot both live under <server>/bluemap/.
  await fs.remove(path.join(serverPath, 'bluemap')).catch(() => {});
  io.emit('server_worlds_changed', { serverId: id, reason: 'regenerate' });
  res.json({ success: true });
});

// General Settings Endpoint
app.put('/api/servers/:id/general', async (req, res) => {
  const { id } = req.params;
  const { customUrl, minRam, maxRam, elybySkins } = req.body || {};
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  // Reaches the JVM command line as -Xmx<value>.
  for (const ram of [minRam, maxRam]) {
    if (ram && !/^\d{1,6}[GgMm]$/.test(ram)) return res.status(400).json({ error: 'Invalid memory size' });
  }
  const cfg = await updateServer(id, (s, servers) => {
    if (name) { assertNameFree(servers, name, id); s.name = name; }
    if (customUrl !== undefined) s.customUrl = customUrl;
    if (minRam) s.minRam = minRam;
    if (maxRam) s.maxRam = maxRam;
    // Server-side Ely.by skins toggle (applied on next start via authlib-injector).
    if (typeof elybySkins === 'boolean') s.elybySkins = elybySkins;
  });
  // Forge/NeoForge read the heap from user_jvm_args.txt, not our spawn args.
  if (minRam || maxRam) applyServerRamToJvmArgs(path.join(INSTANCES_DIR, id), cfg.minRam, cfg.maxRam);
  res.json({ message: 'Settings updated' });
});

// Icon Serve Endpoint
app.get('/api/servers/:id/icon.png', async (req, res) => {
  const { id } = req.params;
  const iconPath = path.join(INSTANCES_DIR, id, 'server-icon.png');
  
  try {
    if (await fs.pathExists(iconPath)) {
      res.sendFile(iconPath, { dotfiles: 'allow' });
    } else {
      // Return a default 1x1 transparent PNG to avoid 404 errors
      res.status(404).end();
    }
  } catch (err) {
    res.status(500).end();
  }
});

// Icon Upload Endpoint
app.post('/api/servers/:id/icon', upload.single('icon'), async (req, res) => {
  const { id } = req.params;
  const serverPath = path.join(INSTANCES_DIR, id);
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  
  try {
    await fs.ensureDir(serverPath);
    const destPath = path.join(serverPath, 'server-icon.png');
    await fs.move(req.file.path, destPath, { overwrite: true });
    // Part of the image URL everywhere it's shown, so the new one appears.
    await updateServer(id, (s) => { s.iconUpdatedAt = Date.now(); });
    res.json({ message: 'Icon updated successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Icon upload failed' });
  }
});

// ─── Modrinth API Proxy ─────────────────────────────────────────
const MODRINTH_API = 'https://api.modrinth.com/v2';
const MODRINTH_HEADERS = { 'User-Agent': 'MineDash/1.0 (local server manager)' };

function sendModrinthError(res, status) {
  res.status(status === 404 ? 404 : 502).json({
    error: status === 429 ? 'Modrinth is rate-limiting this PC. Wait a minute and try again.'
      : status === 404 ? 'Not found on Modrinth'
        : `Modrinth returned an error (${status})`,
  });
}

// Search mods on Modrinth
app.get('/api/modrinth/search', async (req, res) => {
  try {
    const { query, limit, offset, projectType, sort } = req.query;
    // gameVersion / loader / category accept either a single string ("1.21")
    // or repeated query params (?gameVersion=1.21&gameVersion=1.20.1). Each
    // value within a single field becomes an OR group inside the Modrinth
    // facets array; separate fields are AND'd together. This is what powers
    // the Browse filter rail's multi-select chips.
    const multi = (name) => {
      const all = req.query[name];
      if (Array.isArray(all)) return all.filter(Boolean);
      return all ? [all] : [];
    };
    const facets = [[`project_type:${projectType || 'mod'}`]];
    const gvs = multi('gameVersion');
    if (gvs.length) facets.push(gvs.map(v => `versions:${v}`));
    const lds = multi('loader');
    if (lds.length) facets.push(lds.map(v => `categories:${v}`));
    const cats = multi('category');
    if (cats.length) facets.push(cats.map(v => `categories:${v}`));

    const ALLOWED_SORTS = ['relevance', 'downloads', 'follows', 'newest', 'updated'];
    const sortIndex = ALLOWED_SORTS.includes(sort) ? sort : 'relevance';

    const params = new URLSearchParams({
      query: query || '',
      limit: limit || '20',
      offset: offset || '0',
      index: sortIndex,
      facets: JSON.stringify(facets)
    });

    const response = await fetch(`${MODRINTH_API}/search?${params}`, { headers: MODRINTH_HEADERS });
    connectivity.noteUpstreamSuccess();
    // Passing an error body on as a 200 left the UI with no `hits` to show.
    if (!response.ok) return sendModrinthError(res, response.status);
    res.json(await response.json());
  } catch (error) {
    console.error('Modrinth search error:', error);
    connectivity.noteUpstreamFailure(error);
    res.status(connectivity.isOnline() ? 500 : 503).json({
      error: connectivity.isOnline() ? 'Failed to search Modrinth' : 'No internet connection',
      offline: !connectivity.isOnline(),
    });
  }
});

// Get versions of a specific project filtered by game version + loader
app.get('/api/modrinth/project/:id/versions', async (req, res) => {
  try {
    const { id } = req.params;
    const { gameVersion, loader } = req.query;
    const params = new URLSearchParams();
    if (gameVersion) params.set('game_versions', JSON.stringify([gameVersion]));
    if (loader) params.set('loaders', JSON.stringify([loader]));

    const response = await fetch(`${MODRINTH_API}/project/${encodeURIComponent(id)}/version?${params}`, { headers: MODRINTH_HEADERS });
    if (!response.ok) return sendModrinthError(res, response.status);
    res.json(await response.json());
  } catch (error) {
    console.error('Modrinth versions error:', error);
    res.status(500).json({ error: 'Failed to get project versions' });
  }
});

// Modrinth tag/category list — used by the Browse filter rail to populate the
// category multi-select. Cached for an hour because the list rarely changes
// and Modrinth has a 300 req/min global rate limit shared with search.
let categoriesCache = { at: 0, data: null };
app.get('/api/modrinth/categories', async (_req, res) => {
  try {
    if (categoriesCache.data && Date.now() - categoriesCache.at < 60 * 60 * 1000) {
      return res.json(categoriesCache.data);
    }
    const r = await fetch(`${MODRINTH_API}/tag/category`, { headers: MODRINTH_HEADERS });
    const d = await r.json();
    if (!r.ok) throw new Error('Modrinth /tag/category returned ' + r.status);
    categoriesCache = { at: Date.now(), data: d };
    res.json(d);
  } catch (err) {
    console.error('Modrinth categories error:', err);
    res.status(500).json({ error: 'Failed to fetch categories' });
  }
});

// Full Modrinth project metadata (body markdown, gallery, license, links,
// donation_urls, organization, monetization_status, published/updated).
// Used by the launcher's ProjectDetailModal. Cached briefly so opening the
// same modal twice in a session doesn't repeatedly hit the API.
const projectCache = new Map(); // id -> { at, data }
app.get('/api/modrinth/project/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const cached = projectCache.get(id);
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) {
      return res.json(cached.data);
    }
    const r = await fetch(`${MODRINTH_API}/project/${encodeURIComponent(id)}`, { headers: MODRINTH_HEADERS });
    const d = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: d?.description || `Modrinth returned ${r.status}` });
    projectCache.set(id, { at: Date.now(), data: d });
    res.json(d);
  } catch (err) {
    console.error('Modrinth project fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch project' });
  }
});

// Resolved dependency tree for a project. Modrinth returns { projects[],
// versions[] } where projects are the dep's full project metadata and
// versions are recommended versions per dep. Used by the Dependencies tab in
// the ProjectDetailModal so users can see what a mod pulls in before installing.
app.get('/api/modrinth/project/:id/dependencies', async (req, res) => {
  const { id } = req.params;
  try {
    const r = await fetch(`${MODRINTH_API}/project/${encodeURIComponent(id)}/dependencies`, { headers: MODRINTH_HEADERS });
    const d = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: d?.description || `Modrinth returned ${r.status}` });
    res.json(d);
  } catch (err) {
    console.error('Modrinth dependencies fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch dependencies' });
  }
});

// Recursively fetch and install required Modrinth dependencies.
// `meta` is the live metadata object — caller must write it to disk after this returns.
async function resolveAndInstallDeps(depProjectIds, gameVersion, loader, modsPath, meta, visited, depth = 0) {
  if (depth > 4) return []; // Guard against pathological dep trees
  const installed = [];

  for (const projectId of depProjectIds) {
    if (visited.has(projectId)) continue;
    visited.add(projectId);

    // Skip if already installed (tracked via projectId in metadata)
    const alreadyInstalled = Object.values(meta).some(m => m.projectId === projectId);
    if (alreadyInstalled) continue;

    try {
      // Fetch compatible versions from Modrinth
      const params = new URLSearchParams();
      if (gameVersion) params.set('game_versions', JSON.stringify([gameVersion]));
      if (loader) params.set('loaders', JSON.stringify([loader]));
      const vRes = await fetch(`${MODRINTH_API}/project/${projectId}/version?${params}`, { headers: MODRINTH_HEADERS });
      if (!vRes.ok) continue;
      const versions = await vRes.json();
      if (!Array.isArray(versions) || versions.length === 0) continue;

      const best = pickBestModrinthVersion(versions);
      if (!best) continue;
      const file = best.files.find(f => f.primary) || best.files[0];
      if (!file) continue;

      // Download the dep file
      const dlRes = await fetch(file.url, { headers: MODRINTH_HEADERS });
      if (!dlRes.ok) continue;
      const buffer = Buffer.from(await dlRes.arrayBuffer());
      // The mod may be here already with no metadata (it came in a modpack, or
      // was copied in by hand). A second jar of it stops the server starting.
      const staging = path.join(modsPath, `.${path.basename(file.filename)}.minedash-tmp`);
      await fs.writeFile(staging, buffer);
      const { ownIds } = modDeps.readJarModInfo(staging, loader);
      if (ownIds.length > 0 && modDeps.scanModsDir(modsPath, loader).provided.has(ownIds[0])) {
        await fs.remove(staging).catch(() => {});
        continue;
      }
      await fs.move(staging, path.join(modsPath, path.basename(file.filename)), { overwrite: true });

      // Fetch project info for icon + title
      let iconUrl = null, title = file.filename;
      try {
        const pRes = await fetch(`${MODRINTH_API}/project/${projectId}`, { headers: MODRINTH_HEADERS });
        if (pRes.ok) { const p = await pRes.json(); iconUrl = p.icon_url || null; title = p.title || file.filename; }
      } catch (_) {}

      meta[file.filename] = { iconUrl, title, projectId };
      installed.push({ filename: file.filename, title });
      console.log(`[MineDash Deps] Auto-installed dep: ${title} (${file.filename})`);

      // Recurse on this dep's own required dependencies
      const subDeps = (best.dependencies || [])
        .filter(d => d.dependency_type === 'required' && d.project_id)
        .map(d => d.project_id);
      if (subDeps.length > 0) {
        const sub = await resolveAndInstallDeps(subDeps, gameVersion, loader, modsPath, meta, visited, depth + 1);
        installed.push(...sub);
      }
    } catch (err) {
      console.error(`[MineDash Deps] Failed to install dep ${projectId}:`, err.message);
    }
  }
  return installed;
}

// Download and install a mod from Modrinth directly into server's mods folder
app.post('/api/servers/:serverId/mods/install-modrinth', async (req, res) => {
  const { serverId } = req.params;
  const { url, filename, iconUrl, title, projectId, gameVersion, loader, dependencies, serverSide, force } = req.body;

  if (!url || !filename) return res.status(400).json({ error: 'url and filename are required' });
  // Body-supplied, and joined onto mods/ — "../../x" would write anywhere.
  if (isUnsafeSegment(filename)) return res.status(400).json({ error: 'Invalid filename' });

  const modsPath = path.join(INSTANCES_DIR, serverId, 'mods');

  // Warn about client-only mods unless explicitly overridden. NeoForge/Forge dedicated
  // servers crash during mod construction the moment a client-only mod touches a
  // client-only class (e.g. net.minecraft.client.gui.screens.Screen), so a "client-only
  // on a server" mistake takes down the entire server, not just the offending mod.
  //
  // Exception: if an installed mod declares this one as a mandatory dependency, the
  // server needs it *more* than it fears it — Modrinth flags plenty of hard deps
  // (Athena, Fusion, …) as server_side: unsupported. Warning there would be telling
  // the user not to install the mod their server is refusing to boot without.
  if (serverSide === 'unsupported' && !force) {
    let neededByInstalled = false;
    try {
      const missing = modDeps.missingModIds(modsPath, loader).map(x => x.id);
      // Match on the Modrinth slug/project id and on the title — we don't have
      // the jar yet, so this is the best evidence available before download.
      const candidates = [projectId, title, filename]
        .filter(Boolean)
        .map(x => String(x).toLowerCase().replace(/[^a-z0-9]/g, ''));
      neededByInstalled = missing.some(id => {
        const norm = id.replace(/[^a-z0-9]/g, '');
        return candidates.some(c => c === norm || c.startsWith(norm) || norm.startsWith(c));
      });
    } catch (_) { /* dependency scan is advisory only */ }

    if (!neededByInstalled) {
      return res.status(409).json({
        error: `${title || filename} is marked client-only by its author. Installing it on a dedicated server will likely crash on startup.`,
        clientOnly: true,
      });
    }
  }

  const serverPath = path.join(INSTANCES_DIR, serverId);
  const stagingPath = path.join(serverPath, '.minedash-update-cache', `install-${Date.now()}-${filename}`);
  try {
    await fs.ensureDir(modsPath);

    // Download beside the mods folder first: if this is another version of a
    // mod that's already installed ("Change version"), the old jar is swapped
    // out below instead of being left next to the new one.
    const response = await fetch(url, { headers: MODRINTH_HEADERS });
    if (!response.ok) throw new Error(`Download failed: ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    await fs.outputFile(stagingPath, buffer);

    const meta = await readModMetadata(modsPath);
    const baseOf = (f) => f.replace(/\.disabled$/i, '');
    const copies = await modCompat.otherCopiesOf({
      dir: modsPath, newName: filename, newJarPath: stagingPath, projectId,
      projectIdOf: (f) => meta[baseOf(f)]?.projectId || null,
      loader, side: 'server',
    });
    if (copies.length > 0 && activeProcesses[serverId]) {
      await fs.remove(stagingPath).catch(() => {});
      return res.status(409).json({ error: 'Stop the server to change a mod\'s version — the running server holds the current jar open.' });
    }
    const replaced = await modCompat.installReplacingCopies({
      dir: modsPath, backupDir: path.join(serverPath, '.minedash-update-backup'),
      stagingPath, newName: filename, copies,
    });
    for (const f of replaced) delete meta[baseOf(f)];

    // Persist metadata and resolve required dependencies
    meta[filename] = {
      iconUrl: iconUrl || null,
      title: title || null,
      projectId: projectId || null,
      // The user clicked through the client-only warning. Record that so no
      // later cleanup pass quietly undoes their decision on the next start.
      ...(force ? { userForced: true } : {}),
    };

    let depsInstalled = [];
    if (Array.isArray(dependencies) && dependencies.length > 0) {
      const visited = new Set([projectId].filter(Boolean));
      depsInstalled = await resolveAndInstallDeps(dependencies, gameVersion, loader, modsPath, meta, visited);
    }

    await writeModMetadata(modsPath, meta);
    res.json({ message: 'Mod installed', filename, depsInstalled, replaced });
  } catch (error) {
    await fs.remove(stagingPath).catch(() => {});
    console.error('Modrinth install error:', error);
    res.status(500).json({ error: 'Failed to install mod: ' + error.message });
  }
});

// ── Datapacks ──────────────────────────────────────────────────────────────────

// Datapacks belong to a world — the one the server loads, which stopped always
// being "world" once servers could switch worlds.
async function datapacksDir(serverId) {
  const serverPath = path.join(INSTANCES_DIR, serverId);
  const level = await serverWorlds.readLevelName(serverPath);
  return path.join(serverPath, isUnsafeSegment(level) ? 'world' : level, 'datapacks');
}

app.get('/api/servers/:serverId/datapacks', async (req, res) => {
  const datapacksPath = await datapacksDir(req.params.serverId);
  try {
    await fs.ensureDir(datapacksPath);
    const files = await fs.readdir(datapacksPath);
    const result = await Promise.all(
      files.filter(f => f.endsWith('.zip')).map(async name => {
        try {
          const { size } = await fs.stat(path.join(datapacksPath, name));
          const mb = size / 1048576;
          return { name, size: mb < 1 ? (size / 1024).toFixed(1) + ' KB' : mb.toFixed(1) + ' MB' };
        } catch { return { name, size: '?' }; }
      })
    );
    res.json(result);
  } catch { res.json([]); }
});

app.post('/api/servers/:serverId/datapacks/install-modrinth', async (req, res) => {
  const { url, filename, iconUrl, title, projectId } = req.body;
  if (!url || !filename) return res.status(400).json({ error: 'url and filename are required' });
  // filename is body-supplied (serverId is validated by the :serverId param guard).
  if (isUnsafeSegment(filename)) return res.status(400).json({ error: 'Invalid name' });
  // .jar files are Fabric mods, not valid datapacks — redirect to mods/ folder
  const isJar = filename.toLowerCase().endsWith('.jar');
  const destDir = isJar
    ? path.join(INSTANCES_DIR, req.params.serverId, 'mods')
    : await datapacksDir(req.params.serverId);
  try {
    await fs.ensureDir(destDir);
    const response = await fetch(url, { headers: MODRINTH_HEADERS });
    if (!response.ok) throw new Error(`Download failed: ${response.status}`);
    await fs.writeFile(path.join(destDir, filename), Buffer.from(await response.arrayBuffer()));
    res.json({ message: isJar ? 'Installed to mods (jar-based datapack)' : 'Datapack installed', filename, installedToMods: isJar });
  } catch (error) {
    res.status(500).json({ error: 'Failed to install datapack: ' + error.message });
  }
});

app.delete('/api/servers/:serverId/datapacks/:filename', async (req, res) => {
  const filePath = path.join(await datapacksDir(req.params.serverId), req.params.filename);
  try {
    await fs.remove(filePath);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete datapack: ' + error.message });
  }
});

app.post('/api/servers/:serverId/open-folder', async (req, res) => {
  const serverPath = path.join(INSTANCES_DIR, req.params.serverId);
  if (!await fs.pathExists(serverPath)) return res.status(404).json({ error: 'Folder not found' });
  const opener = { win32: 'explorer', darwin: 'open' }[process.platform] || 'xdg-open';
  spawn(opener, [serverPath], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  res.json({ success: true });
});

// ───────────────────────────────────────────────────────────────────────────────

// Install a modpack from Modrinth — downloads .mrpack, parses manifest, installs all mods
// Emit a progress event on the per-session channel. Same shape the launcher
// modpack installer uses (event: status|progress|done|error), so the frontend
// install-progress UI can read either source with the same handler.
function emitServerModpack(sessionId, event, data = {}) {
  if (sessionId) io.emit(`modpack_install_${sessionId}`, { event, ...data });
}

// Run the actual mrpack download + install. Pulled out of the request handler
// so the handler can return a sessionId immediately and the install can stream
// progress over the socket while the user watches a fill bar.
async function runServerModpackInstall({ sessionId, serverId, url, filename }) {
  const serverDir = path.join(INSTANCES_DIR, serverId);
  const modsPath = path.join(serverDir, 'mods');
  const tempPath = path.join(serverDir, '_temp_modpack.mrpack');

  try {
    await fs.ensureDir(modsPath);

    emitServerModpack(sessionId, 'status', { message: 'Downloading modpack…' });
    const response = await fetch(url, { headers: MODRINTH_HEADERS });
    if (!response.ok) throw new Error(`Download failed: ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    await fs.writeFile(tempPath, buffer);

    const zip = new AdmZip(tempPath);
    const manifestEntry = zip.getEntry('modrinth.index.json');
    if (!manifestEntry) throw new Error('Invalid modpack: no modrinth.index.json found');
    const manifest = JSON.parse(manifestEntry.getData().toString('utf8'));
    const files = manifest.files || [];

    // Pre-filter the file list so the progress total reflects what we'll
    // actually attempt — anything obviously broken (no downloads / bad path)
    // is dropped before we start counting toward the total.
    const eligible = files.filter(f => Array.isArray(f.downloads) && f.downloads.length > 0);
    const overrideEntries = zip.getEntries().filter(e =>
      !e.isDirectory &&
      (e.entryName.startsWith('overrides/') || e.entryName.startsWith('server-overrides/'))
    );
    const clientOverrideEntries = zip.getEntries().filter(e =>
      !e.isDirectory && e.entryName.startsWith('client-overrides/')
    );

    const total = eligible.length + overrideEntries.length + clientOverrideEntries.length;
    let done = 0;
    let installed = 0;
    let failed = 0;
    const failedFiles = [];
    let skippedClient = 0;
    let clientStashed = 0;

    const tick = (msg) => {
      done++;
      emitServerModpack(sessionId, 'progress', { task: done, total, message: msg });
    };

    emitServerModpack(sessionId, 'status', { message: 'Downloading mods…' });
    emitServerModpack(sessionId, 'progress', { task: 0, total });

    // Heuristic client-only mod filter — user-toggleable (Settings → General).
    let removeClientMods = true;
    try { removeClientMods = (await launcher.readSettings()).removeClientMods !== false; } catch {}

    // Same client-mod filtering rules as POST /api/servers/from-modpack.
    // env.server=unsupported is always skipped (the server can't run it); the
    // filename deny-list is only applied when the toggle is on. We do NOT strip
    // server-optional mods — that wrongly removed required mods from large packs.
    const stash = async (file, relPath) => {
      if (await stashClientModFromUrls(serverDir, relPath, file.downloads)) clientStashed++;
    };
    for (const file of eligible) {
      const env = file.env || {};
      if (env.server === 'unsupported') {
        // Always stashed, never dropped: the reconciliation pass below puts it
        // back if a server mod hard-requires it (Modrinth marks many mandatory
        // libraries server:unsupported).
        await stash(file, file.path);
        tick(file.path); continue;
      }
      const rel = String(file.path || '').replace(/\\/g, '/');
      if (removeClientMods && rel.startsWith('mods/') && isClientOnlyModFilename(path.basename(rel))) {
        skippedClient++;
        await stash(file, file.path);
        tick(file.path); continue;
      }

      let destFile;
      try {
        destFile = safeJoin(serverDir, file.path);
      } catch (e) {
        console.error(`Refusing unsafe modpack path: ${file.path}`);
        failed++; tick(file.path); continue;
      }

      try {
        await downloadFromAny(file.downloads, destFile);
        installed++;
      } catch (e) {
        console.error(`Failed to download ${file.path}:`, e.message);
        failed++;
        failedFiles.push(path.basename(String(file.path)));
      }
      tick(file.path);
    }

    if (overrideEntries.length > 0) {
      emitServerModpack(sessionId, 'status', { message: 'Extracting overrides…' });
    }
    for (const entry of overrideEntries) {
      const relativePath = entry.entryName.replace(/^(overrides|server-overrides)\//, '');
      if (!relativePath) { tick(entry.entryName); continue; }
      const relNorm = relativePath.replace(/\\/g, '/');
      if (removeClientMods && relNorm.startsWith('mods/') && isClientOnlyModFilename(path.basename(relNorm))) {
        skippedClient++;
        if (await stashClientModFromZipEntry(serverDir, entry, relNorm)) clientStashed++;
        tick(entry.entryName); continue;
      }
      try {
        const destFile = safeJoin(serverDir, relativePath);
        await fs.ensureDir(path.dirname(destFile));
        await fs.writeFile(destFile, entry.getData());
      } catch { /* skipped — counted as 'done' below either way */ }
      tick(entry.entryName);
    }

    if (clientOverrideEntries.length > 0) {
      emitServerModpack(sessionId, 'status', { message: 'Stashing client-only files…' });
    }
    for (const entry of clientOverrideEntries) {
      const rel = entry.entryName.slice('client-overrides/'.length);
      const relNorm = rel.replace(/\\/g, '/');
      if (relNorm.startsWith('mods/')) {
        if (await stashClientModFromZipEntry(serverDir, entry, relNorm)) clientStashed++;
      }
      tick(entry.entryName);
    }

    // Put back anything the client-only filters removed that the pack's server
    // mods declare as a mandatory dependency — otherwise the install "succeeds"
    // and the server then refuses to boot on a missing dependency.
    emitServerModpack(sessionId, 'status', { message: 'Checking mod dependencies…' });
    let serverLoaderType = null;
    try {
      serverLoaderType = (await getServers()).find(x => x.id === serverId)?.type || null;
    } catch (_) {}
    const restoredRequired = restoreRequiredStashedMods(serverDir, serverLoaderType);
    if (restoredRequired.length) {
      skippedClient = Math.max(0, skippedClient - restoredRequired.length);
      clientStashed = Math.max(0, clientStashed - restoredRequired.length);
    }

    await fs.remove(tempPath).catch(() => {});
    emitServerModpack(sessionId, 'done', {
      installed: installed + restoredRequired.length,
      failed,
      failedFiles,
      total: files.length,
      skippedClientOnly: skippedClient,
      clientModsStashed: clientStashed,
      restoredRequired,
    });
  } catch (error) {
    console.error('Modpack install error:', error);
    await fs.remove(tempPath).catch(() => {});
    emitServerModpack(sessionId, 'error', { message: error.message || 'Modpack install failed' });
  }
}

app.post('/api/servers/:serverId/modpack/install-modrinth', async (req, res) => {
  const { serverId } = req.params;
  const { url, filename } = req.body;
  if (!url || !filename) return res.status(400).json({ error: 'url and filename are required' });

  const sessionId = crypto.randomUUID();
  res.json({ sessionId });

  // Run in the background so the response returns immediately and the UI can
  // start subscribing to progress events. Any thrown error is reported as a
  // socket `error` event from inside runServerModpackInstall.
  runServerModpackInstall({ sessionId, serverId, url, filename });
});

// Called by Electron before it quits (and before it installs an update). Every
// running server gets "stop" and time to save its world — ending the backend
// first killed them mid-game, or left a run.bat server's JVM running with
// nothing attached to it. Answers straight away; the process exits when done.
const SHUTDOWN_GRACE_MS = 45000;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const ids = Object.keys(activeProcesses);
  if (ids.length) console.log(`[MineDash] Stopping ${ids.length} server(s) before quitting...`);
  await Promise.all(ids.map(async (id) => {
    if (await stopAndWait(id, SHUTDOWN_GRACE_MS)) return;
    console.warn(`[MineDash] ${id} didn't stop in time — ending it.`);
    await forceStop(id);
  }));
  await Promise.all([...allChildProcesses].map(p => processTree.killTree(p.pid)));
  process.exit(0);
}
app.post('/api/shutdown', (req, res) => {
  res.json({ stopping: Object.keys(activeProcesses).length });
  shutdown().catch((err) => { console.error('[MineDash] Shutdown failed:', err); process.exit(1); });
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { shutdown().catch(() => process.exit(1)); });

// ─── Hangar (Paper plugins) — see paper.js ────────────────────────────────────

// Search plugins on Hangar
app.get('/api/hangar/search', async (req, res) => {
  try {
    const { query, limit, offset, gameVersion, category } = req.query;
    const data = await paper.searchPlugins({ query, limit, offset, gameVersion, category });
    connectivity.noteUpstreamSuccess();
    res.json(data);
  } catch (err) {
    console.error('Hangar search error:', err.message);
    connectivity.noteUpstreamFailure(err);
    res.status(connectivity.isOnline() ? 500 : 503).json({
      error: connectivity.isOnline() ? `Failed to search Hangar: ${err.message}` : 'No internet connection',
      offline: !connectivity.isOnline(),
    });
  }
});

// Get versions for a Hangar project
app.get('/api/hangar/project/:slug/versions', async (req, res) => {
  try {
    res.json(await paper.pluginVersions(req.params.slug, { gameVersion: req.query.gameVersion, limit: 10 }));
  } catch (err) {
    console.error('Hangar versions error:', err.message);
    res.status(500).json({ error: 'Failed to get plugin versions' });
  }
});

// Download and install a plugin from Hangar into the server's plugins/ folder
// Body: { slug, title?, iconUrl? }. The build is chosen here, for this server's
// Minecraft version; whatever copy of the plugin is already installed is replaced.
app.post('/api/servers/:serverId/plugins/install-hangar', async (req, res) => {
  const { serverId } = req.params;
  const { slug, title, iconUrl } = req.body || {};
  if (!slug || typeof slug !== 'string') return res.status(400).json({ error: 'slug is required' });
  const cfg = (await getServers()).find(s => s.id === serverId);
  if (!cfg) return res.status(404).json({ error: 'Server not found' });

  let version;
  try { version = await paper.bestPluginVersion(slug, cfg.version); }
  catch (err) { connectivity.noteUpstreamFailure(err); throw httpError(502, `Couldn't reach Hangar: ${err.message}`); }
  if (!version) throw httpError(404, `${title || slug} has no version for Minecraft ${cfg.version}.`);
  const file = version.downloads?.PAPER;
  if (!file?.downloadUrl) {
    // Hosted outside Hangar (EssentialsX is on GitHub): only a page to visit.
    throw httpError(422, `${title || slug} can't be installed from here — its author hosts the download elsewhere.`, { externalUrl: file?.externalUrl || null });
  }

  const dir = pluginsDirOf(serverId);
  await fs.ensureDir(dir);
  const filename = path.basename(file.fileInfo?.name || `${slug}-${version.name}.jar`).replace(/[<>:"/\\|?*]/g, '_');
  const staging = path.join(dir, `.${filename}.minedash-tmp`);
  try {
    await downloadFile(file.downloadUrl, staging, { headers: paper.HEADERS, sha256: file.fileInfo?.sha256Hash || null });
    const meta = await readPluginMeta(dir);
    const incoming = readPluginInfo(staging).name?.toLowerCase();
    const copies = (await fs.readdir(dir)).filter(isPluginJar).filter((f) => {
      const base = f.replace(/\.disabled$/i, '');
      return base === filename || meta[base]?.slug === slug
        || (incoming && readPluginInfo(path.join(dir, f)).name?.toLowerCase() === incoming);
    });
    if (copies.length > 0 && activeProcesses[serverId]) {
      throw httpError(409, 'Stop the server to update a plugin — the running server holds the current one open.');
    }
    for (const f of copies) {
      await fs.remove(path.join(dir, f));
      delete meta[f.replace(/\.disabled$/i, '')];
    }
    await fs.move(staging, path.join(dir, filename), { overwrite: true });
    meta[filename] = { title: title || slug, slug, iconUrl: iconUrl || null, enabled: true };
    await writePluginMeta(dir, meta);
    res.json({ message: `Installed ${filename}`, filename, versionName: version.name, replaced: copies });
  } catch (err) {
    await fs.remove(staging).catch(() => {});
    if (err.status && err.extra) throw err;
    console.error('Plugin install error:', err.message);
    throw httpError(500, `Failed to install plugin: ${err.message}`);
  }
});


// ─── Live World Map (BlueMap) ────────────────────────────────────────────────
// MineDash auto-installs BlueMap (the 3D web map) for a server, points its
// integrated webserver at a free per-server port, and the frontend embeds that
// in an iframe. Reuses the Modrinth install pipeline — no new npm dependency.
const BLUEMAP_DEFAULT_PORT = 8100;

// Maps a MineDash server type → the Modrinth loader tags BlueMap publishes under
// and the folder its jar belongs in. Returns null for unsupported (vanilla).
function bluemapTargetFor(type) {
  const t = (type || '').toLowerCase();
  if (t === 'paper') return { loaders: ['paper', 'spigot', 'bukkit', 'purpur'], dir: 'plugins' };
  if (t === 'fabric') return { loaders: ['fabric'], dir: 'mods' };
  if (t === 'forge') return { loaders: ['forge'], dir: 'mods' };
  if (t === 'neoforge') return { loaders: ['neoforge'], dir: 'mods' };
  return null;
}

// Resolves true if a TCP port is currently bindable on all interfaces.
function isPortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen(port, '0.0.0.0');
  });
}

// Picks a stable webserver port for this server: skips ports already reserved by
// other servers (their BlueMap may be stopped right now, so OS-free isn't enough)
// and confirms the candidate is bindable.
async function pickBlueMapPort(servers, currentId) {
  const reserved = new Set(
    servers.filter(s => s.id !== currentId && s.bluemapPort).map(s => Number(s.bluemapPort))
  );
  for (let candidate = BLUEMAP_DEFAULT_PORT; candidate < BLUEMAP_DEFAULT_PORT + 200; candidate++) {
    if (reserved.has(candidate)) continue;
    if (await isPortFree(candidate)) return candidate;
  }
  return BLUEMAP_DEFAULT_PORT;
}

// Downloads the correct BlueMap build (loader-matched, game-version-matched) from
// Modrinth into the server's mods/ or plugins/ folder and records its metadata.
async function installBlueMap(serverConfig, serverPath) {
  const target = bluemapTargetFor(serverConfig.type);
  if (!target) throw new Error('Live map is not supported on vanilla servers.');

  const gameVersion = serverConfig.version;

  const projRes = await fetch(`${MODRINTH_API}/project/bluemap`, { headers: MODRINTH_HEADERS });
  if (!projRes.ok) throw new Error('Could not reach Modrinth to fetch BlueMap.');
  const project = await projRes.json();

  const vParams = new URLSearchParams();
  if (gameVersion) vParams.set('game_versions', JSON.stringify([gameVersion]));
  vParams.set('loaders', JSON.stringify(target.loaders));
  const vRes = await fetch(`${MODRINTH_API}/project/${project.id}/version?${vParams}`, { headers: MODRINTH_HEADERS });
  if (!vRes.ok) throw new Error('Could not fetch BlueMap versions.');
  const versions = await vRes.json();
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error(`No BlueMap build is available for ${serverConfig.type} ${gameVersion}.`);
  }

  const best = pickBestModrinthVersion(versions);
  const file = (best.files || []).find(f => f.primary) || (best.files || [])[0];
  if (!file) throw new Error('BlueMap version had no downloadable file.');

  const destDir = path.join(serverPath, target.dir);
  await fs.ensureDir(destDir);
  const destPath = path.join(destDir, file.filename);

  if (!await fs.pathExists(destPath)) {
    await downloadFile(file.url, destPath, { headers: MODRINTH_HEADERS, sha1: file.hashes?.sha1 || null });
  }
  // Enabling again after an update: two BlueMaps don't load side by side.
  for (const f of await fs.readdir(destDir)) {
    if (/^bluemap-.*\.jar$/i.test(f) && f !== file.filename) await fs.remove(path.join(destDir, f)).catch(() => {});
  }

  // Record metadata so the jar is identified in the existing Mods/Plugins tab.
  if (target.dir === 'mods') {
    const meta = await readModMetadata(destDir);
    meta[file.filename] = { iconUrl: project.icon_url || null, title: project.title || 'BlueMap', projectId: project.id };
    // BlueMap's mod builds need their required deps (Fabric API, etc.) or they
    // won't load — install them the same way the dependency auto-installer does.
    const reqDeps = (best.dependencies || [])
      .filter(d => d.dependency_type === 'required' && d.project_id)
      .map(d => d.project_id);
    if (reqDeps.length) {
      await resolveAndInstallDeps(reqDeps, gameVersion, target.loaders[0], destDir, meta, new Set([project.id]));
    }
    await writeModMetadata(destDir, meta);
  } else {
    const metaPath = path.join(destDir, '.minedash-plugins.json');
    let meta = {};
    try { meta = await fs.readJson(metaPath); } catch (_) {}
    meta[file.filename] = { title: project.title || 'BlueMap', slug: 'bluemap', iconUrl: project.icon_url || null, enabled: true };
    await fs.writeJson(metaPath, meta, { spaces: 2 });
  }

  return { filename: file.filename, dir: target.dir };
}

// Sets `key: value` in a HOCON file, replacing the existing line if present
// (handles both `key: x` and `key = x`) or appending it otherwise.
function patchHoconKey(content, key, value) {
  const re = new RegExp(`^(\\s*)${key}\\s*[:=].*$`, 'm');
  if (re.test(content)) return content.replace(re, `$1${key}: ${value}`);
  return content.replace(/\s*$/, '') + `\n${key}: ${value}\n`;
}

// Patches BlueMap's config so it will actually render (accept-download) and so
// its integrated webserver listens on our assigned port. Config dir differs:
// Paper plugin → plugins/BlueMap/, mod builds → config/bluemap/. Missing keys
// fall back to BlueMap's own internal defaults.
async function writeBlueMapConfig(serverPath, type, port) {
  const cfgDir = (type || '').toLowerCase() === 'paper'
    ? path.join(serverPath, 'plugins', 'BlueMap')
    : path.join(serverPath, 'config', 'bluemap');
  await fs.ensureDir(cfgDir);

  const corePath = path.join(cfgDir, 'core.conf');
  let core = '';
  try { core = await fs.readFile(corePath, 'utf8'); } catch (_) {}
  if (!core.trim()) core = '# Managed by MineDash\n';
  core = patchHoconKey(core, 'accept-download', 'true');
  await fs.writeFile(corePath, core);

  const webPath = path.join(cfgDir, 'webserver.conf');
  let web = '';
  try { web = await fs.readFile(webPath, 'utf8'); } catch (_) {}
  if (!web.trim()) web = '# Managed by MineDash\n';
  web = patchHoconKey(web, 'enabled', 'true');
  web = patchHoconKey(web, 'ip', '"0.0.0.0"');
  web = patchHoconKey(web, 'port', String(port));
  await fs.writeFile(webPath, web);

  return cfgDir;
}

app.get('/api/servers/:id/map/status', async (req, res) => {
  try {
    const servers = await getServers();
    const cfg = servers.find(s => s.id === req.params.id);
    if (!cfg) return res.status(404).json({ error: 'Server not found' });
    res.json({
      supported: bluemapTargetFor(cfg.type) !== null,
      enabled: !!cfg.bluemapEnabled,
      installed: !!cfg.bluemapEnabled,
      port: cfg.bluemapPort || null,
      running: !!activeProcesses[req.params.id],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/servers/:id/map/enable', async (req, res) => {
  try {
    const { id } = req.params;
    const servers = await getServers();
    const idx = servers.findIndex(s => s.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Server not found' });
    const cfg = servers[idx];
    if (!bluemapTargetFor(cfg.type)) {
      return res.status(400).json({ error: 'Live map is not supported on vanilla servers.' });
    }

    const serverPath = path.join(INSTANCES_DIR, id);
    const installed = await installBlueMap(cfg, serverPath);

    let port = Number(cfg.bluemapPort) || 0;
    if (!port) port = await pickBlueMapPort(servers, id);
    await writeBlueMapConfig(serverPath, cfg.type, port);

    await updateServer(id, (s) => { s.bluemapEnabled = true; s.bluemapPort = port; });

    res.json({ success: true, port, installed: installed.filename, needsRestart: !!activeProcesses[id] });
  } catch (err) {
    console.error('Map enable error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/servers/:id/map/disable', async (req, res) => {
  try {
    const { id } = req.params;
    const servers = await getServers();
    const idx = servers.findIndex(s => s.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Server not found' });

    const target = bluemapTargetFor(servers[idx].type);
    if (target) {
      const dir = path.join(INSTANCES_DIR, id, target.dir);
      try {
        for (const f of await fs.readdir(dir).catch(() => [])) {
          if (/^bluemap.*\.jar$/i.test(f)) await fs.remove(path.join(dir, f));
        }
      } catch (err) {
        return res.status(409).json({ error: lockedMessage(err, id, 'mod') });
      }
    }

    await updateServer(id, (s) => { s.bluemapEnabled = false; });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ─── Update server config (autoBackup, backupIntervalHours, keepLastNBackups, usePlayit) ─
// Piggyback on the existing general settings endpoint pattern
app.patch('/api/servers/:id/backup-settings', async (req, res) => {
  const { id } = req.params;
  const { autoBackup, backupIntervalHours, keepLastNBackups } = req.body || {};
  const hours = Number(backupIntervalHours);
  const keep = Number(keepLastNBackups);
  if (backupIntervalHours !== undefined && !(hours > 0)) return res.status(400).json({ error: 'Invalid backup interval' });
  if (keepLastNBackups !== undefined && !(keep >= 0)) return res.status(400).json({ error: 'Invalid number of backups to keep' });

  const cfg = await updateServer(id, (s) => {
    if (autoBackup !== undefined) s.autoBackup = !!autoBackup;
    if (backupIntervalHours !== undefined) s.backupIntervalHours = hours;
    if (keepLastNBackups !== undefined) s.keepLastNBackups = keep;
  });
  // Restart backup interval if server is running
  if (activeProcesses[id] && !activeProcesses[id].placeholder) startAutoBackupInterval(id, cfg);
  res.json(cfg);
});

// ─── Scheduled Tasks CRUD ─────────────────────────────────────────────────────
// Returns what's wrong with a schedule, or null.
function scheduleError(sch) {
  if (!Number.isInteger(sch.hour) || sch.hour < 0 || sch.hour > 23) return 'Invalid hour';
  if (!Number.isInteger(sch.minute) || sch.minute < 0 || sch.minute > 59) return 'Invalid minute';
  if (sch.days && (!Array.isArray(sch.days) || sch.days.some(d => !Number.isInteger(d) || d < 0 || d > 6))) return 'Invalid days';
  return null;
}

app.get('/api/servers/:id/scheduled-tasks', async (req, res) => {
  try {
    const servers = await getServers();
    const cfg = servers.find(s => s.id === req.params.id);
    if (!cfg) return res.status(404).json({ error: 'Server not found' });
    res.json(cfg.scheduledTasks || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/servers/:id/scheduled-tasks', async (req, res) => {
  const { name, type, command, schedule, enabled } = req.body || {};
  if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Name is required' });
  if (!['backup', 'restart', 'command'].includes(type)) return res.status(400).json({ error: 'Invalid task type' });
  if (type === 'command' && !String(command ?? '').trim()) return res.status(400).json({ error: 'Command is required for command tasks' });
  const sch = schedule || {};
  const bad = scheduleError(sch);
  if (bad) return res.status(400).json({ error: bad });

  const newTask = {
    id: 'task-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    name: name.trim(),
    type,
    command: type === 'command' ? String(command).trim() : undefined,
    schedule: { days: sch.days || [], hour: sch.hour, minute: sch.minute },
    enabled: enabled !== false,
  };
  await updateServer(req.params.id, (s) => { s.scheduledTasks = [...(s.scheduledTasks || []), newTask]; });
  res.json(newTask);
});

app.patch('/api/servers/:id/scheduled-tasks/:taskId', async (req, res) => {
  const patch = req.body || {};
  let updated;
  await updateServer(req.params.id, (s) => {
    const task = (s.scheduledTasks || []).find(t => t.id === req.params.taskId);
    if (!task) throw httpError(404, 'Task not found');
    if (patch.name !== undefined && !String(patch.name).trim()) throw httpError(400, 'Name is required');
    if (patch.command !== undefined && task.type === 'command' && !String(patch.command).trim()) throw httpError(400, 'Command is required for command tasks');
    if (patch.schedule !== undefined) {
      const sch = { ...task.schedule, ...patch.schedule };
      const bad = scheduleError(sch);
      if (bad) throw httpError(400, bad);
      task.schedule = { days: sch.days || [], hour: sch.hour, minute: sch.minute };
    }
    if (patch.name !== undefined) task.name = String(patch.name).trim();
    if (patch.enabled !== undefined) task.enabled = !!patch.enabled;
    if (patch.command !== undefined) task.command = String(patch.command).trim();
    updated = task;
  });
  res.json(updated);
});

app.delete('/api/servers/:id/scheduled-tasks/:taskId', async (req, res) => {
  await updateServer(req.params.id, (s) => {
    const left = (s.scheduledTasks || []).filter(t => t.id !== req.params.taskId);
    if (left.length === (s.scheduledTasks || []).length) throw httpError(404, 'Task not found');
    s.scheduledTasks = left;
  });
  res.json({ ok: true });
});

// ─── Storage location (Settings → Storage) ─────────────────────────────────────
// Lets the user move all MineDash data (server instances, launcher profiles,
// backups, managed Java runtimes) to another folder/drive. The move happens
// live with progress on the `storage_migration` socket channel; on success the
// pointer file is written and the app must restart to pick up the new paths —
// every module-level path const (SERVERS_FILE, INSTANCES_DIR, …) was computed
// from the old DATA_DIR at boot.
const STORAGE_MIGRATE_ITEMS = [
  'servers.json',
  'instances',
  'backups',
  'runtimes',
  'launcher-clients',
  'launcher-accounts.json',
  'launcher-settings.json',
  'launcher-profiles.json',
  'authlib-injector',
];
let storageMigrationActive = false;

app.get('/api/storage-location', (req, res) => {
  // If the pointer on disk disagrees with the DATA_DIR this process booted
  // with, a move completed but the app hasn't restarted yet — surface that so
  // the UI can keep showing the "restart to apply" prompt across reloads.
  let pendingRestart = null;
  try {
    const ptr = fs.readJsonSync(STORAGE_POINTER_FILE);
    if (ptr && typeof ptr.dataDir === 'string' && ptr.dataDir.trim()) {
      pendingRestart = path.resolve(ptr.dataDir);
    }
  } catch {}
  if (!pendingRestart) pendingRestart = path.resolve(DEFAULT_DATA_DIR);
  if (pendingRestart === path.resolve(DATA_DIR)) pendingRestart = null;

  res.json({
    current: DATA_DIR,
    default: DEFAULT_DATA_DIR,
    isCustom: path.resolve(DATA_DIR) !== path.resolve(DEFAULT_DATA_DIR),
    migrating: storageMigrationActive,
    pendingRestart,
  });
});

app.post('/api/storage-location', async (req, res) => {
  const raw = (req.body && typeof req.body.dataDir === 'string') ? req.body.dataDir.trim() : '';
  // Empty path = reset to the default location.
  const target = path.resolve(raw || DEFAULT_DATA_DIR);

  if (storageMigrationActive) {
    return res.status(409).json({ error: 'A storage move is already in progress.' });
  }
  // A previous move already completed but hasn't been applied yet (the pointer
  // on disk no longer matches the DATA_DIR this process booted with). Every
  // path in this process is stale until restart — a second move now would run
  // against the wrong folders and orphan the data that was just moved.
  let effectiveDir = path.resolve(DEFAULT_DATA_DIR);
  try {
    const ptr = fs.readJsonSync(STORAGE_POINTER_FILE);
    if (ptr && typeof ptr.dataDir === 'string' && ptr.dataDir.trim()) effectiveDir = path.resolve(ptr.dataDir);
  } catch {}
  if (effectiveDir !== path.resolve(DATA_DIR)) {
    return res.status(409).json({ error: 'A previous move is waiting for a restart. Restart MineDash first.' });
  }
  if (raw && !path.isAbsolute(raw)) {
    return res.status(400).json({ error: 'Please enter a full absolute path (e.g. D:\\MineDash).' });
  }
  if (target === path.resolve(DATA_DIR)) {
    return res.status(400).json({ error: 'Data is already stored there.' });
  }
  // Moving the data dir into itself (or into one of the folders being moved)
  // would eat its own tail — block any target inside the current data dir.
  const rel = path.relative(path.resolve(DATA_DIR), target);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return res.status(400).json({ error: 'The new location cannot be inside the current data folder.' });
  }
  if (Object.keys(activeProcesses).length > 0 || startingServers.size > 0) {
    return res.status(400).json({ error: 'Stop all running servers before moving the data folder.' });
  }
  if (busyServers.size > 0 || backupsRunning.size > 0) {
    return res.status(400).json({ error: 'A backup, restore or clone is still running. Wait for it to finish first.' });
  }
  // `launcher` is declared below — fine at request time, the module is loaded
  // long before any request can hit this route.
  if (launcher.isBusy()) {
    return res.status(400).json({ error: 'Wait for the game launch / download to finish (or stop it) before moving the data folder.' });
  }

  // Validate the target is creatable and writable before touching anything.
  try {
    await fs.ensureDir(target);
    const probe = path.join(target, `.minedash-write-test-${Date.now()}`);
    await fs.writeFile(probe, 'ok');
    await fs.remove(probe);
  } catch (err) {
    return res.status(400).json({ error: `Can't write to that folder: ${err.message}` });
  }

  // Refuse to clobber: if the target already holds MineDash data, the user
  // should pick an empty folder (or clean it up) rather than have us guess
  // which copy wins. Exception: negligible leftovers — an empty directory or
  // an empty `[]` servers.json. The running backend recreates those in the
  // OLD location between a move and the restart (getServers() rewrites the
  // file on ENOENT every schedule tick), and without this tolerance "move
  // back to default" would be permanently blocked by a file we wrote ourselves.
  const isNegligible = async (p) => {
    try {
      const st = await fs.stat(p);
      if (st.isDirectory()) return (await fs.readdir(p)).length === 0;
      if (path.basename(p) === 'servers.json') {
        const d = await fs.readJson(p);
        return Array.isArray(d) && d.length === 0;
      }
    } catch {}
    return false;
  };
  const toMove = [];
  for (const item of STORAGE_MIGRATE_ITEMS) {
    if (await fs.pathExists(path.join(DATA_DIR, item))) {
      const targetItem = path.join(target, item);
      if (await fs.pathExists(targetItem)) {
        if (!(await isNegligible(targetItem))) {
          return res.status(400).json({ error: `That folder already contains MineDash data (${item}). Choose an empty folder.` });
        }
        await fs.remove(targetItem);
      }
      toMove.push(item);
    }
  }

  storageMigrationActive = true;
  // From here this process must not write the stores: anything it saved would
  // land in the folder being left behind.
  storageFrozen = true;
  res.json({ ok: true, started: true, items: toMove.length });

  const emitMig = (event, data = {}) => io.emit('storage_migration', { event, ...data });
  // On one drive a move is a rename. Across drives everything is copied first
  // and the originals are deleted only after the new location is in effect, so
  // a full disk or a pulled cable halfway leaves the original complete. (This
  // used to move item by item and move back on failure — but the backend had
  // by then written an empty servers.json in the old place, which blocked
  // servers.json from being moved back.)
  const renamed = [];
  const copied = [];
  try {
    for (let i = 0; i < toMove.length; i++) {
      const item = toMove[i];
      const from = path.join(DATA_DIR, item);
      const to = path.join(target, item);
      emitMig('progress', { item, index: i, total: toMove.length });
      if (copied.length === 0) {
        try { await fs.rename(from, to); renamed.push(item); continue; }
        catch (err) { if (err.code !== 'EXDEV') throw err; }
      }
      copied.push(item);
      await fs.copy(from, to);
    }
    if (target === path.resolve(DEFAULT_DATA_DIR)) {
      await fs.remove(STORAGE_POINTER_FILE);
    } else {
      await writeJsonAtomic(STORAGE_POINTER_FILE, { dataDir: target });
    }
  } catch (err) {
    console.error('[MineDash] Storage move failed:', err);
    for (const item of copied) await fs.remove(path.join(target, item)).catch(() => {});
    const stuck = [];
    for (const item of renamed.reverse()) {
      try { await fs.move(path.join(target, item), path.join(DATA_DIR, item), { overwrite: true }); }
      catch { stuck.push(item); }
    }
    storageFrozen = false;
    storageMigrationActive = false;
    const why = err.code === 'ENOSPC' ? 'That drive is full' : err.message;
    emitMig('error', {
      message: stuck.length
        ? `${why}. ${stuck.join(', ')} could not be moved back from ${target} — move it by hand before restarting MineDash.`
        : `${why}. Your data was left where it was.`,
    });
    return;
  }
  // The move is done; leftovers in the old folder only cost space.
  for (const item of copied) await fs.remove(path.join(DATA_DIR, item)).catch(() => {});
  storageMigrationActive = false;
  emitMig('done', { dataDir: target });
});

// ─── Launcher (Microsoft + offline accounts, mod sync, game launch) ────────────
const launcher = require('./launcher');
launcher.init({
  DATA_DIR,
  INSTANCES_DIR,
  getJavaPath,
  getServers,
  io,
  // Share the dep-crash plumbing so the launcher can auto-install missing
  // client-side mods after a failed launch, the same way the server side does
  // after a failed server start.
  hasDependencyCrash,
  parseMissingModIds,
  modrinthApi: MODRINTH_API,
  modrinthHeaders: MODRINTH_HEADERS,
});
launcher.register(app);

// ─── MineDash Connect (zero-infra P2P tunnel — friends connect without Radmin) ─
const connect = require('./connect');
connect.init({ io, getServerPort });
connect.register(app);

// ─── Server worlds (custom maps, world switching) and the file manager ────────
// Both are pure route modules over instances/<id>/ — extracted rather than
// added to this file because it is already 5k lines, and because the world
// module carries real logic (the vanilla ⇄ Bukkit dimension-layout conversion
// that makes a downloaded map work on the server you put it on).
// "Its files are in use" — running, about to be, or being worked on.
function serverIsRunning(serverId) {
  return !!activeProcesses[serverId] || startingServers.has(serverId) || busyServers.has(serverId);
}

const serverWorlds = require('./server-worlds');
// Uploads land in MineDash's own data dir (same volume as instances/), never
// the OS temp folder — see server-worlds.js register().
const TEMP_UPLOADS_DIR = path.join(DATA_DIR, 'temp_uploads');
serverWorlds.init({ INSTANCES_DIR, TEMP_DIR: TEMP_UPLOADS_DIR, getServers, isRunning: serverIsRunning, io });
serverWorlds.register(app);

const serverFiles = require('./server-files');
serverFiles.init({ INSTANCES_DIR, TEMP_DIR: TEMP_UPLOADS_DIR, getServers, isRunning: serverIsRunning });
serverFiles.register(app);

// ─── JSON error handler ──────────────────────────────────────────────────────
// Terminal error middleware (must be registered after every route). Catches
// anything forwarded via next(err) — including the async route rejections the
// wrapper at the top of this file now funnels here — and returns a clean JSON
// 500 instead of Express's default HTML error page or a hung request. If the
// response was already partially sent, defer to Express's default handler, which
// just tears the socket down rather than trying to write a second time.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err?.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error('[backend] route error:', err);
  res.status(status).json({ ...err?.extra, error: (err && err.message) || 'Internal error' });
});

// Warm the authlib-injector JAR at boot so server-side Ely.by-skin injection
// (in startProcess) has a ready file path without doing async work mid-spawn.
// Best-effort — if it fails, servers with the toggle on just won't inject.
ensureAuthlibInjector(DATA_DIR).catch(() => {});

// Env override is for development only (e.g. running a second backend beside
// a live MineDash) — the frontend and Electron shell always talk to 3001.
const PORT = Number(process.env.MINEDASH_PORT) || 3001;
// Bind to the loopback interface only. This API has NO authentication — every
// route trusts its caller — so it must never be reachable from the LAN. Without
// the explicit host, Express binds to 0.0.0.0 (all interfaces), which on the
// shared/VPN networks MineDash steers friends onto (Radmin, MineDash Connect)
// would let anyone on the network run console commands, delete servers, or read
// files via the API. CORS does not protect this — it only restrains browsers,
// not curl. The renderer and Electron always talk to 127.0.0.1:3001, and the
// LAN-facing features (BlueMap's webserver, the Connect P2P tunnel) listen on
// their own ports, so loopback-only is invisible to them.
// Start watching connectivity. Emits `network_status` to every client whenever
// the machine goes offline or comes back.
connectivity.init((event, payload) => io.emit(event, payload));

server.on('error', (err) => {
  console.error('[backend] could not listen:', err.message);
  process.exit(err.code === 'EADDRINUSE' ? 98 : 1); // 98: see PORT_IN_USE_EXIT_CODE in electron/main.js
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Backend running on http://127.0.0.1:${PORT}`);
});
