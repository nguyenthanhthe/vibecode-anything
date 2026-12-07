import { useCallback, useEffect, useRef } from "react";

interface LenisScrollOptions {
  immediate?: boolean;
  force?: boolean;
  duration?: number;
}

interface LenisInstance {
  on: (event: "scroll", callback: () => void) => void;
  off: (event: "scroll", callback: () => void) => void;
  raf: (time: number) => void;
  resize?: () => void;
  scrollTo: (target: number, options?: LenisScrollOptions) => void;
  destroy: () => void;
}

export interface UseSmoothScrollOptions {
  onHashNavigate?: (href: string) => void;
}

export type SmoothScrollToFn = (target: HTMLElement, immediate?: boolean) => boolean;

export function getHashClickTarget(event: MouseEvent): { href: string; dest: HTMLElement } | null {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return null;
  }
  const target = (event.target as HTMLElement | null)?.closest("a[href^='#']");
  if (!target) return null;
  const href = target.getAttribute("href");
  if (!href || href === "#" || href === "#main-content") return null;
  const dest = document.getElementById(href.slice(1));
  return dest instanceof HTMLElement ? { href, dest } : null;
}

export function useSmoothScroll(
  enabled: boolean,
  options?: UseSmoothScrollOptions
): SmoothScrollToFn {
  const lenisRef = useRef<LenisInstance | null>(null);
  const onHashNavigateRef = useRef(options?.onHashNavigate);
  onHashNavigateRef.current = options?.onHashNavigate;

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      lenisRef.current = null;
      return;
    }

    let cancelled = false;
    let cleanup: (() => void) | undefined;

    const handleHashClick = (event: MouseEvent) => {
      const resolved = getHashClickTarget(event);
      if (!resolved) return;
      const { href, dest } = resolved;

      event.preventDefault();
      if (window.location.hash !== href) {
        window.history.replaceState(null, "", href);
      }

      if (onHashNavigateRef.current) {
        onHashNavigateRef.current(href);
        return;
      }

      const top = Math.max(0, dest.getBoundingClientRect().top + window.scrollY - 72);
      if (lenisRef.current) {
        lenisRef.current.resize?.();
        lenisRef.current.scrollTo(top, { duration: 0.9 });
      } else {
        window.scrollTo({ top, behavior: "smooth" });
      }
    };

    document.addEventListener("click", handleHashClick);

    void (async () => {
      const [{ default: Lenis }, { default: gsap }, { ScrollTrigger }] = await Promise.all([
        import("lenis"),
        import("gsap"),
        import("gsap/ScrollTrigger"),
      ]);

      if (cancelled) return;

      gsap.registerPlugin(ScrollTrigger);

      const lenis = new Lenis({
        duration: 1.05,
        easing: (t: number) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
        orientation: "vertical",
        smoothWheel: true,
        touchMultiplier: 1.5,
      }) as unknown as LenisInstance;

      lenisRef.current = lenis;

      const onLenisScroll = () => {
        ScrollTrigger.update();
      };
      lenis.on("scroll", onLenisScroll);

      const tickerCallback = (time: number) => {
        lenis.raf(time * 1000);
      };
      gsap.ticker.add(tickerCallback);
      gsap.ticker.lagSmoothing(0);

      cleanup = () => {
        gsap.ticker.remove(tickerCallback);
        lenis.off("scroll", onLenisScroll);
        lenis.destroy();
      };
    })();

    return () => {
      cancelled = true;
      document.removeEventListener("click", handleHashClick);
      lenisRef.current = null;
      cleanup?.();
    };
  }, [enabled]);

  return useCallback<SmoothScrollToFn>((target: HTMLElement, immediate = false) => {
    const lenis = lenisRef.current;
    if (!lenis) return false;
    lenis.resize?.();
    const top = Math.max(0, target.getBoundingClientRect().top + window.scrollY - 72);
    lenis.scrollTo(top, {
      immediate,
      ...(immediate ? { force: true } : { duration: 0.9 }),
    });
    return true;
  }, []);
}
