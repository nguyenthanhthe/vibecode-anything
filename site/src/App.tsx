import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { MotionConfig } from "motion/react";
import { Navbar } from "./components/Navbar";
import { ThreeOracleHero } from "./components/ThreeOracleHero";
import { usePrefersReducedMotion } from "./hooks/useReducedMotion";
import { getHashClickTarget, useSmoothScroll } from "./hooks/useSmoothScroll";
import type { DomainKey } from "./data/playgroundData";
import type { CheatCaseId } from "./data/caughtCheatingData";
import type { WorkbenchTabId } from "./data/workbenchData";
import type { CaseStudyId } from "./data/caseStudiesData";
import type { ReportTabId } from "./data/reportExplorerData";
import type { GoldfishLoopId } from "./data/goldfishMcpData";
import type { MultiDomainMatrixId } from "./data/multiDomainMatrixData";
import type { ComparisonId } from "./data/comparisonsData";

const QuickstartStrip = lazy(() =>
  import("./components/QuickstartStrip").then((m) => ({ default: m.QuickstartStrip }))
);
const PipelineShowcase = lazy(() =>
  import("./components/PipelineShowcase").then((m) => ({ default: m.PipelineShowcase }))
);
const VisualArchitectureStrip = lazy(() =>
  import("./components/VisualArchitectureStrip").then((m) => ({
    default: m.VisualArchitectureStrip,
  }))
);
const CaughtCheatingShowcase = lazy(() =>
  import("./components/CaughtCheatingShowcase").then((m) => ({
    default: m.CaughtCheatingShowcase,
  }))
);
const CaseStudiesShowcase = lazy(() =>
  import("./components/CaseStudiesShowcase").then((m) => ({
    default: m.CaseStudiesShowcase,
  }))
);
const OraclePlayground = lazy(() =>
  import("./components/OraclePlayground").then((m) => ({ default: m.OraclePlayground }))
);
const BenchmarkArena = lazy(() =>
  import("./components/BenchmarkArena").then((m) => ({ default: m.BenchmarkArena }))
);
const InteractiveTerminal = lazy(() =>
  import("./components/InteractiveTerminal").then((m) => ({ default: m.InteractiveTerminal }))
);
const ConfigExportWorkbench = lazy(() =>
  import("./components/ConfigExportWorkbench").then((m) => ({
    default: m.ConfigExportWorkbench,
  }))
);
const ReportExplorerShowcase = lazy(() =>
  import("./components/ReportExplorerShowcase").then((m) => ({
    default: m.ReportExplorerShowcase,
  }))
);
const EcosystemHub = lazy(() =>
  import("./components/EcosystemHub").then((m) => ({ default: m.EcosystemHub }))
);
const GoldfishMcpShowcase = lazy(() =>
  import("./components/GoldfishMcpShowcase").then((m) => ({ default: m.GoldfishMcpShowcase }))
);
const MultiDomainMatrixShowcase = lazy(() =>
  import("./components/MultiDomainMatrixShowcase").then((m) => ({
    default: m.MultiDomainMatrixShowcase,
  }))
);
const ComparisonMatrixShowcase = lazy(() =>
  import("./components/ComparisonMatrixShowcase").then((m) => ({
    default: m.ComparisonMatrixShowcase,
  }))
);
const Footer = lazy(() =>
  import("./components/Footer").then((m) => ({ default: m.Footer }))
);
const CommandPalette = lazy(() =>
  import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette }))
);

export const VALID_DOMAIN_IDS = [
  "cli",
  "test",
  "android",
  "openapi",
  "web",
  "graphql",
  "media",
  "repo",
] as const satisfies readonly DomainKey[];

export const VALID_CHEAT_IDS = [
  "cheat-stub",
  "cheat-overfit",
  "cheat-tamper",
  "honest-cli",
] as const satisfies readonly CheatCaseId[];

export const VALID_WORKBENCH_IDS = [
  "config",
  "exporters",
  "ci-gate",
  "mock-lint",
  "sdk-plugins",
  "watch-import",
  "codegen-stack",
] as const satisfies readonly WorkbenchTabId[];

export const VALID_CASE_IDS = [
  "ex01-cli",
  "ex02-web-image",
  "ex03-gron",
  "ex14-caught-cheating",
  "ex-reskin-wcag",
  "preview-cycle3-dogfood",
  "preview-cycle5-mcp",
  "preview-cycle6-redteam",
  "preview-cycle7-stream",
  "preview-cycle8-webhook-poll",
] as const satisfies readonly CaseStudyId[];

