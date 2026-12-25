const RANK = { release: 0, beta: 1, alpha: 2 };

// The version "Install" should pick: releases before betas before alphas, newest
// first within each. Modrinth's own order can't be relied on once a filter is
// applied, so sorting by type alone sometimes installed an older release.
export function bestVersion(versions) {
  return [...versions].sort((a, b) =>
    ((RANK[a.version_type] ?? 3) - (RANK[b.version_type] ?? 3))
    || ((Date.parse(b.date_published || '') || 0) - (Date.parse(a.date_published || '') || 0)))[0];
}
