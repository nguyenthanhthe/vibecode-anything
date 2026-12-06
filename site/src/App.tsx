import { useCallback, useEffect, useState } from "react";
import { MotionConfig } from "motion/react";
import { Navbar } from "./components/Navbar";
import { ThreeOracleHero } from "./components/ThreeOracleHero";
import { QuickstartStrip } from "./components/QuickstartStrip";
import { PipelineShowcase } from "./components/PipelineShowcase";
import { VisualArchitectureStrip } from "./components/VisualArchitectureStrip";
import { CaughtCheatingShowcase } from "./components/CaughtCheatingShowcase";
import { OraclePlayground } from "./components/OraclePlayground";
import { BenchmarkArena } from "./components/BenchmarkArena";
import { InteractiveTerminal } from "./components/InteractiveTerminal";
import { ConfigExportWorkbench } from "./components/ConfigExportWorkbench";
import { EcosystemHub } from "./components/EcosystemHub";
import { CommandPalette } from "./components/CommandPalette";
import { Footer } from "./components/Footer";
import { usePrefersReducedMotion } from "./hooks/useReducedMotion";
import { useSmoothScroll } from "./hooks/useSmoothScroll";
import { DOMAIN_SCENARIOS, type DomainKey } from "./data/playgroundData";
import { CAUGHT_CHEATING_CASES, type CheatCaseId } from "./data/caughtCheatingData";
import { WORKBENCH_TABS, type WorkbenchTabId } from "./data/workbenchData";

const VALID_DOMAINS = new Set<DomainKey>(DOMAIN_SCENARIOS.map((d) => d.id));
const VALID_CHEAT_CASES = new Set<CheatCaseId>(CAUGHT_CHEATING_CASES.map((c) => c.id));
const VALID_WORKBENCH_TABS = new Set<WorkbenchTabId>(WORKBENCH_TABS.map((t) => t.id));

type ParsedDeepLink =
  | { kind: "playground"; domain: DomainKey }
  | { kind: "cheat"; caseId: CheatCaseId }
  | { kind: "workbench"; tab: WorkbenchTabId }
  | null;

