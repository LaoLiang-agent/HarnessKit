// Lightweight npm update check for the panel. The plugin never upgrades itself;
// it only reports whether the registry has a newer version so the user can open
// Plugins -> Harness Kit -> Update.
//
// 本版看点（更新弹窗里那 1~3 行）同样来自这次请求：npm registry 会原样保留
// package.json 的自定义字段，所以新版 manifest 里就有 `highlights`。不额外发请求，
// 也不依赖 GitHub 可达性——看点能不能拿到，与能不能检测到新版本完全一致。
import fs from 'node:fs';
import path from 'node:path';
import { PACK_ROOT } from './paths.js';

const REGISTRY_URL = 'https://registry.npmjs.org/dsh-harness-kit/latest';
const SUCCESS_TTL_MS = 60 * 60 * 1000; // 1 hour
const FAILURE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3000;
// 弹窗只放 3 条一眼能读完的话；格式不对就当没有，绝不能挡住更新提示。
export const HIGHLIGHTS_MAX = 3;
export const HIGHLIGHTS_MAX_CHARS = 48;

const cache = { ok: false, latest: null, highlights: [], at: 0 };

/** Parse the numeric core of a SemVer string. Prerelease/build suffixes are ignored. */
export function parseVersion(value) {
  const m = String(value ?? '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `latest` is strictly newer than `current`. */
export function isNewerVersion(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function currentPluginVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACK_ROOT, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * 从 registry manifest 的 `highlights` 读本版看点：只接受字符串数组，最多 3 条、
 * 每条最多 48 个字符（超长截断）。缺字段或格式不对返回空数组，调用方据此不显示。
 */
export function readHighlights(manifest) {
  const raw = manifest?.highlights;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const text = item.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const chars = Array.from(text);
    out.push(chars.length > HIGHLIGHTS_MAX_CHARS
      ? `${chars.slice(0, HIGHLIGHTS_MAX_CHARS - 1).join('')}…`
      : text);
    if (out.length >= HIGHLIGHTS_MAX) break;
  }
  return out;
}

function status(current, latest, checkedAt, ok, highlights = []) {
  const st = {
    ok,
    current,
    latest: latest ?? null,
    updateAvailable: ok && isNewerVersion(latest, current),
    checkedAt: new Date(checkedAt).toISOString(),
  };
  if (st.updateAvailable && highlights.length > 0) st.highlights = highlights;
  return st;
}

/** Clear the in-process cache (tests / diagnostics). */
export function resetUpdateCache() {
  cache.ok = false;
  cache.latest = null;
  cache.highlights = [];
  cache.at = 0;
}

/**
 * Check npm for the latest version, with one-hour success caching.
 * Failures are cached briefly and never throw to the panel.
 */
export async function checkPluginUpdate({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (process.env.HARNESS_KIT_UPDATE_CHECK === '0') {
    return { ...status(currentPluginVersion(), null, now(), false), disabled: true };
  }
  const current = currentPluginVersion();
  const at = now();
  if (cache.latest && cache.ok && at - cache.at < SUCCESS_TTL_MS) {
    return status(current, cache.latest, cache.at, true, cache.highlights);
  }
  if (!cache.ok && cache.at && at - cache.at < FAILURE_TTL_MS) {
    return status(current, null, cache.at, false);
  }
  if (typeof fetchImpl !== 'function' || !current) {
    cache.ok = false;
    cache.at = at;
    return status(current, null, at, false);
  }

  let timer;
  try {
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const res = await fetchImpl(REGISTRY_URL, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!res?.ok) throw new Error(`registry response ${res?.status ?? 'unknown'}`);
    const body = await res.json();
    const latest = typeof body?.version === 'string' ? body.version.trim() : '';
    if (!parseVersion(latest)) throw new Error('registry returned an invalid version');
    const highlights = readHighlights(body);
    cache.ok = true;
    cache.latest = latest;
    cache.highlights = highlights;
    cache.at = at;
    return status(current, latest, at, true, highlights);
  } catch {
    cache.ok = false;
    cache.latest = null;
    cache.highlights = [];
    cache.at = at;
    return status(current, null, at, false);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
