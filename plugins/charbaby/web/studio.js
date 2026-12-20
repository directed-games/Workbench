/**
 * AAA 2027 Digital Human Studio — Three.js r187 WebGPU + directed-lighting inside Directed Workbench.
 * Exposes `window.__charbabyStudio` for headless Playwright WebGPU visual verification & benchmarking.
 */
import * as THREE from 'three/webgpu';
import { uniform, texture, uv, vec3, vec4, float, clamp, smoothstep, length, positionView, normalWorld } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import {
  createRenderer,
  createDirectedLighting,
  LOOK_THEMES,
  applyLookPreset,
  inspectMaterials,
  createDebugViewController,
} from 'directed-lighting';
import { upgradeCharbabyMaterialsWebGPU } from '/shell/charbaby-materials-webgpu.js';

const API = '/api/p/nfgames.charbaby';
const $ = (id) => document.getElementById(id);
const urlParams = new URLSearchParams(location.search);

const state = {
  renderer: null,
  scene: null,
  camera: null,
  controls: null,
  rig: null,
  debugViews: null,
  loader: null,
  modelRoot: null,
  extraRoots: [],
  materialCtrl: null,
  extraMaterialCtrls: [],
  currentGlbPath: null,
  characterCount: Math.max(0, Math.min(5, Number(urlParams.get('count') ?? 1))),
  activeLod: 'lod0',
  availableAssets: [],
  reviewChoice: 'tie',
  scenePropsGroup: null,
  headCenter: new THREE.Vector3(0, 1.62, 0),
  headRadius: 0.13,
  hideScalpHair: true,
  wireframe: false,
  clayMode: false,
  customAovMode: null,
  clayMat: null,
  savedMats: new Map(),
  savedVis: new Map(),
  orbitLight: false,
  lightAngle: 0,
  activeLight: 'neutral_diffuse',
  activeExpr: 'neutral',
  speechActive: false,
  speechPhase: 0,
  frameTimes: [],
  workTimes: [],
  lastTick: performance.now(),
  studioLights: {},
  lightingUniforms: {
    keyDir: uniform(new THREE.Vector3(0.45, 0.35, 0.82).normalize()),
    keyColor: uniform(new THREE.Color(1.0, 0.98, 0.96)),
    keyStrength: uniform(1.0),
    backDir: uniform(new THREE.Vector3(0.0, 0.25, -0.95).normalize()),
    backColor: uniform(new THREE.Color(1.0, 0.95, 0.90)),
    backStrength: uniform(0.35),
  },
  stats: { tris: 0, meshes: 0, morphs: 0, bones: 0, maxSamplers: 0 },
};

function setBanner(msg) {
  const el = $('statusBanner');
  if (el) el.textContent = msg;
}

function fileUrl(absPath) {
  return `${API}/file?path=${encodeURIComponent(absPath)}`;
}

function isScalpHairObject(obj) {
  const n = (obj.name || '').toLowerCase();
  if (n.includes('brow') || n.includes('lash') || n.includes('vellus') || n.includes('beard') || n.includes('facial_hair') || n.includes('stubble') || n.includes('mustache')) return false;
  return n.includes('hair') || n.includes('bob') || n.includes('scalp_groom') || n.includes('strand');
}

function computeHeadAnchor(root) {
  root.updateMatrixWorld(true);
  const eyeCenters = [];
  const box = new THREE.Box3();
  root.traverse((o) => {
    if (!o.isMesh || !o.visible) return;
    if (isScalpHairObject(o)) return;
    const nl = (o.name || '').toLowerCase();
    const b = new THREE.Box3().setFromObject(o);
    if (!b.isEmpty()) {
      box.union(b);
      if ((nl.includes('iris') || nl.includes('cornea')) && !nl.includes('occ') && !nl.includes('tear')) {
        eyeCenters.push(b.getCenter(new THREE.Vector3()));
      }
    }
  });
  if (eyeCenters.length >= 2) {
    const mid = new THREE.Vector3();
    for (const c of eyeCenters) mid.add(c);
    mid.divideScalar(eyeCenters.length);
    state.headCenter.set(mid.x, mid.y - 0.015, mid.z - 0.03);
    state.headRadius = 0.125;
  } else if (!box.isEmpty()) {
    const sz = box.getSize(new THREE.Vector3());
    const c = box.getCenter(new THREE.Vector3());
    // Full body standing on Y=0 -> focus head near top 10%
    if (sz.y > 0.85) {
      state.headCenter.set(c.x, box.max.y - 0.12, c.z);
      state.headRadius = 0.13;
    } else {
      state.headCenter.copy(c);
      state.headRadius = Math.max(sz.x, sz.y, sz.z) * 0.52;
    }
  }
}

function setCameraPreset(name) {
  const hc = state.headCenter;
  const presets = {
    front: [0, 0, 0.72, 0, -0.005],
    '45_left': [42, 0, 0.74, 0, -0.005],
    '45_right': [-42, 0, 0.74, 0, -0.005],
    profile_left: [90, 0, 0.74, 0, -0.005],
    profile_right: [-90, 0, 0.74, 0, -0.005],
    '135_left': [135, 0, 0.74, 0, -0.005],
    '135_right': [-135, 0, 0.74, 0, -0.005],
    back: [180, 0, 0.74, 0, -0.005],
    elevated: [0, 22, 0.74, 0, 0.005],
    depressed: [0, -18, 0.74, 0, -0.015],
    closeup_eyes: [8, 2, 0.30, 0, 0.022],
    closeup_eye_left: [0, 1, 0.165, 0.032, 0.024],
    closeup_eye_oblique: [38, 2, 0.24, 0.025, 0.022],
    closeup_mouth: [0, -2, 0.28, 0, -0.066],
    closeup_mouth_oblique: [36, -6, 0.28, 0, -0.066],
    closeup_beard: [28, -4, 0.34, 0, -0.072],
    closeup_neck: [22, -4, 0.48, 0, -0.105],
    bust: [16, 4, 0.92, 0, -0.04],
  };
  const [yawDeg, pitchDeg, dist, tx, ty] = presets[name] || presets.front;
  const yaw = THREE.MathUtils.degToRad(yawDeg);
  const pitch = THREE.MathUtils.degToRad(pitchDeg);
  const target = new THREE.Vector3(hc.x + tx, hc.y + ty, hc.z);
  const pos = target.clone().add(new THREE.Vector3(
    Math.sin(yaw) * Math.cos(pitch) * dist,
    Math.sin(pitch) * dist,
    Math.cos(yaw) * Math.cos(pitch) * dist
  ));
  state.camera.position.copy(pos);
  state.controls.target.copy(target);
  state.controls.update();
  document.querySelectorAll('[data-cam]').forEach((b) => b.classList.toggle('on', b.dataset.cam === name));
}

function setCameraDistance(distMeters) {
  const hc = state.headCenter;
  const target = new THREE.Vector3(hc.x, hc.y - 0.005, hc.z);
  state.camera.position.set(target.x, target.y, target.z + Number(distMeters));
  state.controls.target.copy(target);
  state.controls.update();
}

function disposeRootObject(root) {
  if (!root) return;
  root.traverse((o) => {
    if (!o.isMesh) return;
    if (o.geometry) o.geometry.dispose();
    for (const m of [].concat(o.material || [])) {
      if (!m) continue;
      for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap']) {
        if (m[k] && typeof m[k].dispose === 'function') m[k].dispose();
      }
      if (typeof m.dispose === 'function') m.dispose();
    }
  });
}

function clearLoadedCharacters() {
  if (state.modelRoot) {
    state.scene.remove(state.modelRoot);
    disposeRootObject(state.modelRoot);
    state.modelRoot = null;
  }
  for (const r of state.extraRoots) {
    state.scene.remove(r);
    disposeRootObject(r);
  }
  state.extraRoots = [];
  state.extraMaterialCtrls = [];
  state.materialCtrl = null;
  state.savedMats.clear();
  state.savedVis.clear();
  state.clayMode = false;
  state.customAovMode = null;
}

