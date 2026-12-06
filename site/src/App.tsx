import { useEffect, useState } from "react";
import { MotionConfig } from "motion/react";
import { Navbar } from "./components/Navbar";
import { ThreeOracleHero } from "./components/ThreeOracleHero";
import { PipelineShowcase } from "./components/PipelineShowcase";
import { CaughtCheatingShowcase } from "./components/CaughtCheatingShowcase";
import { OraclePlayground } from "./components/OraclePlayground";
import { BenchmarkArena } from "./components/BenchmarkArena";
import { InteractiveTerminal } from "./components/InteractiveTerminal";
import { EcosystemHub } from "./components/EcosystemHub";
import { CommandPalette } from "./components/CommandPalette";
import { Footer } from "./components/Footer";
import { usePrefersReducedMotion } from "./hooks/useReducedMotion";
import { useSmoothScroll } from "./hooks/useSmoothScroll";
import type { DomainKey } from "./data/playgroundData";

const INITIAL_DOMAIN_BUGS: Record<DomainKey, boolean> = {
  cli: false,
  test: false,
  android: true,
  openapi: false,
  web: true,
  graphql: false,
  media: true,
  repo: false,
};

export function App() {
  const systemReducedMotion = usePrefersReducedMotion();
  const [userSmoothScroll, setUserSmoothScroll] = useState(true);
  const [forceSvgFallback, setForceSvgFallback] = useState(false);

  const [heroBugInjected, setHeroBugInjected] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const [activeDomain, setActiveDomain] = useState<DomainKey>("cli");
  const [bugByDomain, setBugByDomain] = useState<Record<DomainKey, boolean>>(INITIAL_DOMAIN_BUGS);
  const [runSignal, setRunSignal] = useState(0);

  const effectiveReducedMotion = systemReducedMotion || !userSmoothScroll;
  useSmoothScroll(!effectiveReducedMotion);

  // Global Cmd+K / Ctrl+K shortcut for instant Command Palette toggle
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleToggleDomainBug = (domain: DomainKey) => {
    setBugByDomain((prev) => ({ ...prev, [domain]: !prev[domain] }));
  };

  const handleSelectDomainFromPalette = (
    domain: DomainKey,
    injectBug?: boolean,
    run?: boolean
  ) => {
    setActiveDomain(domain);
    if (typeof injectBug === "boolean") {
      setBugByDomain((prev) => ({ ...prev, [domain]: injectBug }));
    }
    if (run) {
      setRunSignal((s) => s + 1);
    }
  };

  const jumpToPlayground = () => {
    const el = document.querySelector("#playground");
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ behavior: effectiveReducedMotion ? "auto" : "smooth", block: "start" });
    }
  };

  return (
    <MotionConfig reducedMotion={effectiveReducedMotion ? "always" : "user"}>
      <div className="min-h-screen bg-[#05070B] text-slate-100">
        <Navbar
          onOpenPalette={() => setPaletteOpen(true)}
          bugInjected={heroBugInjected}
        />

        <main>
          <ThreeOracleHero
            bugInjected={heroBugInjected}
            onToggleBug={() => setHeroBugInjected((prev) => !prev)}
            reducedMotion={effectiveReducedMotion}
            forceSvgFallback={forceSvgFallback}
            onJumpToPlayground={jumpToPlayground}
          />

          <PipelineShowcase reducedMotion={effectiveReducedMotion} />

          <CaughtCheatingShowcase />

          <OraclePlayground
            activeDomain={activeDomain}
            onSelectDomain={setActiveDomain}
            bugByDomain={bugByDomain}
            onToggleDomainBug={handleToggleDomainBug}
            runSignal={runSignal}
            reducedMotion={effectiveReducedMotion}
          />

          <BenchmarkArena />

          <InteractiveTerminal
            activeDomain={activeDomain}
            bugActive={bugByDomain[activeDomain]}
          />

          <EcosystemHub />
        </main>

        <Footer onOpenPalette={() => setPaletteOpen(true)} />

        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          heroBugInjected={heroBugInjected}
          onToggleHeroBug={() => setHeroBugInjected((prev) => !prev)}
          forceSvgFallback={forceSvgFallback}
          onToggleShaderFallback={() => setForceSvgFallback((prev) => !prev)}
          smoothScrollEnabled={userSmoothScroll && !systemReducedMotion}
          onToggleSmoothScroll={() => setUserSmoothScroll((prev) => !prev)}
          onSelectPlaygroundDomain={handleSelectDomainFromPalette}
        />
      </div>
    </MotionConfig>
  );
}