export const VALID_REPORT_IDS = [
  "pass-parity",
  "cheat-caught",
  "ci-sarif",
  "diagnose-flake",
] as const satisfies readonly ReportTabId[];

export const VALID_LOOP_IDS = [
  "converge-cli",
  "halt-plateau",
  "halt-tamper",
  "mcp-stdio-trace",
] as const satisfies readonly GoldfishLoopId[];

export const VALID_MATRIX_IDS = [
  "target-map-vars",
  "streams-ws",
  "perf-trends",
  "reskin-wcag",
  "impact-plugins",
] as const satisfies readonly MultiDomainMatrixId[];

export const VALID_COMPARE_IDS = [
  "self-tests",
  "llm-judge",
  "e2e-snapshot",
  "api-mocks",
  "codegen",
  "scripts-fuzz",
] as const satisfies readonly ComparisonId[];

const VALID_DOMAINS = new Set<DomainKey>(VALID_DOMAIN_IDS);
const VALID_CHEAT_CASES = new Set<CheatCaseId>(VALID_CHEAT_IDS);
const VALID_WORKBENCH_TABS = new Set<WorkbenchTabId>(VALID_WORKBENCH_IDS);
const VALID_CASE_STUDIES = new Set<CaseStudyId>(VALID_CASE_IDS);
const VALID_REPORTS = new Set<ReportTabId>(VALID_REPORT_IDS);
const VALID_LOOPS = new Set<GoldfishLoopId>(VALID_LOOP_IDS);
const VALID_MATRICES = new Set<MultiDomainMatrixId>(VALID_MATRIX_IDS);
const VALID_COMPARES = new Set<ComparisonId>(VALID_COMPARE_IDS);

const PLAIN_SECTION_HASHES = new Set([
  "hero",
  "quickstart",
  "pipeline",
  "visual-architecture",
  "caught-cheating",
  "case-studies",
  "playground",
  "benchmarks",
  "terminal",
  "workbench",
  "report-explorer",
  "ecosystem",
  "goldfish-loop",
  "multidomain-matrix",
  "comparisons",
]);