function setLightingPreset(name) {
  state.activeLight = name;
  const { key, fill, rim, backL, backR, hemi } = state.studioLights;
  const hc = state.headCenter;
  const lu = state.lightingUniforms;

  const place = (light, dx, dy, dz, intensity, hex) => {
    light.position.set(hc.x + dx, hc.y + dy, hc.z + dz);
    light.target.position.copy(hc);
    light.target.updateMatrixWorld();
    light.intensity = intensity;
    light.color.setHex(hex);
  };
  // Enable shadow casting on backL/backR strictly during backlight mode so rear lights never leak specular through the skull onto the nose!
  const isBackMode = name === 'backlight';
  if (backL) backL.castShadow = isBackMode;
  if (backR) backR.castShadow = isBackMode;

  // R03: Hide outdoor sky dome in studio lighting presets so neutral_diffuse renders on true 18% neutral grey (never desert sky!)
  const setSkyVisible = (vis) => {
    if (state.rig?.sky?.mesh) state.rig.sky.mesh.visible = vis;
    state.scene?.traverse((o) => {
      if (o.isMesh && (o.name || '').toLowerCase().includes('sky')) o.visible = vis;
    });
  };

  if (name === 'neutral_diffuse') {
    if (state.rig) {
      applyLookPreset(LOOK_THEMES['studio-neutral'], { sky: state.rig.sky, post: state.rig.post });
      setSkyVisible(false);
      state.scene.background = new THREE.Color(0x525458);
      state.scene.environmentIntensity = 0.48;
    }
    // R03 Cycles-matched soft studio balance (softens hard bald-scalp highlights & deep orbital caves without flattening form!)
    place(key, 0.95, 0.65, 1.50, 1.55, 0xfffcf9);
    place(fill, -1.15, 0.25, 1.30, 1.12, 0xf7faff);
    place(rim, 0.0, 1.25, -0.45, 0.45, 0xffffff);
    place(backL, 0.85, 0.45, -1.35, 0.30, 0xfffaf6);
    place(backR, -0.85, 0.45, -1.35, 0.30, 0xfffaf6);
    hemi.intensity = 0.68;
    lu.keyDir.value.set(0.95, 0.65, 1.50).normalize();
    lu.keyColor.value.setHex(0xfffcf9);
    lu.keyStrength.value = 0.85;
    lu.backDir.value.set(0.0, 0.45, -1.35).normalize();
    lu.backColor.value.setHex(0xfffaf6);
    lu.backStrength.value = 0.28;
  } else if (name === 'hard_side') {
    if (state.rig) {
      setSkyVisible(false);
      state.scene.background = new THREE.Color(0x1b1d22);
      state.scene.environmentIntensity = 0.16;
    }
    place(key, 1.8, 0.35, 0.35, 3.2, 0xfff4e8);
    place(fill, -1.4, 0.10, 1.1, 0.28, 0xc8dcff);
    place(rim, 0.0, 1.0, -1.0, 0.22, 0xffffff);
    place(backL, 0.7, 0.3, -1.2, 0.12, 0xfff0e0);
    place(backR, -0.7, 0.3, -1.2, 0.12, 0xfff0e0);
    hemi.intensity = 0.16;
    lu.keyDir.value.set(1.8, 0.35, 0.35).normalize();
    lu.keyColor.value.setHex(0xfff4e8);
    lu.keyStrength.value = 1.35;
    lu.backStrength.value = 0.08;
  } else if (name === 'backlight') {
    if (state.rig) {
      setSkyVisible(false);
      state.scene.background = new THREE.Color(0x1f2228);
      state.scene.environmentIntensity = 0.18;
    }
    place(key, 0.0, 0.20, 1.6, 0.55, 0xedf2ff);
    place(fill, -1.0, 0.1, 1.2, 0.25, 0xdce6ff);
    place(rim, 0.0, 1.1, -1.3, 1.6, 0xffeed8);
    place(backL, 0.55, 0.25, -1.45, 2.4, 0xffe6c8);
    place(backR, -0.55, 0.25, -1.45, 2.4, 0xffe6c8);
    hemi.intensity = 0.18;
    lu.keyDir.value.set(0.0, 0.20, 1.6).normalize();
    lu.keyColor.value.setHex(0xedf2ff);
    lu.keyStrength.value = 0.35;
    lu.backDir.value.set(0.0, 0.25, -1.25).normalize();
    lu.backColor.value.setHex(0xffe0b8);
    lu.backStrength.value = 2.15;
  } else if (name === 'daylight') {
    if (state.rig) {
      applyLookPreset(LOOK_THEMES['sunny-16-exterior'], { sky: state.rig.sky, post: state.rig.post });
      setSkyVisible(true);
      state.scene.background = new THREE.Color(0x5d7698);
      state.scene.environmentIntensity = 0.70;
    }
    place(key, 1.2, 1.6, 1.4, 2.9, 0xfff2dc);
    place(fill, -1.2, 0.8, 1.0, 1.0, 0xb8d4ff);
    place(rim, 0.0, -1.0, 0.9, 0.40, 0xded2be);
    place(backL, 0.7, 0.7, -1.1, 0.55, 0xd8e8ff);
    place(backR, -0.7, 0.7, -1.1, 0.55, 0xd8e8ff);
    hemi.intensity = 0.65;
    lu.keyDir.value.set(1.2, 1.6, 1.4).normalize();
    lu.keyColor.value.setHex(0xfff2dc);
    lu.keyStrength.value = 1.25;
    lu.backStrength.value = 0.25;
  } else if (name === 'low_light') {
    if (state.rig) {
      applyLookPreset(LOOK_THEMES['cathedral-chiaroscuro'], { sky: state.rig.sky, post: state.rig.post });
      setSkyVisible(false);
      state.scene.background = new THREE.Color(0x11141c);
      state.scene.environmentIntensity = 0.14;
    }
    place(key, 1.0, 0.55, 1.1, 1.45, 0xffbe82);
    place(fill, -1.2, 0.3, 0.9, 0.22, 0x6f8ec8);
    place(rim, -1.1, 0.8, -1.0, 1.6, 0x8db4ff);
    place(backL, 0.8, 0.4, -1.1, 0.18, 0x80a0d8);
    place(backR, -0.8, 0.4, -1.1, 0.55, 0x80a0d8);
    hemi.intensity = 0.12;
    lu.keyDir.value.set(1.0, 0.55, 1.1).normalize();
    lu.keyColor.value.setHex(0xffbe82);
    lu.keyStrength.value = 0.80;
    lu.backDir.value.set(-1.1, 0.8, -1.0).normalize();
    lu.backColor.value.setHex(0x8db4ff);
    lu.backStrength.value = 0.50;
  } else {
    if (state.rig) {
      applyLookPreset(LOOK_THEMES['studio-neutral'], { sky: state.rig.sky, post: state.rig.post });
      setSkyVisible(true);
      state.scene.background = null;
      state.scene.environmentIntensity = 0.60;
    }
    place(key, 0.8, 0.75, 1.4, 1.75, 0xffffff);
    place(fill, -1.0, 0.3, 1.1, 0.95, 0xf4f7ff);
    place(rim, 0.0, 1.0, -1.2, 0.9, 0xffffff);
    place(backL, 0.6, 0.4, -1.2, 0.45, 0xffffff);
    place(backR, -0.6, 0.4, -1.2, 0.45, 0xffffff);
    hemi.intensity = 0.45;
  }
  document.querySelectorAll('[data-light]').forEach((b) => b.classList.toggle('on', b.dataset.light === name));
}

function restoreDebugOverrides() {
  if (state.savedMats.size) {
    for (const [mesh, mat] of state.savedMats) mesh.material = mat;
    state.savedMats.clear();
  }
  if (state.savedVis.size) {
    for (const [mesh, vis] of state.savedVis) mesh.visible = vis;
    state.savedVis.clear();
  }
  state.clayMode = false;
  state.customAovMode = null;
}

