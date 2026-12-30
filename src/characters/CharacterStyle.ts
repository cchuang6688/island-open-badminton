/**
 * Global player-visual style switch.
 *
 * - 'skinned'    (default): a code-generated rigged humanoid (SkinnedMesh + THREE.Bone skeleton) whose
 *                bones are driven by the procedural motion rig, with an AnimationMixer stroke layer on top.
 * - 'procedural': the original primitive-geometry character.
 *
 * Priority: URL `?char=procedural|skinned` > localStorage (`island.charStyle`) > default 'skinned'.
 * `setCharacterStyle()` persists the choice and applies it live to every existing character, so a menu
 * button or hotkey can call it directly.
 */
export type CharacterStyle = 'skinned' | 'procedural';

const STORAGE_KEY = 'island.charStyle';
const listeners = new Set<(style: CharacterStyle) => void>();

function parseStyle(v: string | null | undefined): CharacterStyle | null {
  if (!v) return null;
  const s = v.toLowerCase();
  if (s === 'procedural' || s === 'classic' || s === 'legacy') return 'procedural';
  if (s === 'skinned' || s === 'model' || s === 'rigged') return 'skinned';
  return null;
}

function readInitialStyle(): CharacterStyle {
  try {
    if (typeof window !== 'undefined') {
      const fromUrl = parseStyle(new URLSearchParams(window.location.search).get('char'));
      if (fromUrl) return fromUrl;
      const fromStore = parseStyle(window.localStorage?.getItem(STORAGE_KEY));
      if (fromStore) return fromStore;
    }
  } catch {
    // localStorage may be unavailable (file://, privacy mode) - fall through to the default
  }
  return 'skinned';
}

let currentStyle: CharacterStyle = readInitialStyle();

export function getCharacterStyle(): CharacterStyle {
  return currentStyle;
}

/** Switch every player (existing and future) to the given visual style and remember it. */
export function setCharacterStyle(style: CharacterStyle, persist = true): void {
  const next = parseStyle(style) ?? 'skinned';
  if (persist) {
    try {
      window.localStorage?.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage failures
    }
  }
  if (next === currentStyle) return;
  currentStyle = next;
  listeners.forEach((fn) => fn(next));
}

/** Convenience for a hotkey / menu button */
export function toggleCharacterStyle(): CharacterStyle {
  setCharacterStyle(currentStyle === 'skinned' ? 'procedural' : 'skinned');
  return currentStyle;
}

export function onCharacterStyleChange(fn: (style: CharacterStyle) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Console / integration hook: window.__islandCharacterStyle.set('procedural' | 'skinned')
if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__islandCharacterStyle = {
    get: getCharacterStyle,
    set: setCharacterStyle,
    toggle: toggleCharacterStyle,
  };
}
