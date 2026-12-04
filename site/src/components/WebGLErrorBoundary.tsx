import { Component, type ErrorInfo, type ReactNode } from "react";

interface FallbackVisualProps {
  bugInjected: boolean;
  reason?: string;
}

export function OracleFallbackSvg({ bugInjected, reason }: FallbackVisualProps) {
  const primary = bugInjected ? "#F43F5E" : "#10B981";
  const secondary = bugInjected ? "#FB7185" : "#22D3EE";

  return (
    <div
      className="relative flex h-full w-full items-center justify-center overflow-hidden bg-[#05070B]"
      data-testid="hero-svg-fallback"
      aria-label={reason ? `2D Oracle lattice visualization (${reason})` : "2D Oracle lattice visualization"}
    >
      <div
        className="pointer-events-none absolute inset-0 opacity-60"
        style={{
          background: bugInjected
            ? "radial-gradient(circle at 60% 44%, rgba(244, 63, 94, 0.24), transparent 56%), radial-gradient(circle at 30% 65%, rgba(245, 158, 11, 0.10), transparent 48%)"
            : "radial-gradient(circle at 60% 44%, rgba(16, 185, 129, 0.22), transparent 56%), radial-gradient(circle at 30% 65%, rgba(34, 211, 238, 0.14), transparent 48%)",
        }}
      />
      <svg
        viewBox="0 0 1200 760"
        className="h-full w-full max-w-6xl opacity-85"
        fill="none"
        role="img"
        aria-hidden="true"
      >
        <defs>
          <pattern id="oracle-grid-fallback" width="44" height="44" patternUnits="userSpaceOnUse">
            <path d="M 44 0 L 0 0 0 44" stroke="#94A3B8" strokeOpacity="0.08" strokeWidth="1" />
          </pattern>
        </defs>
        <rect width="1200" height="760" fill="url(#oracle-grid-fallback)" />

        <g transform="translate(600 365)">
          <circle r="270" stroke={secondary} strokeOpacity="0.16" strokeWidth="1" strokeDasharray="6 10" />
          <circle r="210" stroke={primary} strokeOpacity="0.28" strokeWidth="1.2" />
          <circle r="145" stroke={secondary} strokeOpacity="0.35" strokeWidth="1" strokeDasharray="3 6" />

          {/* Reference lattice */}
          <polygon
            points="0,-225 195,-112 195,112 0,225 -195,112 -195,-112"
            stroke="#22D3EE"
            strokeOpacity="0.45"
            strokeWidth="1.4"
          />
          <polygon
            points="0,-165 143,-82 143,82 0,165 -143,82 -143,-82"
            stroke="#22D3EE"
            strokeOpacity="0.25"
            strokeWidth="1"
          />

          {/* Candidate lattice — shifts & fractures visually when bugInjected */}
          <g transform={bugInjected ? "translate(28 -18) rotate(11)" : "translate(0 0) rotate(0)"}>
            <polygon
              points="0,-225 195,-112 195,112 0,225 -195,112 -195,-112"
              stroke={primary}
              strokeOpacity={bugInjected ? "0.85" : "0.62"}
              strokeWidth="1.8"
              strokeDasharray={bugInjected ? "12 6" : "none"}
              fill={primary}
              fillOpacity={bugInjected ? "0.06" : "0.04"}
            />
            <line x1="-195" y1="-112" x2="195" y2="112" stroke={primary} strokeOpacity="0.24" />
            <line x1="195" y1="-112" x2="-195" y2="112" stroke={primary} strokeOpacity="0.24" />
            <line x1="0" y1="-225" x2="0" y2="225" stroke={secondary} strokeOpacity="0.24" />
          </g>

          {/* Telemetry nodes */}
          {[
            [-195, -112],
            [195, -112],
            [195, 112],
            [-195, 112],
            [0, -225],
            [0, 225],
          ].map(([cx, cy], idx) => (
            <g key={idx}>
              <circle cx={cx} cy={cy} r="4.5" fill={primary} />
              <circle cx={cx} cy={cy} r="10" stroke={secondary} strokeOpacity="0.35" strokeWidth="1" />
            </g>
          ))}
        </g>
      </svg>
    </div>
  );
}

interface ErrorBoundaryProps {
  children: ReactNode;
  bugInjected: boolean;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class WebGLErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Gracefully fall back to 2D SVG Oracle without surfacing noisy errors
  }

  render() {
    if (this.state.hasError) {
      return <OracleFallbackSvg bugInjected={this.props.bugInjected} reason="WebGL fallback" />;
    }
    return this.props.children;
  }
}
