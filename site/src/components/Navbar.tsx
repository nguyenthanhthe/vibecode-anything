import { useEffect, useRef, useState } from "react";
import { Command, ExternalLink, Github, Menu, X } from "lucide-react";

interface NavbarProps {
  onOpenPalette: () => void;
  bugInjected: boolean;
}

const NAV_LINKS = [
  { href: "#pipeline", label: "Pipeline" },
  { href: "#caught-cheating", label: "Anti-Cheat" },
  { href: "#case-studies", label: "Cases" },
  { href: "#playground", label: "Playground" },
  { href: "#benchmarks", label: "Benchmarks" },
  { href: "#terminal", label: "Terminal" },
  { href: "#workbench", label: "Workbench" },
  { href: "#ecosystem", label: "Ecosystem" },
];

export function Navbar({ onOpenPalette, bugInjected }: NavbarProps) {
  const [scrolled, setScrolled] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const onScroll = () => {
      setScrolled(window.scrollY > 24);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMobileOpen(false);
        menuButtonRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileOpen]);

  return (
    <header
      className={`fixed inset-x-0 top-0 z-40 transition-[background-color,border-color,backdrop-filter] duration-200 ${
        scrolled || mobileOpen
          ? "bg-[#05070B]/88 border-b border-slate-800/80 backdrop-blur-md"
          : "bg-transparent border-b border-transparent"
      }`}
    >
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-2 px-4 sm:px-6 lg:px-4 xl:gap-4 xl:px-8">
        <a
          href="#hero"
          className="group flex shrink-0 items-center gap-2 whitespace-nowrap text-slate-50 focus-visible:rounded-md"
          aria-label="vibecode-anything home"
        >
          <span className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700/80 bg-[#0A0F18]">
            <svg viewBox="0 0 32 32" className="h-5 w-5" fill="none" aria-hidden="true">
              <path
                d="M7 9L16 24L25 9"
                stroke={bugInjected ? "#F43F5E" : "#22D3EE"}
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity="0.55"
              />
              <path
                d="M10.5 7.5L16 18.5L21.5 7.5"
                stroke={bugInjected ? "#F43F5E" : "#10B981"}
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle
                cx="16"
                cy="24"
                r="2.2"
                fill={bugInjected ? "#F43F5E" : "#10B981"}
              />
            </svg>
          </span>
          <span className="whitespace-nowrap text-[15px] font-bold tracking-tight xl:text-lg">
            vibecode-anything
          </span>
        </a>

        <nav className="hidden shrink-0 items-center gap-2 lg:flex xl:gap-3.5 2xl:gap-4" aria-label="Primary navigation">
          {NAV_LINKS.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="whitespace-nowrap text-xs font-medium text-slate-300 transition-colors duration-150 hover:text-slate-50 xl:text-sm"
            >
              {link.label}
            </a>
          ))}
        </nav>

        <div className="flex shrink-0 items-center gap-1.5 xl:gap-2">
          <a
            href={`${import.meta.env.BASE_URL}demo/`}
            className="hidden shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-emerald-500/45 bg-emerald-500/12 px-2 py-1.5 text-xs font-semibold text-emerald-200 transition-colors hover:border-emerald-400/70 hover:bg-emerald-500/20 sm:inline-flex xl:px-3"
          >
            <span>Proof Demo</span>
            <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
          </a>

          <button
            type="button"
            onClick={onOpenPalette}
            data-testid="open-command-palette"
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700/80 bg-[#0A0F18]/90 px-2 py-1.5 text-xs font-medium text-slate-200 transition-[border-color,background-color,transform] duration-150 hover:border-cyan-400/50 hover:bg-slate-900 active:scale-[0.97] xl:gap-2 xl:px-2.5"
            aria-label="Open command palette"
          >
            <Command className="h-3.5 w-3.5 shrink-0 text-cyan-400" aria-hidden="true" />
            <span className="hidden xl:inline">Command</span>
            <kbd className="rounded border border-slate-700 bg-slate-900/90 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
              Ctrl K
            </kbd>
          </button>

          <a
            href="https://github.com/nguyenthanhthe/vibecode-anything"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700/80 bg-[#0A0F18]/90 px-2 py-1.5 text-xs font-medium text-slate-200 transition-[border-color,background-color,transform] duration-150 hover:border-emerald-400/50 hover:text-white active:scale-[0.97] xl:px-2.5"
          >
            <Github className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">GitHub</span>
          </a>

          <button
            ref={menuButtonRef}
            type="button"
            onClick={() => setMobileOpen((prev) => !prev)}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700/80 bg-[#0A0F18] text-slate-200 lg:hidden"
            aria-label={mobileOpen ? "Close navigation menu" : "Open navigation menu"}
            aria-expanded={mobileOpen}
            aria-controls="mobile-navigation-drawer"
          >
            {mobileOpen ? (
              <X className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Menu className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {mobileOpen && (
        <nav
          id="mobile-navigation-drawer"
          className="border-t border-slate-800/80 bg-[#05070B]/95 px-4 py-4 lg:hidden"
          aria-label="Mobile navigation"
        >
          <div className="flex flex-col gap-2">
            {NAV_LINKS.map((link) => (
              <a
                key={link.href}
                href={link.href}
                onClick={() => setMobileOpen(false)}
                className="rounded-lg px-3 py-2 text-sm font-medium text-slate-200 transition-colors hover:bg-slate-900 hover:text-white"
              >
                {link.label}
              </a>
            ))}
            <a
              href={`${import.meta.env.BASE_URL}demo/`}
              onClick={() => setMobileOpen(false)}
              className="mt-1 inline-flex items-center justify-between rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-3 py-2 text-sm font-semibold text-emerald-200"
            >
              <span>Live Visual Proof Report (/demo/)</span>
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
          </div>
        </nav>
      )}
    </header>
  );
}
