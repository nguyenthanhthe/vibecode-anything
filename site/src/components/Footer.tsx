import { Command, ExternalLink, Github } from "lucide-react";

interface FooterProps {
  onOpenPalette: () => void;
}

export function Footer({ onOpenPalette }: FooterProps) {
  return (
    <footer className="border-t border-slate-800/80 bg-[#04060A] py-12">
      <div className="mx-auto flex max-w-7xl flex-col justify-between gap-8 px-4 sm:px-6 md:flex-row md:items-center lg:px-8">
        <div>
          <div className="flex items-center gap-2.5">
            <span className="text-base font-bold tracking-tight text-slate-100">
              vibecode-anything
            </span>
            <span className="font-mono text-xs text-emerald-400">v0.4.0</span>
          </div>
          <p className="mt-2 max-w-md text-sm text-slate-400">
            Local-first differential parity oracle for AI coding agents. Zero runtime dependencies,
            isolated vault holdouts, MIT licensed.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs font-medium text-slate-300">
          <button
            type="button"
            onClick={onOpenPalette}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-[#0A0F18] px-3 py-2 font-mono text-slate-200 transition-colors hover:border-cyan-400/50"
          >
            <Command className="h-3.5 w-3.5 text-cyan-400" aria-hidden="true" />
            <span>Press Ctrl+K / Cmd+K</span>
          </button>

          <a
            href="https://github.com/nguyenthanhthe/vibecode-anything"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-slate-300 transition-colors hover:text-white"
          >
            <Github className="h-4 w-4" aria-hidden="true" />
            <span>Repository</span>
          </a>

          <a
            href="https://vibecode-anything.pages.dev/"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 font-mono text-cyan-300 transition-colors hover:text-cyan-200"
          >
            <span>vibecode-anything.pages.dev</span>
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
        </div>
      </div>
    </footer>
  );
}
