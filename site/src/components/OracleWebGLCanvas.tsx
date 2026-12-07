import { useEffect, useRef } from "react";
import * as THREE from "three";

const LATTICE_VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uBugFactor;
  uniform vec2 uPointer;
  uniform float uPhaseOffset;

  varying float vElevation;
  varying float vFresnel;
  varying float vBug;

  void main() {
    vec3 pos = position;

    // Harmonic equilibrium ripple (emerald parity lock)
    float harmonic = sin(pos.x * 2.2 + uTime * 1.15 + uPhaseOffset) *
                     cos(pos.y * 2.2 - uTime * 0.95) * 0.085;

    // Differential drift turbulence (crimson subtle bug state)
    float driftWave = sin(pos.x * 7.5 + uTime * 3.8) *
                      cos(pos.z * 6.8 - uTime * 3.1) *
                      sin(pos.y * 5.2 + uTime * 2.4);
    float glitchSpike = smoothstep(0.68, 0.98, abs(sin(pos.y * 9.0 + uTime * 4.5))) * 0.24;

    float disp = mix(harmonic, driftWave * 0.28 + glitchSpike, uBugFactor);
    vec3 displaced = pos + normal * disp;

    // Candidate lattice phase separation under bug injection
    displaced.x += uPhaseOffset * uBugFactor * 0.32 * sin(uTime * 2.1 + pos.y * 3.0);
    displaced.y += uPhaseOffset * uBugFactor * 0.16 * cos(uTime * 1.8 + pos.x * 2.5);

    // Subtle pointer tilt resonance
    displaced.z += (uPointer.x * pos.x - uPointer.y * pos.y) * 0.05;

    vec4 mvPosition = modelViewMatrix * vec4(displaced, 1.0);
    vec3 viewDir = normalize(-mvPosition.xyz);
    vec3 transformedNormal = normalize(normalMatrix * normal);

    vFresnel = pow(1.0 - abs(dot(viewDir, transformedNormal)), 2.2);
    vElevation = disp;
    vBug = uBugFactor;

    gl_Position = projectionMatrix * mvPosition;
  }
`;

const LATTICE_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uBugFactor;
  uniform vec3 uColorHarmonic;
  uniform vec3 uColorAccent;
  uniform vec3 uColorDrift;
  uniform float uAlpha;

  varying float vElevation;
  varying float vFresnel;
  varying float vBug;

  void main() {
    float pulse = 0.5 + 0.5 * sin(uTime * 1.8 + vElevation * 14.0);
    vec3 cleanCol = mix(uColorHarmonic, uColorAccent, clamp(vFresnel * 0.8 + pulse * 0.25, 0.0, 1.0));
    vec3 bugCol = mix(uColorDrift, vec3(0.98, 0.45, 0.32), clamp(vFresnel * 0.9 + abs(vElevation) * 2.5, 0.0, 1.0));
    vec3 color = mix(cleanCol, bugCol, vBug);

    float alpha = clamp(uAlpha * (0.45 + vFresnel * 0.75 + pulse * 0.15), 0.12, 0.95);
    gl_FragColor = vec4(color, alpha);
  }
`;