function buildCustomAovMaterial(mode, orig) {
  const wgpu = orig?.userData?.charbabyWebGPU || {};
  const dm = wgpu.debugMaps || {};
  const shader = wgpu.shader || 'standard';
  const map = dm.map || orig?.map || null;
  const rghMap = dm.roughnessMap || orig?.roughnessMap || null;
  const packed = dm.pbr_packed || null;
  const uvCoord = uv();
  const useVCol = Boolean(orig?.vertexColors || wgpu.vertexColors);
  const alphaTest = Number(orig?.alphaTest || 0);

  const m = new THREE.MeshBasicNodeMaterial({
    name: `aov-${mode}-${orig?.name || 'mat'}`,
    fog: false,
    side: orig?.side ?? THREE.FrontSide,
    vertexColors: mode === 'albedo' ? useVCol : false,
    alphaTest: alphaTest > 0 ? alphaTest : 0,
  });
  if (alphaTest > 0 && map) {
    m.opacityNode = texture(map, uvCoord).a;
  }

  if (mode === 'albedo') {
    if (map && useVCol) {
      m.map = map;
      m.color = new THREE.Color(0xffffff);
    } else if (map) {
      m.colorNode = vec4(texture(map, uvCoord).rgb, 1.0);
    } else if (useVCol) {
      m.color = new THREE.Color(0xffffff);
    } else {
      const c = orig?.color ? orig.color : new THREE.Color(0x888888);
      m.colorNode = vec4(vec3(c.r, c.g, c.b), 1.0);
    }
  } else if (mode === 'roughness') {
    const rNode = rghMap ? texture(rghMap, uvCoord).g : float(typeof orig?.roughness === 'number' ? orig.roughness : 0.55);
    m.colorNode = vec4(rNode, rNode, rNode, 1.0);
  } else if (mode === 'metalrough') {
    const mVal = typeof orig?.metalness === 'number' ? orig.metalness : 0.0;
    const rNode = rghMap ? texture(rghMap, uvCoord).g : float(typeof orig?.roughness === 'number' ? orig.roughness : 0.55);
    m.colorNode = vec4(float(mVal), rNode, float(0.15), 1.0);
  } else if (mode === 'specular') {
    if (shader === 'skin' && packed) {
      const pk = texture(packed, uvCoord);
      const zoneRough = clamp(pk.b.mul(2.0), 0.65, 1.35);
      const oilZone = smoothstep(0.98, 0.72, zoneRough);
      const f0 = float(orig?.specularIntensity ?? 0.30);
      m.colorNode = vec4(f0, oilZone.mul(0.85), pk.g.mul(0.5), 1.0);
    } else {
      const f0 = float(orig?.specularIntensity ?? 0.30);
      m.colorNode = vec4(f0, f0, f0, 1.0);
    }
  } else if (mode === 'sss') {
    if (shader === 'skin' && packed) {
      const pk = texture(packed, uvCoord);
      const sssAmt = clamp(pk.r.mul(pk.a.mul(2.0)), 0.0, 1.0);
      m.colorNode = vec4(sssAmt, sssAmt.mul(0.38), sssAmt.mul(0.24), 1.0);
    } else if (shader === 'skin' && dm.sss_thickness) {
      const t = texture(dm.sss_thickness, uvCoord).r;
      m.colorNode = vec4(t, t.mul(0.38), t.mul(0.24), 1.0);
    } else {
      m.colorNode = vec4(0.05, 0.05, 0.06, 1.0);
    }
  } else if (mode === 'thickness') {
    if (packed) {
      const t = texture(packed, uvCoord).r;
      m.colorNode = vec4(t, t, t, 1.0);
    } else if (dm.sss_thickness) {
      const t = texture(dm.sss_thickness, uvCoord).r;
      m.colorNode = vec4(t, t, t, 1.0);
    } else {
      m.colorNode = vec4(0.25, 0.25, 0.25, 1.0);
    }
  } else if (mode === 'ao') {
    if (packed) {
      const c = clamp(texture(packed, uvCoord).g.sub(0.55).div(0.45), 0.0, 1.0);
      m.colorNode = vec4(c, c, c, 1.0);
    } else if (dm.cavity_ao) {
      const c = clamp(texture(dm.cavity_ao, uvCoord).r.sub(0.55).div(0.45), 0.0, 1.0);
      m.colorNode = vec4(c, c, c, 1.0);
    } else {
      m.colorNode = vec4(0.85, 0.85, 0.85, 1.0);
    }
  } else if (mode === 'masks') {
    if (dm.wrinkle_mask) {
      m.colorNode = vec4(texture(dm.wrinkle_mask, uvCoord).rgb, 1.0);
    } else if (packed) {
      const pk = texture(packed, uvCoord);
      m.colorNode = vec4(pk.b, pk.a, pk.r, 1.0);
    } else {
      m.colorNode = vec4(0.15, 0.15, 0.15, 1.0);
    }
  } else if (mode === 'depth') {
    const d = clamp(float(1.0).sub(length(positionView).sub(0.18).div(0.85)), 0.0, 1.0);
    m.colorNode = vec4(d, d, d, 1.0);
  } else if (mode === 'normals') {
    m.colorNode = vec4(normalWorld.normalize().mul(0.5).add(0.5), 1.0);
  }
  return m;
}

function setDebugMode(mode) {
  restoreDebugOverrides();
  if (state.debugViews) state.debugViews.setMode('lit');

  const isOverlayMesh = (o) => {
    const nl = (o.name || '').toLowerCase();
    return nl.includes('cornea') || nl.includes('occlusion') || nl.includes('tear');
  };

  const customModes = new Set(['albedo', 'roughness', 'metalrough', 'specular', 'sss', 'thickness', 'ao', 'masks', 'depth', 'normals']);
  if (mode === 'clay') {
    if (!state.clayMat) {
      state.clayMat = new THREE.MeshStandardNodeMaterial({ color: 0x9b968e, roughness: 0.62, metalness: 0.0 });
    }
    state.clayMode = true;
    state.customAovMode = 'clay';
    state.modelRoot?.traverse((o) => {
      if (!o.isMesh || !o.visible) return;
      if (isOverlayMesh(o)) {
        state.savedVis.set(o, o.visible);
        o.visible = false;
        return;
      }
      state.savedMats.set(o, o.material);
      o.material = state.clayMat;
    });
  } else if (customModes.has(mode)) {
    state.customAovMode = mode;
    state.modelRoot?.traverse((o) => {
      if (!o.isMesh || !o.visible) return;
      if (isOverlayMesh(o)) {
        state.savedVis.set(o, o.visible);
        o.visible = false;
        return;
      }
      state.savedMats.set(o, o.material);
      if (Array.isArray(o.material)) {
        o.material = o.material.map((orig) => buildCustomAovMaterial(mode, orig));
      } else {
        o.material = buildCustomAovMaterial(mode, o.material);
      }
    });
  } else if (mode === 'mesh_id') {
    window.__charbabyStudio?.setMeshIdMode(true);
  } else if (mode === 'direct' || mode === 'indirect') {
    window.__charbabyStudio?.setLightingComponentMode(mode);
  } else if (state.debugViews && mode !== 'lit') {
    state.debugViews.setMode(mode);
  }
  document.querySelectorAll('[data-debug]').forEach((b) => b.classList.toggle('on', b.dataset.debug === mode));
}

/** R07: Drive dynamic wrinkle intensities strictly from active FACS morph strain (zero disconnected sliders!). */
function computeWrinklesFromMorphs(map) {
  const m = map || {};
  const g = (k) => Math.max(0, Number(m[k] || 0));
  const union = (pairs) => {
    let comp = 1.0;
    for (const [k, gain] of pairs) comp *= 1.0 - Math.min(1.0, g(k) * gain);
    return Math.min(1.15, 1.0 - comp);
  };
  const wBrow = union([
    ['browDownLeft', 0.85], ['browDownRight', 0.85],
    ['eyeSquintLeft', 0.60], ['eyeSquintRight', 0.60],
    ['noseSneerLeft', 0.45], ['noseSneerRight', 0.45],
  ]);
  const wFore = union([
    ['browInnerUp', 0.95], ['browOuterUpLeft', 0.80], ['browOuterUpRight', 0.80],
    ['eyeWideLeft', 0.30], ['eyeWideRight', 0.30],
  ]);
  const wSmile = union([
    ['mouthSmileLeft', 0.85], ['mouthSmileRight', 0.85],
    ['cheekSquintLeft', 0.75], ['cheekSquintRight', 0.75],
    ['mouthPucker', 0.55], ['mouthFunnel', 0.45],
    ['mouthDimpleLeft', 0.40], ['mouthDimpleRight', 0.40],
    ['mouthPressLeft', 0.35], ['mouthPressRight', 0.35],
  ]);
  return [wBrow, wFore, wSmile];
}

