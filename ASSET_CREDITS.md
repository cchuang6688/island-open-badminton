# Asset Credits

## Player character model (skinned humanoid)

| Item | Source | Author | Licence |
| --- | --- | --- | --- |
| Skinned player body, skeleton (20 bones), court shoes, hands, skirt | Generated at runtime by `src/characters/SkinnedAvatar.ts` | Island Open 3D project | Same as this repository (original work) |
| Stroke / locomotion animation clips (clear, drop, smash, jump smash, drive, backhand, net, lift, serve, dive, celebrate, dejected, prep, split step, run, idle) | Authored as `THREE.AnimationClip`s in `src/characters/AvatarClips.ts` | Island Open 3D project | Same as this repository (original work) |
| Head, face and hair styles | Re-used from the procedural character in `src/characters/ProceduralCharacter.ts` | Island Open 3D project | Same as this repository (original work) |

No external model, texture or animation file is embedded in `dist/index.html`.

## Third-party candidates that were evaluated but NOT used

These were reviewed while choosing the player model and are listed only for transparency:

- **Cesium Man** — KhronosGroup glTF-Sample-Assets (`Models/CesiumMan`), CC-BY 4.0 by Cesium.
  Not used: its texture carries the Cesium logo (a separate trademark licence,
  `LicenseRef-LegalMark-Cesium`), a single baked texture cannot take team colours, and its
  proportions do not match the motion rig.
- **Rigged Figure / Rigged Simple** — KhronosGroup glTF-Sample-Assets, CC-BY 4.0 by Cesium.
  Not used: skinning test meshes, less human-looking than the generated body.
- Mixamo-derived characters (three.js `Xbot`, `Soldier`, `Michelle`, ...): excluded because the
  Mixamo licence does not allow redistributing the character files.

## Libraries

- [three.js](https://github.com/mrdoob/three.js) — MIT licence.