function parseDeepLinkHash(rawHash: string): ParsedDeepLink {
  if (!rawHash || rawHash.length > 64) return null;
  const trimmed = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (trimmed.startsWith("playground=")) {
    const candidate = trimmed.slice("playground=".length) as DomainKey;
    return VALID_DOMAINS.has(candidate) ? { kind: "playground", domain: candidate } : null;
  }
  if (trimmed.startsWith("cheat=")) {
    const candidate = trimmed.slice("cheat=".length) as CheatCaseId;
    return VALID_CHEAT_CASES.has(candidate) ? { kind: "cheat", caseId: candidate } : null;
  }
  if (trimmed.startsWith("workbench=")) {
    const candidate = trimmed.slice("workbench=".length) as WorkbenchTabId;
    return VALID_WORKBENCH_TABS.has(candidate) ? { kind: "workbench", tab: candidate } : null;
  }
  return null;
}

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

  const [activeDomain, setActiveDomain] = useState<DomainKey>(() => {
    if (typeof window === "undefined") return "cli";
    const parsed = parseDeepLinkHash(window.location.hash);
    return parsed?.kind === "playground" ? parsed.domain : "cli";
  });
  const [selectedCheatId, setSelectedCheatId] = useState<CheatCaseId>(() => {
    if (typeof window === "undefined") return "cheat-overfit";
    const parsed = parseDeepLinkHash(window.location.hash);
    return parsed?.kind === "cheat" ? parsed.caseId : "cheat-overfit";
  });
  const [activeWorkbenchTab, setActiveWorkbenchTab] = useState<WorkbenchTabId>(() => {
    if (typeof window === "undefined") return "config";
    const parsed = parseDeepLinkHash(window.location.hash);
    return parsed?.kind === "workbench" ? parsed.tab : "config";
  });
  const [bugByDomain, setBugByDomain] = useState<Record<DomainKey, boolean>>(INITIAL_DOMAIN_BUGS);
  const [runSignal, setRunSignal] = useState(0);

  const effectiveReducedMotion = systemReducedMotion || !userSmoothScroll;
  useSmoothScroll(!effectiveReducedMotion);

  const scrollToSection = useCallback(
    (selector: "#playground" | "#caught-cheating" | "#workbench") => {
      const el = document.querySelector(selector);
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: effectiveReducedMotion ? "auto" : "smooth", block: "start" });
      }
    },
    [effectiveReducedMotion]
  );

  // Sync deep-link hashes (#playground=<domain>, #cheat=<caseId>, #workbench=<tab>) on mount & hashchange
  // while leaving plain section anchors (#playground, #caught-cheating, #workbench, etc.) untouched
  useEffect(() => {
    const initial = parseDeepLinkHash(window.location.hash);
    if (initial?.kind === "playground") {
      setActiveDomain(initial.domain);
      window.requestAnimationFrame(() => scrollToSection("#playground"));
    } else if (initial?.kind === "cheat") {
      setSelectedCheatId(initial.caseId);
      window.requestAnimationFrame(() => scrollToSection("#caught-cheating"));
    } else if (initial?.kind === "workbench") {
      setActiveWorkbenchTab(initial.tab);
      window.requestAnimationFrame(() => scrollToSection("#workbench"));
    }

    const onHashChange = () => {
      const parsed = parseDeepLinkHash(window.location.hash);
      if (!parsed) return;
      if (parsed.kind === "playground") {
        setActiveDomain(parsed.domain);
        scrollToSection("#playground");
      } else if (parsed.kind === "cheat") {
        setSelectedCheatId(parsed.caseId);
        scrollToSection("#caught-cheating");
      } else if (parsed.kind === "workbench") {
        setActiveWorkbenchTab(parsed.tab);
        scrollToSection("#workbench");
      }
    };

    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [scrollToSection]);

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

  const handleSelectDomain = (domain: DomainKey) => {
    if (!VALID_DOMAINS.has(domain)) return;
    setActiveDomain(domain);
    window.history.replaceState(null, "", `#playground=${domain}`);
  };

  const handleSelectCheatCase = (caseId: CheatCaseId) => {
    if (!VALID_CHEAT_CASES.has(caseId)) return;
    setSelectedCheatId(caseId);
    window.history.replaceState(null, "", `#cheat=${caseId}`);
  };

  const handleSelectWorkbenchTab = (tab: WorkbenchTabId) => {
    if (!VALID_WORKBENCH_TABS.has(tab)) return;
    setActiveWorkbenchTab(tab);
    window.history.replaceState(null, "", `#workbench=${tab}`);
  };

  const handleSelectWorkbenchTabFromPalette = (tab: WorkbenchTabId) => {
    handleSelectWorkbenchTab(tab);
    scrollToSection("#workbench");
  };

  const handleToggleDomainBug = (domain: DomainKey) => {
    setBugByDomain((prev) => ({ ...prev, [domain]: !prev[domain] }));
  };

  const handleSelectDomainFromPalette = (
    domain: DomainKey,
    injectBug?: boolean,
    run?: boolean
  ) => {
    handleSelectDomain(domain);
    if (typeof injectBug === "boolean") {
      setBugByDomain((prev) => ({ ...prev, [domain]: injectBug }));
    }
    if (run) {
      setRunSignal((s) => s + 1);
    }
  };

  const handleSelectQuickstartDomain = (domain: DomainKey) => {
    handleSelectDomain(domain);
    scrollToSection("#playground");
  };

  const jumpToPlayground = () => {
    scrollToSection("#playground");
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

          <QuickstartStrip onSelectPresetDomain={handleSelectQuickstartDomain} />

          <PipelineShowcase reducedMotion={effectiveReducedMotion} />

          <VisualArchitectureStrip />

          <CaughtCheatingShowcase
            selectedId={selectedCheatId}
            onSelectCase={handleSelectCheatCase}
          />

          <OraclePlayground
            activeDomain={activeDomain}
            onSelectDomain={handleSelectDomain}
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

          <ConfigExportWorkbench
            activeTab={activeWorkbenchTab}
            onSelectTab={handleSelectWorkbenchTab}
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
          onSelectWorkbenchTab={handleSelectWorkbenchTabFromPalette}
        />
      </div>
    </MotionConfig>
  );
}
