import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Search, Download, Star, Loader2, Check, AlertCircle, ChevronLeft, ChevronRight, Package, Globe, FolderOpen, Upload, Trash2, ToggleLeft, ToggleRight, ExternalLink } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import Tooltip from './Tooltip';
import ModalPortal from './ModalPortal';

const HANGAR_CATEGORIES = [
  'admin-tools', 'chat', 'dev-tools', 'economy', 'farming',
  'game', 'misc', 'protection', 'roleplay', 'world-management',
];

function fmt(n) {
  if (!n) return '0';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

function fmtDate(d) {
  if (!d) return '';
  const days = Math.floor((Date.now() - new Date(d)) / 864e5);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 30) return days + ' days ago';
  if (days < 365) return Math.floor(days / 30) + ' months ago';
  return Math.floor(days / 365) + ' years ago';
}

const API = 'http://localhost:3001';

// What's in the server's plugins/ folder: turn off, remove, or drop a .jar in.
// Works offline — it only reads local files.
function InstalledPlugins({ serverId, plugins, loading, online, reload, onBrowse, onError }) {
  const [busy, setBusy] = useState(null); // filename with an action in flight
  const [pendingDelete, setPendingDelete] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [dragDepth, setDragDepth] = useState(0); // a counter: dragleave fires for every child crossed
  const fileRef = useRef(null);

  const act = async (filename, suffix, method) => {
    setBusy(filename);
    try {
      const r = await fetch(`${API}/api/servers/${serverId}/plugins/${encodeURIComponent(filename)}${suffix}`, { method });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'That didn\'t work');
      await reload();
    } catch (err) { onError?.(err.message); }
    setBusy(null);
  };

  const upload = async (list) => {
    const files = Array.from(list || []);
    if (files.length === 0) return;
    if (files.some(f => !/\.jar$/i.test(f.name))) { onError?.('Plugins are .jar files.'); return; }
    setUploading(true);
    try {
      const fd = new FormData();
      for (const f of files) fd.append('file', f);
      const r = await fetch(`${API}/api/servers/${serverId}/files/upload?path=plugins&onConflict=replace`, { method: 'POST', body: fd });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Upload failed');
      if (d.failed?.length > 0) onError?.(`${d.failed[0].filename}: ${d.failed[0].reason}`);
      await reload();
    } catch (err) { onError?.(err.message); }
    setUploading(false);
  };

  const hasFiles = (e) => e.dataTransfer?.types?.includes('Files');
  return (
    <div
      className="flex-1 min-h-0 flex flex-col relative"
      onDragEnter={(e) => { if (hasFiles(e)) { e.preventDefault(); setDragDepth(d => d + 1); } }}
      onDragOver={(e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
      onDragLeave={(e) => { e.preventDefault(); setDragDepth(d => Math.max(0, d - 1)); }}
      onDrop={(e) => { e.preventDefault(); setDragDepth(0); upload(e.dataTransfer?.files); }}
    >
      {dragDepth > 0 && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#00AF5C]/10 backdrop-blur-sm border-2 border-dashed border-[#00AF5C] rounded-2xl pointer-events-none">
          <Upload size={32} className="text-[#00AF5C] mb-2" />
          <p className="text-sm font-bold text-[var(--c-text-primary)]">Drop plugin .jar files to install</p>
        </div>
      )}
      <div className="flex items-center justify-between mb-3">
        <p className="text-xs font-medium text-[var(--c-text-secondary)]">Changes take effect the next time the server starts.</p>
        <button
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          className="flex items-center gap-2 px-3 py-2 bg-[var(--c-surface-2)] hover:bg-[var(--c-border)] border border-[var(--c-border)] text-[var(--c-text-primary)] rounded-xl text-xs font-bold transition-colors disabled:opacity-50"
        >
          {uploading ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} Add .jar
        </button>
        <input ref={fileRef} type="file" accept=".jar" multiple className="hidden"
          onChange={(e) => { const files = Array.from(e.target.files || []); e.target.value = ''; upload(files); }} />
      </div>

      <div className="flex-1 overflow-y-auto custom-scrollbar -mr-2 pr-2">
        {loading ? (
          <div className="flex items-center justify-center py-20"><Loader2 size={24} className="text-[#00AF5C] animate-spin" /></div>
        ) : plugins.length === 0 ? (
          <div className="flex flex-col items-center py-20 text-[var(--c-text-muted)]">
            <Package size={48} className="mb-4 opacity-30" />
            <p className="font-bold">No plugins installed</p>
            {online
              ? <button onClick={onBrowse} className="text-xs font-bold mt-2 text-[#00AF5C] hover:text-[#00964F]">Browse Hangar</button>
              : <p className="text-xs mt-1">Drop a .jar here, or reconnect to browse Hangar</p>}
          </div>
        ) : (
          <div className="space-y-2">
            {plugins.map((p) => (
              <div key={p.name} className="flex items-center gap-4 p-3 bg-[var(--c-surface-2)] border border-[var(--c-border)] rounded-2xl hover:border-[var(--c-text-muted)] transition-colors">
                <div className={`w-10 h-10 rounded-xl overflow-hidden bg-[#00AF5C]/10 border border-[var(--c-border)] flex-shrink-0 flex items-center justify-center text-[#00AF5C] font-black ${p.enabled ? '' : 'opacity-40'}`}>
                  {p.iconUrl ? <img src={p.iconUrl} alt="" className="w-full h-full object-cover" /> : p.displayName[0]?.toUpperCase()}
                </div>
                <div className={`flex-1 min-w-0 ${p.enabled ? '' : 'opacity-50'}`}>
                  <div className="flex items-center gap-2">
                    <h4 className="font-bold text-[var(--c-text-primary)] text-sm truncate">{p.displayName}</h4>
                    {p.version && <span className="text-xs text-[var(--c-text-muted)] tabular-nums">{p.version}</span>}
                    {!p.enabled && <span className="text-[10px] uppercase tracking-wider font-bold text-[var(--c-text-muted)]">Off</span>}
                  </div>
                  <p className="text-xs text-[var(--c-text-secondary)] truncate">{p.name} · {p.size}</p>
                </div>
                <Tooltip content={p.enabled ? 'Turn off' : 'Turn on'}>
                  <button
                    onClick={() => act(p.name, '/toggle', 'POST')}
                    disabled={busy === p.name}
                    aria-label={p.enabled ? 'Turn off' : 'Turn on'}
                    className="p-2 text-[var(--c-text-secondary)] hover:text-[var(--c-text-primary)] rounded-xl transition-colors disabled:opacity-50"
                  >
                    {p.enabled ? <ToggleRight size={22} className="text-[#00AF5C]" /> : <ToggleLeft size={22} />}
                  </button>
                </Tooltip>
                <Tooltip content="Delete" align="end">
                  <button
                    onClick={() => setPendingDelete(p)}
                    disabled={busy === p.name}
                    aria-label="Delete"
                    className="p-2 text-[var(--c-text-muted)] hover:text-[var(--c-danger)] hover:bg-[var(--c-danger)]/10 rounded-xl transition-colors disabled:opacity-50"
                  >
                    <Trash2 size={16} />
                  </button>
                </Tooltip>
              </div>
            ))}
          </div>
        )}
      </div>

      <AnimatePresence>
        {pendingDelete && (
          <ModalPortal>
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              className="fixed inset-0 bg-[#000000]/80 z-[100] flex items-center justify-center backdrop-blur-sm">
              <motion.div initial={{ scale: 0.9, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.9, opacity: 0 }}
                transition={{ type: 'spring', duration: 0.4, bounce: 0.15 }}
                className="bg-[var(--c-surface-1)] border border-[var(--c-border)] p-6 rounded-3xl w-full max-w-md shadow-2xl mx-4">
                <div className="flex items-center gap-3 mb-4">
                  <div className="p-2 bg-[var(--c-danger)]/10 rounded-xl"><Trash2 size={18} className="text-[var(--c-danger)]" /></div>
                  <h3 className="text-xl font-bold text-[var(--c-text-primary)]">Delete plugin</h3>
                </div>
                <p className="text-[var(--c-text-secondary)] text-sm mb-6 leading-relaxed">
                  Delete <span className="text-[var(--c-text-primary)] font-bold">{pendingDelete.displayName}</span>? Its settings and data in the plugins folder are kept.
                </p>
                <div className="flex justify-end gap-3 pt-4 border-t border-[var(--c-border)]">
                  <button onClick={() => setPendingDelete(null)}
                    className="px-4 py-2 bg-[var(--c-base)] hover:bg-[var(--c-border)] border border-[var(--c-border)] text-[var(--c-text-primary)] rounded-xl text-sm font-bold transition-colors">
                    Cancel
                  </button>
                  <button onClick={() => { const t = pendingDelete; setPendingDelete(null); act(t.name, '', 'DELETE'); }}
                    className="px-4 py-2 bg-[var(--c-danger)] hover:bg-[var(--c-danger-hover)] text-white rounded-xl text-sm font-bold transition-colors flex items-center gap-2">
                    <Trash2 size={16} /> Delete
                  </button>
                </div>
              </motion.div>
            </motion.div>
          </ModalPortal>
        )}
      </AnimatePresence>
    </div>
  );
}