function applyMorphAndRigExpression(name) {
  state.activeExpr = name;
  state.speechActive = name === 'speech';
  // R07 Muscle-informed anatomical FACS presets (Duchenne smile couples cheek + lower lid + crow's feet!)
  const presets = {
    neutral: {},
    blink: { eyeBlinkLeft: 1.0, eyeBlinkRight: 1.0 },
    squint: { eyeSquintLeft: 0.90, eyeSquintRight: 0.90, cheekSquintLeft: 0.65, cheekSquintRight: 0.65, browDownLeft: 0.25, browDownRight: 0.25 },
    smile: { mouthSmileLeft: 0.90, mouthSmileRight: 0.90, cheekSquintLeft: 0.78, cheekSquintRight: 0.78, eyeSquintLeft: 0.55, eyeSquintRight: 0.55, mouthDimpleLeft: 0.30, mouthDimpleRight: 0.30, noseSneerLeft: 0.14, noseSneerRight: 0.14 },
    frown: { browDownLeft: 0.92, browDownRight: 0.92, mouthFrownLeft: 0.72, mouthFrownRight: 0.72, noseSneerLeft: 0.22, noseSneerRight: 0.22, mouthPressLeft: 0.35, mouthPressRight: 0.35 },
    brow_raise: { browInnerUp: 0.95, browOuterUpLeft: 0.85, browOuterUpRight: 0.85, eyeWideLeft: 0.35, eyeWideRight: 0.35 },
    asymmetric: { mouthSmileLeft: 0.82, cheekSquintLeft: 0.55, browOuterUpLeft: 0.82, browDownRight: 0.45, eyeSquintRight: 0.72 },
    jaw_open: { jawOpen: 0.78, mouthFunnel: 0.14, mouthUpperUpLeft: 0.28, mouthUpperUpRight: 0.28, mouthLowerDownLeft: 0.22, mouthLowerDownRight: 0.22 },
    pucker: { mouthPucker: 0.90, mouthFunnel: 0.25 },
    lip_press: { mouthPressLeft: 0.88, mouthPressRight: 0.88, mouthClose: 0.55 },
    viseme_aa: { jawOpen: 0.65, viseme_aa: 0.95, mouthLowerDownLeft: 0.25, mouthLowerDownRight: 0.25 },
    viseme_O: { jawOpen: 0.35, mouthFunnel: 0.72, mouthPucker: 0.45, viseme_O: 0.95 },
    viseme_EE: { jawOpen: 0.18, mouthSmileLeft: 0.55, mouthSmileRight: 0.55, mouthStretchLeft: 0.45, mouthStretchRight: 0.45, viseme_E: 0.90 },
    viseme_FF: { jawOpen: 0.08, mouthRollLower: 0.75, mouthUpperUpLeft: 0.35, mouthUpperUpRight: 0.35, viseme_FF: 0.90 },
    viseme_MM: { jawOpen: 0.0, mouthClose: 0.90, mouthPressLeft: 0.65, mouthPressRight: 0.65, mouthRollUpper: 0.22, mouthRollLower: 0.22 },
    speech: { jawOpen: 0.42, mouthFunnel: 0.32, viseme_aa: 0.35 },
  };
  const morphs = presets[name] || presets.neutral;
  setMorphWeights(morphs);
  document.querySelectorAll('[data-expr]').forEach((b) => b.classList.toggle('on', b.dataset.expr === name));
}

function setMorphWeights(map) {
  const roots = [state.modelRoot, ...state.extraRoots].filter(Boolean);
  for (const root of roots) {
    root.traverse((o) => {
      if (!o.isMesh || !o.morphTargetDictionary || !o.morphTargetInfluences) return;
      for (let i = 0; i < o.morphTargetInfluences.length; i++) o.morphTargetInfluences[i] = 0;
      for (const [k, v] of Object.entries(map)) {
        const idx = o.morphTargetDictionary[k];
        if (idx !== undefined) o.morphTargetInfluences[idx] = v;
      }
    });
  }
  // R07: Automatically derive wrinkle strain directly from active morphs!
  const [wb, wf, ws] = computeWrinklesFromMorphs(map);
  if ($('wBrow')) { $('wBrow').value = wb; $('wBrowVal').textContent = wb.toFixed(2); }
  if ($('wFore')) { $('wFore').value = wf; $('wForeVal').textContent = wf.toFixed(2); }
  if ($('wSmile')) { $('wSmile').value = ws; $('wSmileVal').textContent = ws.toFixed(2); }
  state.materialCtrl?.setWrinkleWeights(wb, wf, ws);
  for (const c of state.extraMaterialCtrls) c?.setWrinkleWeights(wb, wf, ws);
}

function applyWorldBoneDelta(bone, eulerWorld) {
  if (!bone.userData._restQuat) bone.userData._restQuat = bone.quaternion.clone();
  const rest = bone.userData._restQuat;
  if (Math.abs(eulerWorld.x) < 1e-6 && Math.abs(eulerWorld.y) < 1e-6 && Math.abs(eulerWorld.z) < 1e-6) {
    bone.quaternion.copy(rest);
    return;
  }
  const qParentWorld = new THREE.Quaternion();
  if (bone.parent) {
    bone.parent.updateWorldMatrix(true, false);
    bone.parent.getWorldQuaternion(qParentWorld);
  }
  const qDeltaWorld = new THREE.Quaternion().setFromEuler(eulerWorld);
  // Convert world-axis rotation cleanly into bone local space: qLocal = qParent^-1 * qDeltaWorld * qParent * qRest
  const qLocal = qParentWorld.clone().invert().multiply(qDeltaWorld).multiply(qParentWorld).multiply(rest);
  bone.quaternion.copy(qLocal);
}

function applyGazeAndNeck() {
  if (!state.modelRoot) return;
  const ghDeg = Number($('gazeH').value);
  const gvDeg = Number($('gazeV').value);
  const nyDeg = Number($('neckYaw').value);
  const gh = THREE.MathUtils.degToRad(ghDeg);
  const gv = THREE.MathUtils.degToRad(gvDeg);
  const ny = THREE.MathUtils.degToRad(nyDeg);
  // Subtle optical convergence (+1.2 deg toe-in for close-up focus when gaze is active or centered)
  const conv = (Math.abs(ghDeg) > 0.1 || Math.abs(gvDeg) > 0.1) ? THREE.MathUtils.degToRad(1.2) : 0;
  $('gazeHVal').textContent = `${ghDeg}°`;
  $('gazeVVal').textContent = `${gvDeg}°`;
  $('neckYawVal').textContent = `${nyDeg}°`;
  // Apply neck/head FIRST so parent world matrices are updated before eye bones compute parent-space deltas!
  const eyeBones = [];
  state.modelRoot.traverse((o) => {
    if (!o.isBone) return;
    const nl = (o.name || '').toLowerCase();
    if (nl === 'neck_01') {
      applyWorldBoneDelta(o, new THREE.Euler(0, ny * 0.45, 0, 'YXZ'));
    } else if (nl === 'neck_02') {
      applyWorldBoneDelta(o, new THREE.Euler(0, ny * 0.25, 0, 'YXZ'));
    } else if (nl === 'head') {
      applyWorldBoneDelta(o, new THREE.Euler(0, ny * 0.30, 0, 'YXZ'));
    } else if (nl === 'eye_l' || nl === 'eye_r') {
      eyeBones.push([nl, o]);
    }
  });
  for (const [nl, o] of eyeBones) {
    // Positive gh looks character-left (+Y yaw); positive gv looks up (-X pitch in Three.js Y-up, +Z forward)
    const yaw = nl === 'eye_l' ? (gh - conv) : (gh + conv);
    applyWorldBoneDelta(o, new THREE.Euler(-gv, yaw, 0, 'YXZ'));
  }
  // R04.1 Gaze-dependent eyelid tracking: vertical (up/down) AND horizontal (in/out) subtle lid follow; (0,0) resets cleanly!
  const downW = Math.max(0, Math.min(1, -gvDeg / 22.0));
  const upW = Math.max(0, Math.min(1, gvDeg / 22.0));
  const lookCharLeft = Math.max(0, Math.min(1, ghDeg / 28.0));
  const lookCharRight = Math.max(0, Math.min(1, -ghDeg / 28.0));
  state.modelRoot.traverse((o) => {
    if (!o.isMesh || !o.morphTargetDictionary || !o.morphTargetInfluences) return;
    const setIf = (k, v) => { const i = o.morphTargetDictionary[k]; if (i !== undefined) o.morphTargetInfluences[i] = v; };
    setIf('eyeLookDownLeft', downW);
    setIf('eyeLookDownRight', downW);
    setIf('eyeLookUpLeft', upW);
    setIf('eyeLookUpRight', upW);
    setIf('eyeLookOutLeft', lookCharLeft * 0.65);
    setIf('eyeLookInRight', lookCharLeft * 0.65);
    setIf('eyeLookInLeft', lookCharRight * 0.65);
    setIf('eyeLookOutRight', lookCharRight * 0.65);
  });
}

