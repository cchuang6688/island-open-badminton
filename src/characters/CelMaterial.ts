import * as THREE from 'three';

let sharedToonGradient: THREE.DataTexture | null = null;
let sharedSoftSportsGradient: THREE.DataTexture | null = null;

/** 4-step hard toon ramp shared by every cel-shaded character material */
export function getToonGradientMap(): THREE.DataTexture {
  if (sharedToonGradient) return sharedToonGradient;
  const colors = new Uint8Array([92, 158, 222, 255]);
  const tex = new THREE.DataTexture(colors, colors.length, 1, THREE.RedFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  sharedToonGradient = tex;
  return tex;
}

/** Smoother 5-step stylized sports ramp for richer broadcast-lit athlete shading */
export function getSoftSportsGradientMap(): THREE.DataTexture {
  if (sharedSoftSportsGradient) return sharedSoftSportsGradient;
  const colors = new Uint8Array([104, 148, 188, 224, 255]);
  const tex = new THREE.DataTexture(colors, colors.length, 1, THREE.RedFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  sharedSoftSportsGradient = tex;
  return tex;
}

export function createCelMat(color: number, emissive = 0x000000): THREE.MeshToonMaterial {
  return new THREE.MeshToonMaterial({
    color,
    emissive,
    gradientMap: getToonGradientMap(),
  });
}

export type AthleteSurface = 'fabric' | 'skin' | 'shoe' | 'toon';

export interface AthleteMatOptions {
  color: number;
  emissive?: number;
  emissiveIntensity?: number;
  map?: THREE.Texture;
  surface?: AthleteSurface;
  side?: THREE.Side;
}

/**
 * Stylized sports broadcast material for skinned athletes.
 * - 'fabric' / 'skin' / 'shoe': high-roughness MeshStandardMaterial with subtle self-lit bounce
 *   so jerseys, skin, and court shoes show richer form without looking flat or muddy.
 * - 'toon': 5-step softer sports toon shading with optional texture map.
 */
export function createAthleteMat(options: AthleteMatOptions): THREE.Material {
  const {
    color,
    emissive,
    emissiveIntensity,
    map,
    surface = 'toon',
    side = THREE.FrontSide,
  } = options;

  if (surface === 'toon') {
    return new THREE.MeshToonMaterial({
      color,
      emissive: emissive ?? 0x000000,
      emissiveIntensity: emissiveIntensity ?? 1,
      map: map ?? null,
      gradientMap: getSoftSportsGradientMap(),
      side,
    });
  }

  const roughness = surface === 'fabric' ? 0.82 : surface === 'skin' ? 0.7 : 0.46;
  const metalness = surface === 'shoe' ? 0.08 : 0.03;
  const defaultLift = surface === 'fabric' ? 0.08 : surface === 'skin' ? 0.07 : 0.04;

  return new THREE.MeshStandardMaterial({
    color,
    map: map ?? null,
    roughness,
    metalness,
    emissive: emissive ?? (map ? 0xffffff : color),
    emissiveMap: map ?? null,
    emissiveIntensity: emissiveIntensity ?? defaultLift,
    side,
  });
}

