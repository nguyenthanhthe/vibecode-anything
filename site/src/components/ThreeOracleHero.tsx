import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { motion } from "motion/react";
import { ArrowDownRight, Bug, Check, Copy, ShieldCheck, Terminal } from "lucide-react";
import { OracleFallbackSvg, WebGLErrorBoundary } from "./WebGLErrorBoundary";

interface ThreeOracleHeroProps {
  bugInjected: boolean;
  onToggleBug: () => void;
  reducedMotion: boolean;
  forceSvgFallback: boolean;
  onJumpToPlayground: () => void;
}

function detectWebGLSupport(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: false }) ||
      canvas.getContext("webgl", { failIfMajorPerformanceCaveat: false });
    if (!gl) return false;
    const ext = gl.getExtension("WEBGL_lose_context");
    ext?.loseContext();
    return true;
  } catch {
    return false;
  }
}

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

interface ThreeCanvasProps {
  bugInjected: boolean;
  onWebGLFailed: () => void;
}

function OracleWebGLCanvas({ bugInjected, onWebGLFailed }: ThreeCanvasProps) {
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

export function ThreeOracleHero({
  bugInjected,
  onToggleBug,
  reducedMotion,
  forceSvgFallback,
  onJumpToPlayground,
}: ThreeOracleHeroProps) {
  const [webglReady, setWebglReady] = useState<boolean>(() => detectWebGLSupport());
  const [copied, setCopied] = useState(false);

  const showWebGL = webglReady && !reducedMotion && !forceSvgFallback;

  const handleCopyInstall = async () => {
    const cmd = "npx vibecode-anything setup";
    try {
      await navigator.clipboard.writeText(cmd);
    } catch {
      // Clipboard API may be blocked in headless contexts; still provide visual feedback
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <section
      id="hero"
      className="relative flex min-h-[100dvh] w-full flex-col justify-between overflow-hidden bg-[#05070B] pt-24 pb-12"
    >
      {/* Full-bleed 3D WebGL Shader or 2D SVG Fallback */}
      <div className="pointer-events-none absolute inset-0 z-0">
        <WebGLErrorBoundary bugInjected={bugInjected}>
          {showWebGL ? (
            <OracleWebGLCanvas
              bugInjected={bugInjected}
              onWebGLFailed={() => setWebglReady(false)}
            />
          ) : (
            <OracleFallbackSvg
              bugInjected={bugInjected}
              reason={reducedMotion ? "reduced motion" : "2D fallback"}
            />
          )}
        </WebGLErrorBoundary>
      </div>

      {/* Subtle directional vignette for effortless WCAG AA legibility over living canvas */}
      <div
        className="pointer-events-none absolute inset-0 z-[1]"
        style={{
          background:
            "radial-gradient(ellipse 76% 62% at 50% 48%, rgba(5, 7, 11, 0.34) 0%, rgba(5, 7, 11, 0.78) 68%, rgba(5, 7, 11, 0.96) 100%)",
        }}
      />

      {/* Centered Monumental Stage */}
      <div className="relative z-10 mx-auto flex w-full max-w-6xl flex-1 flex-col items-center justify-center px-4 text-center sm:px-6 lg:px-8">
        <motion.div
          initial={reducedMotion ? false : { opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: [0.23, 1, 0.32, 1] }}
          className="mb-5 inline-flex flex-wrap items-center justify-center gap-2 rounded-full border border-emerald-500/35 bg-[#08131E]/85 px-3.5 py-1.5 font-mono text-xs text-emerald-300 backdrop-blur-md"
        >
          <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
          <span>v0.5.0 · Open-source local CLI &amp; MCP differential oracle · not a hosted app builder</span>
        </motion.div>

        <motion.h1
          initial={reducedMotion ? false : { opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, ease: [0.23, 1, 0.32, 1] }}
          className="max-w-5xl text-4xl font-bold leading-[0.98] tracking-[-0.04em] text-slate-50 sm:text-6xl md:text-7xl lg:text-[4.85rem]"
        >
          Stop letting AI agents{" "}
          <span
            className={`transition-colors duration-300 ${
              bugInjected ? "text-rose-400" : "text-emerald-400"
            }`}
          >
            grade their own homework.
          </span>
        </motion.h1>

        <motion.p
          initial={reducedMotion ? false : { opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, delay: 0.08, ease: [0.23, 1, 0.32, 1] }}
          className="mt-6 max-w-2xl text-base leading-relaxed text-slate-300 sm:text-lg"
        >
          Turn any live CLI, Test Runner, Android ADB app, OpenAPI, GraphQL, Bruno/Insomnia
          collection, Web UI, media flow, or Git repo into a differential oracle with isolated{" "}
          <code className="font-mono text-cyan-300">~/.vibecode-vault/</code> holdouts and zero
          runtime dependencies.
        </motion.p>

        {/* Primary Action Cluster + Live Shader Morph Toggle */}
        <motion.div
          initial={reducedMotion ? false : { opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, delay: 0.14, ease: [0.23, 1, 0.32, 1] }}
          className="mt-9 flex flex-wrap items-center justify-center gap-3"
        >
          <button
            type="button"
            onClick={onToggleBug}
            data-testid="hero-bug-toggle"
            className={`inline-flex items-center gap-2.5 rounded-xl px-5 py-3 text-sm font-semibold transition-[background-color,border-color,color,transform] duration-200 active:scale-[0.97] ${
              bugInjected
                ? "border border-emerald-400/60 bg-emerald-500 text-slate-950 hover:bg-emerald-400"
                : "border border-rose-500/50 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25"
            }`}
          >
            {bugInjected ? (
              <>
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                <span>Verify Parity</span>
              </>
            ) : (
              <>
                <Bug className="h-4 w-4" aria-hidden="true" />
                <span>Inject Subtle Bug</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onJumpToPlayground}
            className="inline-flex items-center gap-2 rounded-xl border border-cyan-400/40 bg-cyan-400/12 px-5 py-3 text-sm font-semibold text-cyan-100 transition-[background-color,border-color,transform] duration-200 hover:border-cyan-300/70 hover:bg-cyan-400/20 active:scale-[0.97]"
          >
            <span>Open Live Playground</span>
            <ArrowDownRight className="h-4 w-4" aria-hidden="true" />
          </button>

          <a
            href={`${import.meta.env.BASE_URL}demo/`}
            className="inline-flex items-center gap-2 rounded-xl border border-emerald-400/45 bg-emerald-500/14 px-5 py-3 text-sm font-semibold text-emerald-100 transition-[background-color,border-color,transform] duration-200 hover:border-emerald-300/75 hover:bg-emerald-500/25 active:scale-[0.97]"
          >
            <span>Live Proof Report (/demo/)</span>
          </a>

          <button
            type="button"
            onClick={handleCopyInstall}
            className="inline-flex items-center gap-2.5 rounded-xl border border-slate-700/90 bg-[#0A0F18]/90 px-4 py-3 font-mono text-xs text-slate-200 transition-[border-color,background-color,transform] duration-150 hover:border-slate-500 hover:bg-slate-900 active:scale-[0.97]"
            aria-label="Copy install command npx vibecode-anything setup"
          >
            <Terminal className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            <span>npx vibecode-anything setup</span>
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            )}
          </button>
        </motion.div>

        {/* Live Compact Oracle Status Readout reflecting real-time shader telemetry */}
        <motion.div
          initial={reducedMotion ? false : { opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, delay: 0.2, ease: [0.23, 1, 0.32, 1] }}
          data-testid="hero-oracle-telemetry"
          className={`mt-10 flex w-full max-w-3xl flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border px-4 py-3 font-mono text-xs backdrop-blur-md transition-colors duration-300 ${
            bugInjected
              ? "border-rose-500/45 bg-rose-950/35 text-rose-200"
              : "border-emerald-500/35 bg-[#0A0F18]/85 text-emerald-200"
          }`}
        >
          <div className="flex items-center gap-2.5">
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                bugInjected ? "bg-rose-500" : "bg-emerald-400"
              }`}
              aria-hidden="true"
            />
            <span className="font-semibold">
              {bugInjected ? "GATE: FAIL (exit 1)" : "GATE: PASS (exit 0)"}
            </span>
          </div>

          <div className="tabular-nums text-slate-300">
            {bugInjected
              ? "DRIFT: qty_multiplier_dropped · Hard 15/17 · SSIM 0.812"
              : "HARMONIC LOCK: Hard 17/17 (100%) · Vault 4/4 · SSIM 0.996"}
          </div>

          <span className="text-[11px] text-slate-400">
            {showWebGL ? "GLSL Shader" : "2D SVG Mode"}
          </span>
        </motion.div>
      </div>
    </section>
  );
}