export default function PluginsViewer({ serverId, serverVersion, onError, online = true }) {
  const [selectedView, setView] = useState('installed'); // 'installed' | 'browse'
  // Browse needs Hangar; fall back to the installed list without a connection.
  const view = online ? selectedView : 'installed';
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(0);
  const [category, setCategory] = useState('');
  const [installing, setInstalling] = useState({});
  const [plugins, setPlugins] = useState(null); // installed plugins, null while loading
  const [error, setError] = useState(null);
  const [toast, setToast] = useState(null);
  const searchTimeout = useRef(null);
  const searchSeq = useRef(0); // only the newest search may show its results
  const LIMIT = 20;

  const fetchInstalled = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/servers/${serverId}/plugins`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to read plugins');
      setPlugins(data);
    } catch (err) {
      onError?.(err.message);
      setPlugins(prev => prev || []);
    }
  }, [serverId, onError]);

  const searchPlugins = useCallback(async (q, p = 0, cat = '') => {
    const seq = ++searchSeq.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        query: q,
        limit: LIMIT.toString(),
        offset: String(p * LIMIT),
      });
      if (cat) params.set('category', cat);
      if (serverVersion) params.set('gameVersion', serverVersion);

      const res = await fetch(`${API}/api/hangar/search?${params}`);
      const data = await res.json();
      if (seq !== searchSeq.current) return;
      if (!res.ok) throw new Error(data.error || 'Search failed');

      setResults(data.result || []);
      setTotalCount(data.pagination?.count || 0);
    } catch (err) {
      if (seq !== searchSeq.current) return;
      setError(err.message);
      setResults([]);
    }
    setLoading(false);
  }, [serverVersion]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch-on-mount; setState lands asynchronously in the promise
  useEffect(() => { fetchInstalled(); }, [fetchInstalled]);
  const browsing = view === 'browse';
  // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch when Browse opens
  useEffect(() => { if (browsing) searchPlugins('', 0, ''); }, [browsing, searchPlugins]);

  // Hangar slugs we installed; for jars added by hand, the name in plugin.yml.
  const installedNames = new Set((plugins || []).map(p => (p.slug || p.displayName).toLowerCase()));

  const handleQueryChange = (val) => {
    setQuery(val);
    if (searchTimeout.current) clearTimeout(searchTimeout.current);
    searchTimeout.current = setTimeout(() => { setPage(0); searchPlugins(val, 0, category); }, 400);
  };

  const handleCategoryChange = (cat) => {
    const c = cat === category ? '' : cat;
    setCategory(c);
    setPage(0);
    searchPlugins(query, 0, c);
  };

  const handlePageChange = (p) => { setPage(p); searchPlugins(query, p, category); };

  const toastTimer = useRef(null);
  const showToast = (msg, isError = false, link = null) => {
    setToast({ msg, isError, link });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), link ? 12000 : 4000);
  };

  // The backend picks the build for this server's version and replaces any
  // older copy of the plugin.
  const handleInstall = async (plugin) => {
    const slug = plugin.namespace?.slug || plugin.name;
    setInstalling(prev => ({ ...prev, [slug]: true }));
    try {
      const res = await fetch(`${API}/api/servers/${serverId}/plugins/install-hangar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug, title: plugin.name, iconUrl: plugin.avatarUrl || null }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Install failed', true, data.externalUrl);
      } else {
        showToast(`${plugin.name} ${data.versionName} installed — restart the server to load it.`);
        fetchInstalled();
      }
    } catch (err) {
      showToast(err.message, true);
    }
    setInstalling(prev => ({ ...prev, [slug]: false }));
  };

  const totalPages = Math.ceil(totalCount / LIMIT);

  return (
    <div className="flex flex-col h-full relative">
      {online && (
        <div className="flex items-center gap-1 p-1 mb-3 self-start bg-[var(--c-surface-1)] border border-[var(--c-border)] rounded-xl">
          {[
            { key: 'installed', label: `Installed${plugins?.length ? ` (${plugins.length})` : ''}`, icon: FolderOpen },
            { key: 'browse', label: 'Browse Hangar', icon: Globe },
          ].map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              onClick={() => setView(key)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                view === key ? 'bg-[#00AF5C]/10 text-[#00AF5C]' : 'text-[var(--c-text-secondary)] hover:text-[var(--c-text-primary)]'
              }`}
            >
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      )}

      {!browsing ? (
        <InstalledPlugins
          serverId={serverId} plugins={plugins || []} loading={plugins === null} online={online}
          reload={fetchInstalled} onBrowse={() => setView('browse')} onError={onError}
        />
      ) : (<>
      {/* Search bar */}
      <div className="flex items-center gap-3 mb-3">
        <div className="relative flex-1">
          <Search size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-[var(--c-text-muted)]" />
          <input
            type="text"
            placeholder="Search plugins on Hangar..."
            value={query}
            onChange={e => handleQueryChange(e.target.value)}
            className="w-full pl-12 pr-4 py-2.5 bg-[var(--c-surface-2)] border border-[var(--c-border)] focus:border-[#00AF5C] rounded-xl text-sm text-[var(--c-text-primary)] outline-none transition-all placeholder-[var(--c-text-muted)] focus:ring-4 focus:ring-[#00AF5C]/10 font-medium"
          />
        </div>
        {serverVersion && (
          <span className="text-xs font-bold bg-[var(--c-surface-2)] text-[var(--c-text-secondary)] px-3 py-2 rounded-xl border border-[var(--c-border)] whitespace-nowrap flex-shrink-0">
            Paper {serverVersion}
          </span>
        )}
      </div>

      {/* Category filters */}
      <div className="flex flex-wrap gap-1.5 mb-3">
        {HANGAR_CATEGORIES.map(cat => (
          <button
            key={cat}
            onClick={() => handleCategoryChange(cat)}
            className={`px-2.5 py-1 text-xs font-bold rounded-lg capitalize transition-all ${
              category === cat
                ? 'bg-[#00AF5C]/10 text-[#00AF5C] border border-[#00AF5C]/20'
                : 'text-[var(--c-text-muted)] hover:text-[var(--c-text-secondary)] border border-[var(--c-border)] hover:border-[var(--c-text-muted)] bg-[var(--c-surface-2)]'
            }`}
          >
            {cat.replace('-', ' ')}
          </button>
        ))}
      </div>

      {/* Results */}
      <div className="flex-1 overflow-y-auto custom-scrollbar -mr-2 pr-2">
        {loading ? (
          <div className="flex items-center justify-center py-20">
            <Loader2 size={24} className="text-[#00AF5C] animate-spin" />
            <span className="ml-3 text-[var(--c-text-secondary)] font-medium">Searching Hangar...</span>
          </div>
        ) : error ? (
          <div className="flex flex-col items-center py-20 text-[var(--c-danger)]">
            <AlertCircle size={32} className="mb-3" />
            <p className="font-bold">Search failed</p>
            <p className="text-sm text-[var(--c-text-secondary)] mt-1">{error}</p>
          </div>
        ) : results.length === 0 ? (
          <div className="flex flex-col items-center py-20 text-[var(--c-text-muted)]">
            <Package size={48} className="mb-4 opacity-30" />
            <p className="font-bold">No plugins found</p>
            <p className="text-xs mt-1">Try a different search or remove the category filter</p>
          </div>
        ) : (
          <div className="space-y-2">
            {results.map((plugin, idx) => {
              const slug = plugin.namespace?.slug || plugin.name;
              const isInstalled = installedNames.has(slug.toLowerCase()) || installedNames.has((plugin.name || '').toLowerCase());
              const isInstalling = installing[slug];

              return (
                <motion.div
                  key={slug}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: idx * 0.03, duration: 0.25 }}
                  className="flex gap-4 p-4 bg-[var(--c-surface-2)] border border-[var(--c-border)] rounded-2xl hover:border-[var(--c-text-muted)] transition-all group"
                >
                  {/* Icon */}
                  <div className="w-12 h-12 rounded-xl overflow-hidden bg-[var(--c-base)] border border-[var(--c-border)] flex-shrink-0 flex items-center justify-center">
                    {plugin.avatarUrl ? (
                      <img src={plugin.avatarUrl} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full bg-gradient-to-br from-[#00AF5C]/20 to-[#00AF5C]/5 flex items-center justify-center text-[#00AF5C] text-lg font-black">
                        {plugin.name?.[0] || 'P'}
                      </div>
                    )}
                  </div>

                  {/* Info */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-0.5">
                      <h4 className="font-bold text-[var(--c-text-primary)] text-sm truncate">{plugin.name}</h4>
                      <span className="text-xs text-[var(--c-text-muted)] flex-shrink-0">
                        by {plugin.namespace?.owner || 'Unknown'}
                      </span>
                    </div>
                    <p className="text-xs text-[var(--c-text-secondary)] line-clamp-1 mb-1.5">{plugin.description}</p>
                    <div className="flex items-center gap-3 text-xs text-[var(--c-text-muted)]">
                      <span className="flex items-center gap-1">
                        <Download size={11} />{fmt(plugin.stats?.downloads)}
                      </span>
                      <span className="flex items-center gap-1">
                        <Star size={11} />{fmt(plugin.stats?.watchers)}
                      </span>
                      <span>{fmtDate(plugin.lastUpdated)}</span>
                    </div>
                  </div>

                  {/* Install button */}
                  <div className="flex items-center flex-shrink-0">
                    {isInstalled ? (
                      <div className="flex items-center gap-1.5 px-3 py-1.5 bg-[#00AF5C]/10 text-[#00AF5C] rounded-xl text-xs font-bold border border-[#00AF5C]/20">
                        <Check size={14} /> Installed
                      </div>
                    ) : (
                      <motion.button
                        whileHover={{ scale: 1.03 }}
                        whileTap={{ scale: 0.97 }}
                        onClick={() => handleInstall(plugin)}
                        disabled={isInstalling}
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-[#00AF5C] hover:bg-[#00964F] text-white rounded-xl text-xs font-bold transition-all disabled:opacity-50 hover:shadow-[0_4px_15px_rgba(0,175,92,0.25)]"
                      >
                        {isInstalling ? (
                          <><Loader2 size={14} className="animate-spin" />Installing...</>
                        ) : (
                          <><Download size={14} />Install</>
                        )}
                      </motion.button>
                    )}
                  </div>
                </motion.div>
              );
            })}
          </div>
        )}
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between mt-3 pt-3 border-t border-[var(--c-border)]">
          <span className="text-xs text-[var(--c-text-muted)]">
            {totalCount.toLocaleString()} plugins • Page {page + 1} of {totalPages}
          </span>
          <div className="flex gap-2">
            <button
              onClick={() => handlePageChange(page - 1)}
              disabled={page === 0}
              className="p-2 bg-[var(--c-surface-2)] border border-[var(--c-border)] rounded-xl text-[var(--c-text-secondary)] hover:text-[var(--c-text-primary)] transition-all disabled:opacity-30"
            >
              <ChevronLeft size={16} />
            </button>
            <button
              onClick={() => handlePageChange(page + 1)}
              disabled={page >= totalPages - 1}
              className="p-2 bg-[var(--c-surface-2)] border border-[var(--c-border)] rounded-xl text-[var(--c-text-secondary)] hover:text-[var(--c-text-primary)] transition-all disabled:opacity-30"
            >
              <ChevronRight size={16} />
            </button>
          </div>
        </div>
      )}

      </>)}

      {/* Toast */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 10 }}
            className={`fixed bottom-6 right-6 z-50 flex items-center gap-3 px-5 py-3 rounded-xl shadow-[0_8px_30px_rgba(0,0,0,0.5)] border ${
              toast.isError
                ? 'bg-[var(--c-surface-2)] border-[var(--c-danger)]/30 text-[var(--c-danger)]'
                : 'bg-[var(--c-surface-2)] border-[#00AF5C]/30 text-[var(--c-text-primary)]'
            }`}
          >
            {toast.isError
              ? <AlertCircle size={16} />
              : <div className="w-2 h-2 rounded-full bg-[#00AF5C] animate-pulse" />}
            <span className="text-sm font-medium">{toast.msg}</span>
            {toast.link && (
              <a href={toast.link} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-sm font-bold text-[#00AF5C] hover:text-[#00964F]">
                Open download page <ExternalLink size={13} />
              </a>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