async function loadAsset(glbPath, countOverride = null) {
  const count = countOverride !== null ? Math.max(0, Math.min(5, Number(countOverride))) : state.characterCount;
  state.characterCount = count;
  state.currentGlbPath = glbPath;
  document.querySelectorAll('[data-count]').forEach((b) => b.classList.toggle('on', Number(b.dataset.count) === count));
  const modeLabel = count === 0 ? '0× Empty Baseline' : (count === 1 ? '1× Hero Close-Up' : `${count}× Gameplay Concurrency`);
  if ($('hudScene')) $('hudScene').textContent = modeLabel;

  setBanner(count === 0 ? 'Empty scene baseline (0 characters)' : `Loading ${count}× ${glbPath}…`);
  clearLoadedCharacters();

  let tris = 0, meshes = 0, morphs = 0;
  const bones = new Set();
  const offsets = count === 1 ? [[0, 0, 0]]
    : count === 2 ? [[-0.26, 0, 0], [0.26, 0, 0]]
    : count === 3 ? [[0, 0, 0], [-0.42, 0, -0.18], [0.42, 0, -0.18]]
    : [[0, 0, 0], [-0.40, 0, -0.15], [0.40, 0, -0.15], [-0.78, 0, -0.35], [0.78, 0, -0.35]];

  let upgradedTotal = 0;
  for (let idx = 0; idx < count; idx++) {
    const gltf = await state.loader.loadAsync(fileUrl(glbPath));
    const root = gltf.scene;
    const [ox, oy, oz] = offsets[idx] || [idx * 0.45, 0, -0.25];
    root.position.set(ox, oy, oz);
    if (idx > 0) root.rotation.y = (idx % 2 === 1 ? 0.22 : -0.22);
    const ctrl = await upgradeCharbabyMaterialsWebGPU(root, gltf.parser, state.lightingUniforms);
    upgradedTotal += ctrl.upgradedCount;

    root.traverse((o) => {
      if (o.isBone) bones.add(o);
      if (!o.isMesh) return;
      if (state.hideScalpHair && isScalpHairObject(o)) o.visible = false;
      meshes++;
      const g = o.geometry;
      tris += g.index ? g.index.count / 3 : (g.attributes.position?.count || 0) / 3;
      if (o.morphTargetDictionary) morphs = Math.max(morphs, Object.keys(o.morphTargetDictionary).length);
    });
    state.scene.add(root);
    if (idx === 0) {
      state.modelRoot = root;
      state.materialCtrl = ctrl;
    } else {
      state.extraRoots.push(root);
      state.extraMaterialCtrls.push(ctrl);
    }
  }

  if (state.modelRoot) computeHeadAnchor(state.modelRoot);
  setLightingPreset(state.activeLight);
  if (count >= 3) {
    setCameraDistance(1.35);
  } else {
    setCameraPreset(urlParams.get('cam') || 'front');
  }

  const matReport = inspectMaterials(state.scene);
  const maxSamplers = matReport.maxSamplersUsed ?? Math.max(0, ...(matReport.materials || []).map((m) => m.estimatedSamplers || 0));
  state.stats = { tris: Math.round(tris), meshes, morphs, bones: bones.size, maxSamplers, characterCount: count };
  $('hudTris').textContent = `${state.stats.tris.toLocaleString()} / ${meshes}`;
  $('hudRig').textContent = `${morphs} morphs / ${bones.size} bones`;
  const sp = $('samplerPill');
  sp.textContent = `samplers: ${maxSamplers}/16`;
  sp.className = `pill ${maxSamplers <= 16 ? 'ok' : 'bad'}`;

  setBanner(count === 0
    ? 'Empty studio scene ready (incremental hero-head benchmark baseline)'
    : `Loaded ${count}× ${glbPath.split(/[\\/]/).pop()} · ${upgradedTotal} WebGPU TSL materials upgraded`);
}

async function selectLodLevel(lodKey) {
  state.activeLod = lodKey;
  document.querySelectorAll('[data-lod]').forEach((b) => b.classList.toggle('on', b.dataset.lod === lodKey));
  const cur = state.currentGlbPath || $('assetSel').value;
  if (!cur) return;
  const directPath = cur.replace(/hero_lod\d\.glb$/i, `hero_${lodKey}.glb`);
  const candidate = state.availableAssets.find((a) => a.glbPath.toLowerCase() === directPath.toLowerCase())
    || state.availableAssets.find((a) => a.glbPath.toLowerCase().includes(`_${lodKey}.glb`) || a.glbPath.toLowerCase().endsWith(`${lodKey}.glb`));
  const target = directPath !== cur ? directPath : (candidate ? candidate.glbPath : cur);
  await loadAsset(target);
}

async function runReloadStressTest(cycles = 10) {
  const path = state.currentGlbPath || $('assetSel').value;
  if (!path) return { ok: false, reason: 'no_asset' };
  const heapBefore = performance.memory?.usedJSHeapSize ?? null;
  const geomsBefore = state.renderer.info?.memory?.geometries ?? 0;
  const texBefore = state.renderer.info?.memory?.textures ?? 0;
  for (let i = 0; i < cycles; i++) {
    await loadAsset(path, 1);
    await new Promise((r) => requestAnimationFrame(r));
  }
  const heapAfter = performance.memory?.usedJSHeapSize ?? null;
  const geomsAfter = state.renderer.info?.memory?.geometries ?? 0;
  const texAfter = state.renderer.info?.memory?.textures ?? 0;
  return {
    ok: geomsAfter <= Math.max(geomsBefore * 2 + 12, 48),
    cycles,
    geomsBefore,
    geomsAfter,
    texBefore,
    texAfter,
    heapBefore,
    heapAfter,
  };
}

