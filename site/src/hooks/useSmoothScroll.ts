import { useEffect } from "react";

export function useSmoothScroll(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      return;
    }

    let cancelled = false;
    let cleanup: (() => void) | undefined;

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
      });

      const onLenisScroll = () => {
        ScrollTrigger.update();
      };
      lenis.on("scroll", onLenisScroll);

      const tickerCallback = (time: number) => {
        lenis.raf(time * 1000);
      };
      gsap.ticker.add(tickerCallback);
      gsap.ticker.lagSmoothing(0);

      // Expose scroll helper for anchor jumps while Lenis is active
      const handleHashClick = (event: MouseEvent) => {
        const target = (event.target as HTMLElement | null)?.closest("a[href^='#']");
        if (!target) return;
        const href = target.getAttribute("href");
        if (!href || href === "#" || href === "#main-content") return;
        const dest = document.querySelector(href);
        if (dest instanceof HTMLElement) {
          event.preventDefault();
          lenis.scrollTo(dest, { offset: -72, duration: 0.9 });
        }
      };
      document.addEventListener("click", handleHashClick);

      cleanup = () => {
        document.removeEventListener("click", handleHashClick);
        gsap.ticker.remove(tickerCallback);
        lenis.off("scroll", onLenisScroll);
        lenis.destroy();
      };
    })();

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [enabled]);
}