type ParsedDeepLink =
  | { kind: "playground"; domain: DomainKey }
  | { kind: "cheat"; caseId: CheatCaseId }
  | { kind: "case"; caseId: CaseStudyId }
  | { kind: "workbench"; tab: WorkbenchTabId }
  | { kind: "report"; tab: ReportTabId }
  | { kind: "loop"; loopId: GoldfishLoopId }
  | { kind: "matrix"; matrixId: MultiDomainMatrixId }
  | { kind: "compare"; compareId: ComparisonId }
  | { kind: "section"; selector: string }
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
  if (trimmed.startsWith("case=")) {
    const candidate = trimmed.slice("case=".length) as CaseStudyId;
    return VALID_CASE_STUDIES.has(candidate) ? { kind: "case", caseId: candidate } : null;
  }
  if (trimmed.startsWith("workbench=")) {
    const candidate = trimmed.slice("workbench=".length) as WorkbenchTabId;
    return VALID_WORKBENCH_TABS.has(candidate) ? { kind: "workbench", tab: candidate } : null;
  }
  if (trimmed.startsWith("report=")) {
    const candidate = trimmed.slice("report=".length) as ReportTabId;
    return VALID_REPORTS.has(candidate) ? { kind: "report", tab: candidate } : null;
  }
  if (trimmed.startsWith("loop=")) {
    const candidate = trimmed.slice("loop=".length) as GoldfishLoopId;
    return VALID_LOOPS.has(candidate) ? { kind: "loop", loopId: candidate } : null;
  }
  if (trimmed.startsWith("matrix=")) {
    const candidate = trimmed.slice("matrix=".length) as MultiDomainMatrixId;
    return VALID_MATRICES.has(candidate) ? { kind: "matrix", matrixId: candidate } : null;
  }
  if (trimmed.startsWith("compare=")) {
    const candidate = trimmed.slice("compare=".length) as ComparisonId;
    return VALID_COMPARES.has(candidate) ? { kind: "compare", compareId: candidate } : null;
  }
  if (PLAIN_SECTION_HASHES.has(trimmed)) {
    return { kind: "section", selector: `#${trimmed}` };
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

interface SectionFallbackProps {
  id: string;
  minHeight: string;
  label: string;
}

function SectionFallback({ id, minHeight, label }: SectionFallbackProps) {
  return (
    <section
      id={id}
      aria-label={label}
      className="relative scroll-mt-20 border-t border-slate-800/80 bg-[#05070B] py-16 sm:py-20"
      style={{ minHeight }}
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="h-4 w-44 animate-pulse rounded bg-slate-800/70" />
        <div className="mt-4 h-9 w-80 max-w-full animate-pulse rounded-lg bg-slate-800/50" />
      </div>
    </section>
  );
}

export function App() {
  const systemReducedMotion = usePrefersReducedMotion();
  const [userSmoothScroll, setUserSmoothScroll] = useState(true);
  const [forceSvgFallback, setForceSvgFallback] = useState(false);

  const [heroBugInjected, setHeroBugInjected] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [hasOpenedPalette, setHasOpenedPalette] = useState(false);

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
  const [selectedCaseStudyId, setSelectedCaseStudyId] = useState<CaseStudyId>(() => {
    if (typeof window === "undefined") return "ex01-cli";
    const parsed = parseDeepLinkHash(window.location.hash);
    return parsed?.kind === "case" ? parsed.caseId : "ex01-cli";
  });
  const [activeWorkbenchTab, setActiveWorkbenchTab] = useState<WorkbenchTabId>(() => {
    if (typeof window === "undefined") return "config";
    const parsed = parseDeepLinkHash(window.location.hash);
    return parsed?.kind === "workbench" ? parsed.tab : "config";
  });
  const [activeReportTab, setActiveReportTab] = useState<ReportTabId>(() => {
    if (typeof window === "undefined") return "pass-parity";
    const parsed = parseDeepLinkHash(window.location.hash);
    return parsed?.kind === "report" ? parsed.tab : "pass-parity";
  });
  const [activeLoopId, setActiveLoopId] = useState<GoldfishLoopId>(() => {
    if (typeof window === "undefined") return "converge-cli";
    const parsed = parseDeepLinkHash(window.location.hash);
    return parsed?.kind === "loop" ? parsed.loopId : "converge-cli";
  });
  const [activeMatrixId, setActiveMatrixId] = useState<MultiDomainMatrixId>(() => {
    if (typeof window === "undefined") return "target-map-vars";
    const parsed = parseDeepLinkHash(window.location.hash);
    return parsed?.kind === "matrix" ? parsed.matrixId : "target-map-vars";
  });
  const [activeCompareId, setActiveCompareId] = useState<ComparisonId>(() => {
    if (typeof window === "undefined") return "self-tests";
    const parsed = parseDeepLinkHash(window.location.hash);
    return parsed?.kind === "compare" ? parsed.compareId : "self-tests";
  });
  const [bugByDomain, setBugByDomain] = useState<Record<DomainKey, boolean>>(INITIAL_DOMAIN_BUGS);
  const [runSignal, setRunSignal] = useState(0);

  const mainRef = useRef<HTMLElement | null>(null);
  const cancelAlignmentRef = useRef<(() => void) | null>(null);
  const scrollToSectionRef = useRef<(selector: string) => void>(() => {});

  const effectiveReducedMotion = systemReducedMotion || !userSmoothScroll;
  const handleHashNavigate = useCallback((href: string) => {
    scrollToSectionRef.current(href);
  }, []);
  const scrollWithLenis = useSmoothScroll(!effectiveReducedMotion, {
    onHashNavigate: handleHashNavigate,
  });

  const openPalette = useCallback(() => {
    setHasOpenedPalette(true);
    setPaletteOpen(true);
  }, []);

  const scrollElementWithHeaderOffset = useCallback(
    (selector: string, behavior: ScrollBehavior) => {
      const el = selector.startsWith("#")
        ? document.getElementById(selector.slice(1))
        : document.querySelector(selector);
      if (!(el instanceof HTMLElement)) {
        return false;
      }
      const immediate = behavior === "auto" || effectiveReducedMotion;
      if (!immediate && scrollWithLenis(el, false)) {
        return true;
      }
      if (immediate) {
        scrollWithLenis(el, true);
      }
      const targetTop = el.getBoundingClientRect().top + window.scrollY;
      window.scrollTo({ top: Math.max(0, targetTop - 72), behavior });
      return true;
    },
    [effectiveReducedMotion, scrollWithLenis]
  );

  const scrollToSection = useCallback(
    (selector: string) => {
      cancelAlignmentRef.current?.();
      cancelAlignmentRef.current = null;

      const behavior: ScrollBehavior = effectiveReducedMotion ? "auto" : "smooth";
      scrollElementWithHeaderOffset(selector, behavior);

      const mainEl = mainRef.current;
      if (!mainEl) return;

      let active = true;
      let rafId = 0;
      let keyTimerId = 0;
      let lastMainHeight = mainEl.getBoundingClientRect().height;

      const stop = () => {
        if (!active) return;
        active = false;
        window.cancelAnimationFrame(rafId);
        window.clearTimeout(timeoutId);
        window.clearTimeout(keyTimerId);
        mutationObserver?.disconnect();
        resizeObserver?.disconnect();
        window.removeEventListener("wheel", stop);
        window.removeEventListener("touchstart", stop);
        window.removeEventListener("keydown", stop);
        if (cancelAlignmentRef.current === stop) {
          cancelAlignmentRef.current = null;
        }
      };

      const realign = () => {
        if (!active) return;
        window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(() => {
          if (!active) return;
          scrollElementWithHeaderOffset(selector, "auto");
        });
      };

      const mutationObserver =
        typeof MutationObserver !== "undefined"
          ? new MutationObserver((mutations) => {
              if (mutations.length > 0) {
                realign();
              }
            })
          : null;
      mutationObserver?.observe(mainEl, { childList: true, subtree: true });

      const resizeObserver =
        typeof ResizeObserver !== "undefined"
          ? new ResizeObserver(() => {
              const nextHeight = mainEl.getBoundingClientRect().height;
              if (Math.abs(nextHeight - lastMainHeight) > 1) {
                lastMainHeight = nextHeight;
                realign();
              }
            })
          : null;
      resizeObserver?.observe(mainEl);

      window.addEventListener("wheel", stop, { passive: true, once: true });
      window.addEventListener("touchstart", stop, { passive: true, once: true });
      keyTimerId = window.setTimeout(() => {
        if (active) {
          window.addEventListener("keydown", stop, { passive: true, once: true });
        }
      }, 0);

      const timeoutId = window.setTimeout(stop, 4000);
      cancelAlignmentRef.current = stop;
    },
    [effectiveReducedMotion, scrollElementWithHeaderOffset]
  );

  scrollToSectionRef.current = scrollToSection;

  useEffect(() => {
    if (!effectiveReducedMotion) return;
    const handleHashClick = (event: MouseEvent) => {
      const resolved = getHashClickTarget(event);
      if (!resolved) return;
      const { href } = resolved;
      event.preventDefault();
      if (window.location.hash !== href) {
        window.history.replaceState(null, "", href);
      }
      scrollToSection(href);
    };
    document.addEventListener("click", handleHashClick);
    return () => document.removeEventListener("click", handleHashClick);
  }, [effectiveReducedMotion, scrollToSection]);

  // Sync deep-link hashes (#playground=<domain>, #cheat=<caseId>, #workbench=<tab>)
  // and plain section hashes (#pipeline, #benchmarks, etc.) on mount & hashchange
  useEffect(() => {
    const applyParsedHash = (parsed: ParsedDeepLink, useRaf: boolean) => {
      if (!parsed) return;
      const runScroll = (selector: string) => {
        if (useRaf) {
          window.requestAnimationFrame(() => scrollToSection(selector));
        } else {
          scrollToSection(selector);
        }
      };
      if (parsed.kind === "playground") {
        setActiveDomain(parsed.domain);
        runScroll("#playground");
      } else if (parsed.kind === "cheat") {
        setSelectedCheatId(parsed.caseId);
        runScroll("#caught-cheating");
      } else if (parsed.kind === "case") {
        setSelectedCaseStudyId(parsed.caseId);
        runScroll("#case-studies");
      } else if (parsed.kind === "workbench") {
        setActiveWorkbenchTab(parsed.tab);
        runScroll("#workbench");
      } else if (parsed.kind === "report") {
        setActiveReportTab(parsed.tab);
        runScroll("#report-explorer");
      } else if (parsed.kind === "loop") {
        setActiveLoopId(parsed.loopId);
        runScroll("#goldfish-loop");
      } else if (parsed.kind === "matrix") {
        setActiveMatrixId(parsed.matrixId);
        runScroll("#multidomain-matrix");
      } else if (parsed.kind === "compare") {
        setActiveCompareId(parsed.compareId);
        runScroll("#comparisons");
      } else if (parsed.kind === "section") {
        runScroll(parsed.selector);
      }
    };

    applyParsedHash(parseDeepLinkHash(window.location.hash), true);

    const onHashChange = () => {
      applyParsedHash(parseDeepLinkHash(window.location.hash), false);
    };

    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      cancelAlignmentRef.current?.();
      cancelAlignmentRef.current = null;
    };
  }, [scrollToSection]);

  // Global Cmd+K / Ctrl+K shortcut for instant Command Palette toggle
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setHasOpenedPalette(true);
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

  const handleSelectCaseStudy = (caseId: CaseStudyId) => {
    if (!VALID_CASE_STUDIES.has(caseId)) return;
    setSelectedCaseStudyId(caseId);
    window.history.replaceState(null, "", `#case=${caseId}`);
  };

  const handleSelectCaseStudyFromPalette = (caseId: CaseStudyId) => {
    handleSelectCaseStudy(caseId);
    scrollToSection("#case-studies");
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

  const handleSelectReportTab = (tab: ReportTabId) => {
    if (!VALID_REPORTS.has(tab)) return;
    setActiveReportTab(tab);
    window.history.replaceState(null, "", `#report=${tab}`);
  };

  const handleSelectReportTabFromPalette = (tab: ReportTabId) => {
    handleSelectReportTab(tab);
    scrollToSection("#report-explorer");
  };

  const handleSelectLoopId = (loopId: GoldfishLoopId) => {
    if (!VALID_LOOPS.has(loopId)) return;
    setActiveLoopId(loopId);
    window.history.replaceState(null, "", `#loop=${loopId}`);
  };

  const handleSelectLoopFromPalette = (loopId: GoldfishLoopId) => {
    handleSelectLoopId(loopId);
    scrollToSection("#goldfish-loop");
  };

  const handleSelectMatrixId = (matrixId: MultiDomainMatrixId) => {
    if (!VALID_MATRICES.has(matrixId)) return;
    setActiveMatrixId(matrixId);
    window.history.replaceState(null, "", `#matrix=${matrixId}`);
  };

  const handleSelectMatrixFromPalette = (matrixId: MultiDomainMatrixId) => {
    handleSelectMatrixId(matrixId);
    scrollToSection("#multidomain-matrix");
  };

  const handleSelectCompareId = (compareId: ComparisonId) => {
    if (!VALID_COMPARES.has(compareId)) return;
    setActiveCompareId(compareId);
    window.history.replaceState(null, "", `#compare=${compareId}`);
  };

  const handleSelectCompareFromPalette = (compareId: ComparisonId) => {
    handleSelectCompareId(compareId);
    scrollToSection("#comparisons");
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
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:border focus:border-cyan-400 focus:bg-[#0A0F18] focus:px-4 focus:py-2 focus:font-mono focus:text-xs focus:font-semibold focus:text-cyan-200"
        >
          Skip to main content
        </a>

        <Navbar
          onOpenPalette={openPalette}
          bugInjected={heroBugInjected}
        />

        <main id="main-content" tabIndex={-1} ref={mainRef} className="focus:outline-none">
          <ThreeOracleHero
            bugInjected={heroBugInjected}
            onToggleBug={() => setHeroBugInjected((prev) => !prev)}
            reducedMotion={effectiveReducedMotion}
            forceSvgFallback={forceSvgFallback}
            onJumpToPlayground={jumpToPlayground}
          />

          <Suspense
            fallback={
              <SectionFallback
                id="quickstart"
                minHeight="560px"
                label="Loading 60-Second Role-Based Quickstart"
              />
            }
          >
            <QuickstartStrip onSelectPresetDomain={handleSelectQuickstartDomain} />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="pipeline"
                minHeight="820px"
                label="Loading 5-Stage Pipeline Showcase"
              />
            }
          >
            <PipelineShowcase reducedMotion={effectiveReducedMotion} />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="visual-architecture"
                minHeight="620px"
                label="Loading Visual Proof Architecture Diagrams"
              />
            }
          >
            <VisualArchitectureStrip />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="caught-cheating"
                minHeight="760px"
                label="Loading Caught-AI-Cheating Showcase"
              />
            }
          >
            <CaughtCheatingShowcase
              selectedId={selectedCheatId}
              onSelectCase={handleSelectCheatCase}
            />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="case-studies"
                minHeight="780px"
                label="Loading Reproducible Case Studies"
              />
            }
          >
            <CaseStudiesShowcase
              selectedId={selectedCaseStudyId}
              onSelectCase={handleSelectCaseStudy}
            />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="playground"
                minHeight="860px"
                label="Loading Live Differential Oracle Playground"
              />
            }
          >
            <OraclePlayground
              activeDomain={activeDomain}
              onSelectDomain={handleSelectDomain}
              bugByDomain={bugByDomain}
              onToggleDomainBug={handleToggleDomainBug}
              runSignal={runSignal}
              reducedMotion={effectiveReducedMotion}
            />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="benchmarks"
                minHeight="860px"
                label="Loading Benchmark Arena"
              />
            }
          >
            <BenchmarkArena />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="terminal"
                minHeight="620px"
                label="Loading Interactive CLI Sandbox"
              />
            }
          >
            <InteractiveTerminal
              activeDomain={activeDomain}
              bugActive={bugByDomain[activeDomain]}
            />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="workbench"
                minHeight="760px"
                label="Loading Config & Exporter Workbench"
              />
            }
          >
            <ConfigExportWorkbench
              activeTab={activeWorkbenchTab}
              onSelectTab={handleSelectWorkbenchTab}
            />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="report-explorer"
                minHeight="780px"
                label="Loading CLI Wizard & Report Explorer"
              />
            }
          >
            <ReportExplorerShowcase
              activeTab={activeReportTab}
              onSelectTab={handleSelectReportTab}
            />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="ecosystem"
                minHeight="720px"
                label="Loading Ecosystem & MCP Hub"
              />
            }
          >
            <EcosystemHub />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="goldfish-loop"
                minHeight="780px"
                label="Loading Autonomous Goldfish Loop & MCP Trace Simulator"
              />
            }
          >
            <GoldfishMcpShowcase activeId={activeLoopId} onSelectId={handleSelectLoopId} />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="multidomain-matrix"
                minHeight="780px"
                label="Loading Multi-Domain Target-Map & Impact Matrix"
              />
            }
          >
            <MultiDomainMatrixShowcase activeId={activeMatrixId} onSelectId={handleSelectMatrixId} />
          </Suspense>

          <Suspense
            fallback={
              <SectionFallback
                id="comparisons"
                minHeight="780px"
                label="Loading Skeptical-Engineer Comparison Matrix"
              />
            }
          >
            <ComparisonMatrixShowcase
              selectedCompareId={activeCompareId}
              onSelectCompare={handleSelectCompareId}
            />
          </Suspense>
        </main>

        <Suspense
          fallback={
            <div
              className="border-t border-slate-800/80 bg-[#04060A] py-12"
              style={{ minHeight: "140px" }}
            />
          }
        >
          <Footer onOpenPalette={openPalette} />
        </Suspense>

        {(hasOpenedPalette || paletteOpen) && (
          <Suspense fallback={null}>
            <CommandPalette
              open={paletteOpen}
              onClose={() => setPaletteOpen(false)}
              onNavigateSection={scrollToSection}
              heroBugInjected={heroBugInjected}
              onToggleHeroBug={() => setHeroBugInjected((prev) => !prev)}
              forceSvgFallback={forceSvgFallback}
              onToggleShaderFallback={() => setForceSvgFallback((prev) => !prev)}
              smoothScrollEnabled={userSmoothScroll && !systemReducedMotion}
              onToggleSmoothScroll={() => setUserSmoothScroll((prev) => !prev)}
              onSelectPlaygroundDomain={handleSelectDomainFromPalette}
              onSelectWorkbenchTab={handleSelectWorkbenchTabFromPalette}
              onSelectCaseStudy={handleSelectCaseStudyFromPalette}
              onSelectReportTab={handleSelectReportTabFromPalette}
              onSelectLoopMode={handleSelectLoopFromPalette}
              onSelectMatrixMode={handleSelectMatrixFromPalette}
              onSelectCompare={handleSelectCompareFromPalette}
            />
          </Suspense>
        )}
      </div>
    </MotionConfig>
  );
}