async function refreshAssetsAndState() {
  const [aRes, sRes] = await Promise.all([
    fetch(`${API}/aaa2027/assets`).then((r) => r.json()).catch(() => ({ assets: [] })),
    fetch(`${API}/aaa2027/state`).then((r) => r.json()).catch(() => ({ ok: false })),
  ]);
  const sel = $('assetSel');
  const assets = aRes.assets || [];
  state.availableAssets = assets;
  sel.replaceChildren(...assets.map((a) => {
    const opt = document.createElement('option');
    opt.value = a.glbPath;
    opt.textContent = a.label;
    return opt;
  }));
  const forcedAsset = urlParams.get('asset');
  if (forcedAsset) {
    if (![...sel.options].some((o) => o.value === forcedAsset)) {
      const opt = document.createElement('option');
      opt.value = forcedAsset;
      opt.textContent = forcedAsset.split(/[\\/]/).pop();
      sel.prepend(opt);
    }
    sel.value = forcedAsset;
    await loadAsset(forcedAsset);
  } else if (assets.length) {
    const preferred = assets.find((a) => a.id.includes('ni_v2') && a.id.includes('lod0'))
      || assets.find((a) => a.id.includes('ni_v1') && a.id.includes('lod0'))
      || assets.find((a) => a.id.includes('r2027') && a.id.includes('lod0'))
      || assets[0];
    sel.value = preferred.glbPath;
    await loadAsset(preferred.glbPath);
  } else {
    setBanner('No character GLB found yet.');
  }

  let niState = sRes.nextIterationState || null;
  if (!niState && sRes.qroot) {
    const niPath = sRes.qroot.replace(/[\\/]aaa2027$/i, '') + '/next-iteration/state.json';
    niState = await fetch(fileUrl(niPath)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }
  if (niState && niState.goals) {
    const entries = Object.entries(niState.goals);
    const visualPassed = entries.filter(([, g]) => g.status === 'VISUAL_PASS' || g.status === 'CERTIFIED').length;
    const certStatus = niState.certification_status || 'NOT_CERTIFIED';
    $('roadmapMeta').textContent = `${certStatus} · Active: ${niState.active_goal} · Visual Pass: ${visualPassed}/${entries.length} (G14/G15 BLOCKED)`;
    $('goalsList').replaceChildren(...entries.map(([gid, rec]) => {
      const row = document.createElement('div');
      row.className = 'goal-row';
      const left = document.createElement('span');
      const b = document.createElement('b');
      b.textContent = gid;
      left.append(b);
      const stSpan = document.createElement('span');
      const stName = String(rec.status || 'PENDING');
      stSpan.className = `st ${stName.replace(/[^A-Z0-9_]/gi, '')}`;
      stSpan.textContent = stName;
      row.append(left, stSpan);
      return row;
    }));
  } else if (sRes.ok && sRes.state) {
    const st = sRes.state;
    const entries = Object.entries(st.goals || {});
    const passed = entries.filter(([, g]) => g.status === 'PASSED' || g.status === 'CERTIFIED').length;
    const blocked = entries.filter(([, g]) => g.status === 'BLOCKED').length;
    $('roadmapMeta').textContent = `NOT CERTIFIED · Active: ${st.active_goal} · Passed: ${passed}/${entries.length} (${blocked} BLOCKED)`;
    $('goalsList').replaceChildren(...entries.map(([gid, rec]) => {
      const row = document.createElement('div');
      row.className = 'goal-row';
      const left = document.createElement('span');
      const b = document.createElement('b');
      b.textContent = gid;
      left.append(b);
      const stSpan = document.createElement('span');
      stSpan.className = `st ${String(rec.status || 'PENDING').replace(/[^A-Z0-9_]/gi, '')}`;
      stSpan.textContent = String(rec.status || 'PENDING');
      row.append(left, stSpan);
      return row;
    }));
  }
  const sheetSel = $('sheetSel');
  const sheets = sRes.sheets || [];
  sheetSel.replaceChildren(...sheets.map((s) => {
    const opt = document.createElement('option');
    opt.value = s.path;
    opt.textContent = s.name;
    return opt;
  }));
  if (sheets.length) $('sheetPreview').src = fileUrl(sheets[0].path);
}

async function init() {
  const stage = $('stage');
  const { renderer } = await createRenderer();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(stage.clientWidth || 1280, stage.clientHeight || 720);
  stage.prepend(renderer.domElement);
  state.renderer = renderer;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x525458);
  const camera = new THREE.PerspectiveCamera(28, (stage.clientWidth || 1280) / Math.max(1, stage.clientHeight || 720), 0.02, 50);
  camera.position.set(0, 1.62, 0.72);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.target.set(0, 1.61, 0);
  state.scene = scene;
  state.camera = camera;
  state.controls = controls;

  // Studio 5-light directional rig (coexists with directed-lighting!)
  const makeDir = (name, shadows = false) => {
    const l = new THREE.DirectionalLight(0xffffff, 1.0);
    l.name = name;
    if (shadows) {
      l.castShadow = true;
      l.shadow.mapSize.set(2048, 2048);
      l.shadow.bias = -0.00025;
      l.shadow.normalBias = 0.008;
      const d = 0.65;
      l.shadow.camera.left = -d; l.shadow.camera.right = d;
      l.shadow.camera.top = d; l.shadow.camera.bottom = -d;
      l.shadow.camera.near = 0.05; l.shadow.camera.far = 6.0;
    }
    scene.add(l);
    scene.add(l.target);
    return l;
  };
  state.studioLights = {
    key: makeDir('StudioKey', true),
    fill: makeDir('StudioFill', false),
    rim: makeDir('StudioTopRim', false),
    backL: makeDir('StudioBackL', true),
    backR: makeDir('StudioBackR', true),
    hemi: new THREE.HemisphereLight(0xdce6f8, 0x3b3835, 0.45),
  };
  state.studioLights.backL.castShadow = false;
  state.studioLights.backR.castShadow = false;
  scene.add(state.studioLights.hemi);

  // Representative studio backdrop & plinth (non-empty gameplay/showcase environment for G12 benchmarks)
  const propsGroup = new THREE.Group();
  propsGroup.name = 'StudioEnvironmentProps';
  const floorGeo = new THREE.CircleGeometry(4.5, 48);
  const floorMat = new THREE.MeshStandardNodeMaterial({ color: 0x262930, roughness: 0.78, metalness: 0.05 });
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.rotation.x = -Math.PI / 2;
  floorMesh.position.y = 0.0;
  floorMesh.receiveShadow = true;
  propsGroup.add(floorMesh);
  scene.add(propsGroup);
  state.scenePropsGroup = propsGroup;

  // Drop directed-lighting on top in coexist mode (`sun: 'none'` preserves calibrated 5-light studio rig while giving sky/env/post/diagnostics/check!)
  const rig = createDirectedLighting(renderer, scene, camera, {
    debug: true,
    sun: 'none',
    post: 'kit',
  });
  state.rig = rig;
  state.debugViews = createDebugViewController(scene, renderer, rig);

  state.loader = new GLTFLoader()
    .setDRACOLoader(new DRACOLoader().setDecoderPath('/directed-kit/node_modules/three/examples/jsm/libs/draco/gltf/'))
    .setMeshoptDecoder(MeshoptDecoder);

  // UI wiring
  $('assetSel').onchange = (e) => loadAsset(e.target.value);
  $('reloadAssetsBtn').onclick = refreshAssetsAndState;
  $('resetCamBtn').onclick = () => setCameraPreset('front');
  $('hideHairBtn').onclick = () => {
    state.hideScalpHair = !state.hideScalpHair;
    $('hideHairBtn').classList.toggle('on', state.hideScalpHair);
    state.modelRoot?.traverse((o) => { if (o.isMesh && isScalpHairObject(o)) o.visible = !state.hideScalpHair; });
  };
  $('toggleKitBtn').onclick = () => {
    rig.setEnabled(!rig.enabled);
    $('toggleKitBtn').classList.toggle('on', rig.enabled);
    $('toggleKitBtn').textContent = `directed-lighting: ${rig.enabled ? 'ON' : 'OFF'} (B)`;
  };
  $('orbitLightBtn').onclick = () => {
    state.orbitLight = !state.orbitLight;
    $('orbitLightBtn').classList.toggle('on', state.orbitLight);
  };
  $('wireBtn').onclick = () => {
    state.wireframe = !state.wireframe;
    $('wireBtn').classList.toggle('on', state.wireframe);
    state.modelRoot?.traverse((o) => {
      if (!o.isMesh) return;
      for (const m of [].concat(o.material || [])) if (m) m.wireframe = state.wireframe;
    });
  };
  document.querySelectorAll('[data-cam]').forEach((b) => { b.onclick = () => setCameraPreset(b.dataset.cam); });
  document.querySelectorAll('[data-count]').forEach((b) => { b.onclick = () => loadAsset(state.currentGlbPath || $('assetSel').value, Number(b.dataset.count)); });
  document.querySelectorAll('[data-lod]').forEach((b) => { b.onclick = () => selectLodLevel(b.dataset.lod); });
  if ($('lodSweepBtn')) {
    $('lodSweepBtn').onclick = async () => {
      for (const [lod, dist] of [['lod0', 0.65], ['lod1', 1.15], ['lod2', 1.85], ['lod3', 2.8], ['lod4', 4.0]]) {
        await selectLodLevel(lod);
        setCameraDistance(dist);
        await new Promise((r) => setTimeout(r, 450));
      }
      await selectLodLevel('lod0');
      setCameraPreset('front');
    };
  }
  document.querySelectorAll('[data-vote]').forEach((b) => {
    b.onclick = () => {
      state.reviewChoice = b.dataset.vote;
      document.querySelectorAll('[data-vote]').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  if ($('revScore')) $('revScore').oninput = (e) => { $('revScoreVal').textContent = Number(e.target.value).toFixed(1); };
  if ($('submitRevBtn')) {
    $('submitRevBtn').onclick = async () => {
      const payload = {
        reviewer: $('revName')?.value || 'reviewer_01',
        pairId: state.currentGlbPath || $('assetSel').value || 'unknown',
        choice: state.reviewChoice,
        scores: { overall: Number($('revScore')?.value || 0), light: state.activeLight, expr: state.activeExpr },
        notes: `Studio WebGPU review (${state.activeLight} / ${state.activeExpr})`,
      };
      const res = await fetch(`${API}/aaa2027/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }).then((r) => r.json()).catch(() => ({ ok: false }));
      if ($('revStatus')) $('revStatus').textContent = res.ok ? `Logged review at ${res.saved.timestamp}` : 'Failed to log review';
    };
  }
  document.querySelectorAll('[data-light]').forEach((b) => { b.onclick = () => setLightingPreset(b.dataset.light); });
  document.querySelectorAll('[data-debug]').forEach((b) => { b.onclick = () => setDebugMode(b.dataset.debug); });
  document.querySelectorAll('[data-expr]').forEach((b) => { b.onclick = () => applyMorphAndRigExpression(b.dataset.expr); });
  ['gazeH', 'gazeV', 'neckYaw'].forEach((id) => { $(id).oninput = applyGazeAndNeck; });
  $('pupilSlider').oninput = (e) => { const v = Number(e.target.value); $('pupilVal').textContent = v.toFixed(2); state.materialCtrl?.setPupilScale(v); };
  $('sssSlider').oninput = (e) => { const v = Number(e.target.value); $('sssVal').textContent = v.toFixed(2); state.materialCtrl?.setSkinSubsurface(v); };
  const syncWrinkles = () => {
    const b = Number($('wBrow').value), f = Number($('wFore').value), s = Number($('wSmile').value);
    $('wBrowVal').textContent = b.toFixed(2); $('wForeVal').textContent = f.toFixed(2); $('wSmileVal').textContent = s.toFixed(2);
    state.materialCtrl?.setWrinkleWeights(b, f, s);
  };
  ['wBrow', 'wFore', 'wSmile'].forEach((id) => { $(id).oninput = syncWrinkles; });
  $('sheetSel').onchange = (e) => { $('sheetPreview').src = fileUrl(e.target.value); };
  $('sheetPreview').onclick = () => { $('zoomImg').src = $('sheetPreview').src; $('zoom').style.display = 'grid'; };
  $('zoom').onclick = () => { $('zoom').style.display = 'none'; };

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target && e.target.closest && e.target.closest('input, textarea, select, [contenteditable]')) return;
    if (e.code === 'KeyB') $('toggleKitBtn').click();
  });
  new ResizeObserver(() => {
    const w = Math.max(1, stage.clientWidth), h = Math.max(1, stage.clientHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  }).observe(stage);

  await refreshAssetsAndState();
  if (urlParams.get('light')) setLightingPreset(urlParams.get('light'));
  if (urlParams.get('debug')) setDebugMode(urlParams.get('debug'));
  if (urlParams.get('expr')) applyMorphAndRigExpression(urlParams.get('expr'));

  const timer = new THREE.Timer();
  let frameCount = 0;
  renderer.setAnimationLoop(() => {
    const now = performance.now();
    const dtMs = now - state.lastTick;
    state.lastTick = now;
    if (dtMs > 0 && dtMs < 500) {
      state.frameTimes.push(dtMs);
      if (state.frameTimes.length > 180) state.frameTimes.shift();
    }
    timer.update();
    const dt = Math.min(0.05, timer.getDelta());

    if (state.orbitLight) {
      state.lightAngle += dt * 0.9;
      const r = 1.65;
      const dx = Math.sin(state.lightAngle) * r;
      const dz = Math.cos(state.lightAngle) * r;
      const hc = state.headCenter;
      state.studioLights.key.position.set(hc.x + dx, hc.y + 0.5, hc.z + dz);
      state.lightingUniforms.keyDir.value.set(dx, 0.5, dz).normalize();
    }
    if (state.speechActive) {
      state.speechPhase += dt * 4.5;
      const jaw = 0.16 + 0.34 * (0.5 + 0.5 * Math.sin(state.speechPhase));
      const funnel = 0.30 * (0.5 + 0.5 * Math.cos(state.speechPhase * 1.3));
      const smile = 0.36 * (0.5 + 0.5 * Math.sin(state.speechPhase * 0.7));
      const visAA = 0.45 * Math.max(0, Math.sin(state.speechPhase));
      const visOO = 0.45 * Math.max(0, Math.cos(state.speechPhase * 1.3));
      // setMorphWeights automatically drives strain-coupled wrinkles from active morphs!
      setMorphWeights({ jawOpen: jaw, mouthFunnel: funnel, mouthSmileLeft: smile, mouthSmileRight: smile, cheekSquintLeft: smile * 0.45, cheekSquintRight: smile * 0.45, viseme_aa: visAA, viseme_O: visOO });
    }

    const tWork0 = performance.now();
    controls.update();
    rig.update(dt);
    rig.render();
    const workMs = performance.now() - tWork0;
    if (workMs >= 0 && workMs < 500) {
      state.workTimes.push(workMs);
      if (state.workTimes.length > 180) state.workTimes.shift();
    }

    frameCount++;
    const prevCalls = state._lastTotalCalls || 0;
    const totalCalls = renderer.info?.render?.calls ?? 0;
    const frameCalls = Math.max(0, totalCalls - prevCalls);
    state._lastTotalCalls = totalCalls;
    state._frameCalls = frameCalls;
    if (frameCount === 65 || frameCount % 90 === 0) {
      const sorted = [...state.frameTimes].sort((a, b) => a - b);
      const wSorted = [...state.workTimes].sort((a, b) => a - b);
      const p50 = sorted[Math.floor(sorted.length * 0.50)] || 0;
      const p95 = sorted[Math.floor(sorted.length * 0.95)] || 0;
      const wP95 = wSorted[Math.floor(wSorted.length * 0.95)] || 0;
      const fps = p50 > 0 ? 1000 / p50 : 0;
      $('hudFps').textContent = `${fps.toFixed(1)} fps · ${p95.toFixed(2)} ms`;
      $('hudCalls').textContent = `${wP95.toFixed(2)} ms · ${frameCalls} calls/f`;
      if (frameCount === 65) {
        const chk = rig.check();
        const pill = $('rigCheckPill');
        pill.textContent = `rig.check: ${chk.ok ? 'PASS' : 'WARN/FAIL'}`;
        pill.className = `pill ${chk.ok ? 'ok' : 'warn'}`;
      }
    }
  });

  // Expose deterministic headless benchmark/verification handle
  window.__charbabyStudio = {
    loadAsset,
    selectLodLevel,
    setCharacterCount: (n) => loadAsset(state.currentGlbPath || $('assetSel').value, n),
    setCameraPreset,
    setCameraDistance,
    setLightingPreset,
    setDebugMode,
    applyMorphAndRigExpression,
    setMorphWeights,
    setGaze(hDeg, vDeg) {
      if ($('gazeH')) $('gazeH').value = String(hDeg);
      if ($('gazeV')) $('gazeV').value = String(vDeg);
      applyGazeAndNeck();
    },
    setNeckYaw(deg) {
      if ($('neckYaw')) $('neckYaw').value = String(deg);
      applyGazeAndNeck();
    },
    setPupilScale(v) {
      const val = Number(v);
      if ($('pupilSlider')) $('pupilSlider').value = String(val);
      if ($('pupilVal')) $('pupilVal').textContent = val.toFixed(2);
      state.materialCtrl?.setPupilScale(val);
      for (const x of state.extraMaterialCtrls) x?.setPupilScale(val);
    },
    setSkinSubsurface(v) {
      const val = Number(v);
      if ($('sssSlider')) $('sssSlider').value = String(val);
      if ($('sssVal')) $('sssVal').textContent = val.toFixed(2);
      state.materialCtrl?.setSkinSubsurface(val);
      for (const x of state.extraMaterialCtrls) x?.setSkinSubsurface(val);
    },
    resetNeutralPose() {
      applyMorphAndRigExpression('neutral');
      if ($('gazeH')) $('gazeH').value = '0';
      if ($('gazeV')) $('gazeV').value = '0';
      if ($('neckYaw')) $('neckYaw').value = '0';
      applyGazeAndNeck();
      this.setPupilScale(0.36);
      this.setSkinSubsurface(0.36);
    },
    getUIState() {
      return {
        asset: state.currentGlbPath,
        activeLight: state.activeLight,
        activeExpr: state.activeExpr,
        gazeH: Number($('gazeH')?.value ?? 0),
        gazeV: Number($('gazeV')?.value ?? 0),
        neckYaw: Number($('neckYaw')?.value ?? 0),
        pupilScale: Number($('pupilSlider')?.value ?? 0.36),
        skinSSS: Number($('sssSlider')?.value ?? 0.36),
        roadmapMeta: $('roadmapMeta')?.textContent || '',
      };
    },
    setMeshVisibility(substr, visible) {
      const s = String(substr || '').toLowerCase();
      state.modelRoot?.traverse((o) => {
        if (!o.isMesh) return;
        if (!s || (o.name || '').toLowerCase().includes(s)) o.visible = Boolean(visible);
      });
    },
    setWireframe(on) {
      state.wireframe = Boolean(on);
      state.modelRoot?.traverse((o) => {
        if (!o.isMesh) return;
        for (const m of [].concat(o.material || [])) if (m) m.wireframe = state.wireframe;
      });
    },
    setOrbitLightDeg(deg) {
      const rad = THREE.MathUtils.degToRad(Number(deg));
      const r = 1.65;
      const dx = Math.sin(rad) * r;
      const dz = Math.cos(rad) * r;
      const hc = state.headCenter;
      const { key, fill, rim, backL, backR, hemi } = state.studioLights;
      key.position.set(hc.x + dx, hc.y + 0.42, hc.z + dz);
      key.target.position.copy(hc);
      key.target.updateMatrixWorld();
      key.intensity = 2.8;
      fill.intensity = 0.12;
      rim.intensity = 0.0;
      backL.intensity = 0.0;
      backR.intensity = 0.0;
      hemi.intensity = 0.14;
      state.scene.environmentIntensity = 0.12;
      state.lightingUniforms.keyDir.value.set(dx, 0.42, dz).normalize();
      state.lightingUniforms.keyStrength.value = 1.2;
      state.lightingUniforms.backStrength.value = 0.0;
    },
    setLightingComponentMode(mode) {
      const { key, fill, rim, backL, backR, hemi } = state.studioLights;
      if (mode === 'direct') {
        state.scene.environmentIntensity = 0.0;
        hemi.intensity = 0.0;
      } else if (mode === 'indirect') {
        key.intensity = 0.0; fill.intensity = 0.0; rim.intensity = 0.0; backL.intensity = 0.0; backR.intensity = 0.0;
        state.lightingUniforms.keyStrength.value = 0.0;
        state.lightingUniforms.backStrength.value = 0.0;
        hemi.intensity = 0.85;
        state.scene.environmentIntensity = 0.85;
      } else {
        setLightingPreset(state.activeLight);
      }
    },
    setMeshIdMode(on) {
      if (!on) {
        restoreDebugOverrides();
        return;
      }
      restoreDebugOverrides();
      const pal = [0xbf8c73, 0x1ae6f2, 0x1ab3f2, 0x33f240, 0x33bf40, 0xf226e6, 0xbf26e6, 0xfaeb1a, 0xd9bf1a, 0xf2731a, 0xf21f1f, 0x4d59fa, 0x26f2a6, 0xe64d8c];
      let idx = 0;
      const legend = {};
      state.modelRoot?.traverse((o) => {
        if (!o.isMesh || !o.visible) return;
        if (!state.savedMats.has(o)) state.savedMats.set(o, o.material);
        const hex = pal[idx % pal.length];
        o.material = new THREE.MeshBasicNodeMaterial({ color: hex, side: THREE.DoubleSide });
        legend[o.name] = '#' + hex.toString(16).padStart(6, '0');
        idx++;
      });
      state.customAovMode = 'mesh_id';
      return legend;
    },
    getDeformationTelemetry() {
      const activeMorphs = {};
      let wrinkleWeights = [0, 0, 0];
      state.modelRoot?.traverse((o) => {
        if (!o.isMesh || !o.morphTargetDictionary || !o.morphTargetInfluences) return;
        for (const [k, idx] of Object.entries(o.morphTargetDictionary)) {
          const val = Number(o.morphTargetInfluences[idx] || 0);
          if (Math.abs(val) > 1e-4) activeMorphs[k] = Number(Math.max(activeMorphs[k] || 0, val).toFixed(4));
        }
      });
      const skinMat = state.materialCtrl?.skinMaterials?.[0];
      if (skinMat?.userData?.charbabyWebGPU?.uniforms?.uWrinkleWeights?.value) {
        const v = skinMat.userData.charbabyWebGPU.uniforms.uWrinkleWeights.value;
        wrinkleWeights = [Number(v.x.toFixed(4)), Number(v.y.toFixed(4)), Number(v.z.toFixed(4))];
      }
      return {
        activeExpr: state.activeExpr,
        activeMorphs,
        wrinkleWeights,
        gazeH: Number($('gazeH')?.value ?? 0),
        gazeV: Number($('gazeV')?.value ?? 0),
        neckYaw: Number($('neckYaw')?.value ?? 0),
      };
    },
    getMaterialAudit() {
      const matRep = inspectMaterials(state.scene);
      const byUuid = new Map((matRep.materials || []).map((m) => [m.uuid, m]));
      const rows = [];
      state.modelRoot?.traverse((o) => {
        if (!o.isMesh) return;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) {
          if (!m) continue;
          const rep = byUuid.get(m.uuid) || {};
          const wgpu = m.userData?.charbabyWebGPU || null;
          rows.push({
            mesh: o.name,
            visible: o.visible,
            material: m.name,
            threeType: m.type,
            activeShader: wgpu ? wgpu.shader : 'fallback_standard',
            isFallback: !wgpu,
            transparent: Boolean(m.transparent),
            alphaTest: m.alphaTest ?? 0,
            depthWrite: Boolean(m.depthWrite),
            castShadow: Boolean(o.castShadow),
            receiveShadow: Boolean(o.receiveShadow),
            morphTargets: o.morphTargetDictionary ? Object.keys(o.morphTargetDictionary).length : 0,
            standardSlots: rep.slots || [],
            customNodeTextures: rep.customNodeTextures ?? 0,
            estimatedSamplers: rep.estimatedSamplers ?? 0,
            boundAuxKeys: wgpu?.boundAuxKeys || null,
          });
        }
      });
      return { maxSamplersUsed: matRep.maxSamplersUsed, materials: rows };
    },
    setWrinkleWeights: (a, b, c) => {
      state.materialCtrl?.setWrinkleWeights(a, b, c);
      for (const x of state.extraMaterialCtrls) x?.setWrinkleWeights(a, b, c);
    },
    runReloadStressTest,
    resetMetrics() {
      state.frameTimes.length = 0;
    },
    rig,
    getMetrics() {
      const sorted = [...state.frameTimes].sort((a, b) => a - b);
      const p = (q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;
      return {
        frameCount,
        p50Ms: Number(p(0.50).toFixed(3)),
        p95Ms: Number(p(0.95).toFixed(3)),
        p99Ms: Number(p(0.99).toFixed(3)),
        drawCalls: state._frameCalls ?? (renderer.info?.render?.calls ?? 0),
        gpuMemoryInfo: renderer.info?.memory ? { geometries: renderer.info.memory.geometries, textures: renderer.info.memory.textures } : null,
        stats: state.stats,
        rigCheck: rig.check(),
        materialsReport: inspectMaterials(state.scene),
      };
    },
  };
}

init().catch((err) => {
  console.error(err);
  setBanner(`WebGPU Studio error: ${err.message}`);
  const rp = $('rendererPill');
  if (rp) { rp.textContent = 'WebGPU unavailable'; rp.className = 'pill bad'; }
});