const PARTICLE_VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uBugFactor;
  uniform vec2 uPointer;

  attribute float aScale;
  attribute float aPhase;

  varying float vAlpha;
  varying float vMix;

  void main() {
    vec3 pos = position;

    // Gentle orbital drift when locked; agitated dispersion on subtle bug
    float orbit = uTime * (0.22 + uBugFactor * 0.55) + aPhase;
    float s = sin(orbit * 0.65);
    float c = cos(orbit * 0.65);

    vec3 rotated = vec3(
      pos.x * c - pos.z * s,
      pos.y + sin(uTime * 1.2 + aPhase * 3.0) * (0.12 + uBugFactor * 0.34),
      pos.x * s + pos.z * c
    );

    rotated.x += uPointer.x * 0.35;
    rotated.y += uPointer.y * 0.25;

    // Radial fracture expansion when bug is injected
    rotated *= (1.0 + uBugFactor * 0.16 * sin(aPhase * 7.0 + uTime * 3.2));

    vec4 mvPosition = modelViewMatrix * vec4(rotated, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    gl_PointSize = clamp(aScale * (180.0 / max(-mvPosition.z, 1.5)), 1.5, 6.5);

    vAlpha = clamp(0.32 + 0.55 * (0.5 + 0.5 * sin(uTime * 1.6 + aPhase * 5.0)), 0.15, 0.9);
    vMix = fract(aPhase * 1.37);
  }
`;

const PARTICLE_FRAGMENT_SHADER = /* glsl */ `
  uniform float uBugFactor;

  varying float vAlpha;
  varying float vMix;

  void main() {
    float dist = length(gl_PointCoord - vec2(0.5));
    if (dist > 0.5) discard;

    float soft = smoothstep(0.5, 0.08, dist);
    vec3 clean = mix(vec3(0.063, 0.725, 0.506), vec3(0.133, 0.827, 0.933), vMix);
    vec3 drift = mix(vec3(0.957, 0.247, 0.369), vec3(0.961, 0.620, 0.043), vMix * 0.45);
    vec3 col = mix(clean, drift, uBugFactor);

    gl_FragColor = vec4(col, soft * vAlpha);
  }
`;

export interface OracleWebGLCanvasProps {
  bugInjected: boolean;
  onWebGLFailed: () => void;
}

export default function OracleWebGLCanvas({ bugInjected, onWebGLFailed }: OracleWebGLCanvasProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const bugTargetRef = useRef<number>(bugInjected ? 1 : 0);

  useEffect(() => {
    bugTargetRef.current = bugInjected ? 1 : 0;
  }, [bugInjected]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer | null = null;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: "high-performance",
      });
    } catch {
      onWebGLFailed();
      return;
    }

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.setClearColor(0x05070b, 0);
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 100);
    camera.position.set(0, 0.15, 6.4);

    const oracleGroup = new THREE.Group();
    oracleGroup.position.set(0, 0.05, 0);
    scene.add(oracleGroup);

    const pointerTarget = new THREE.Vector2(0, 0);
    const pointerCurrent = new THREE.Vector2(0, 0);

    // 1. Reference Lattice (Cyan/Emerald Precision Wireframe TorusKnot)
    const refGeo = new THREE.TorusKnotGeometry(1.52, 0.36, 150, 24, 2, 3);
    const refMat = new THREE.ShaderMaterial({
      vertexShader: LATTICE_VERTEX_SHADER,
      fragmentShader: LATTICE_FRAGMENT_SHADER,
      wireframe: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uBugFactor: { value: bugTargetRef.current },
        uPointer: { value: pointerCurrent },
        uPhaseOffset: { value: 0.0 },
        uColorHarmonic: { value: new THREE.Color("#22D3EE") },
        uColorAccent: { value: new THREE.Color("#10B981") },
        uColorDrift: { value: new THREE.Color("#22D3EE") },
        uAlpha: { value: 0.42 },
      },
    });
    const refMesh = new THREE.Mesh(refGeo, refMat);
    oracleGroup.add(refMesh);

    // 2. Candidate Lattice (Dual Overlapping Differential Mesh)
    const candGeo = new THREE.IcosahedronGeometry(1.96, 4);
    const candMat = new THREE.ShaderMaterial({
      vertexShader: LATTICE_VERTEX_SHADER,
      fragmentShader: LATTICE_FRAGMENT_SHADER,
      wireframe: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uBugFactor: { value: bugTargetRef.current },
        uPointer: { value: pointerCurrent },
        uPhaseOffset: { value: 1.0 },
        uColorHarmonic: { value: new THREE.Color("#10B981") },
        uColorAccent: { value: new THREE.Color("#34D399") },
        uColorDrift: { value: new THREE.Color("#F43F5E") },
        uAlpha: { value: 0.56 },
      },
    });
    const candMesh = new THREE.Mesh(candGeo, candMat);
    oracleGroup.add(candMesh);

    // 3. Precision Equatorial Ring
    const ringGeo = new THREE.TorusGeometry(2.75, 0.014, 12, 120);
    const ringMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color("#22D3EE"),
      transparent: true,
      opacity: 0.28,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.rotation.x = Math.PI * 0.36;
    oracleGroup.add(ringMesh);

    // 4. GPU Particle Field (1,600 custom shader probes)
    const particleCount = 1600;
    const positions = new Float32Array(particleCount * 3);
    const scales = new Float32Array(particleCount);
    const phases = new Float32Array(particleCount);

    for (let i = 0; i < particleCount; i++) {
      const radius = 2.1 + Math.random() * 4.4;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      positions[i * 3] = radius * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = radius * Math.sin(phi) * Math.sin(theta) * 0.72;
      positions[i * 3 + 2] = radius * Math.cos(phi);
      scales[i] = 0.8 + Math.random() * 1.9;
      phases[i] = Math.random() * Math.PI * 2;
    }

    const particleGeo = new THREE.BufferGeometry();
    particleGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    particleGeo.setAttribute("aScale", new THREE.BufferAttribute(scales, 1));
    particleGeo.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));

    const particleMat = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERTEX_SHADER,
      fragmentShader: PARTICLE_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uBugFactor: { value: bugTargetRef.current },
        uPointer: { value: pointerCurrent },
      },
    });
    const particles = new THREE.Points(particleGeo, particleMat);
    scene.add(particles);

    const onPointerMove = (event: PointerEvent) => {
      const nx = (event.clientX / window.innerWidth) * 2 - 1;
      const ny = -(event.clientY / window.innerHeight) * 2 + 1;
      pointerTarget.set(nx, ny);
    };

    const onResize = () => {
      if (!container || !renderer) return;
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("resize", onResize);

    let rafId = 0;
    const clock = new THREE.Clock();
    let bugCurrent = bugTargetRef.current;

    const animate = () => {
      rafId = window.requestAnimationFrame(animate);
      const elapsed = clock.getElapsedTime();

      // Smooth spring-like damping for bug state and mouse parallax
      bugCurrent += (bugTargetRef.current - bugCurrent) * 0.065;
      pointerCurrent.lerp(pointerTarget, 0.06);

      refMat.uniforms.uTime.value = elapsed;
      refMat.uniforms.uBugFactor.value = bugCurrent;
      candMat.uniforms.uTime.value = elapsed;
      candMat.uniforms.uBugFactor.value = bugCurrent;
      particleMat.uniforms.uTime.value = elapsed;
      particleMat.uniforms.uBugFactor.value = bugCurrent;

      // Dual-lattice differential spin & misalignment on bug injection
      refMesh.rotation.x = elapsed * 0.14 + pointerCurrent.y * 0.25;
      refMesh.rotation.y = elapsed * 0.22 + pointerCurrent.x * 0.35;

      candMesh.rotation.x = elapsed * (0.14 + bugCurrent * 0.26) - pointerCurrent.y * 0.2;
      candMesh.rotation.y = -elapsed * (0.16 + bugCurrent * 0.35) + pointerCurrent.x * 0.3;
      candMesh.position.x = bugCurrent * 0.28 * Math.sin(elapsed * 2.4);

      ringMesh.rotation.z = elapsed * (0.12 + bugCurrent * 0.22);
      ringMat.color.setHex(bugCurrent > 0.45 ? 0xf43f5e : 0x22d3ee);

      camera.position.x = pointerCurrent.x * 0.45;
      camera.position.y = 0.15 + pointerCurrent.y * 0.3;
      camera.lookAt(0, 0, 0);

      renderer?.render(scene, camera);
    };

    animate();

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("resize", onResize);
      refGeo.dispose();
      refMat.dispose();
      candGeo.dispose();
      candMat.dispose();
      ringGeo.dispose();
      ringMat.dispose();
      particleGeo.dispose();
      particleMat.dispose();
      renderer?.dispose();
    };
  }, [onWebGLFailed]);

  return (
    <div
      ref={mountRef}
      data-testid="hero-webgl-canvas"
      className="h-full w-full"
      aria-hidden="true"
    />
  );
}
