"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Measures the rendered height of one element and keeps it up to date.
 *
 * The desk panels are exactly as tall as their share of the viewport, so the
 * number of table rows that fit is a runtime question (900 and 1080 give very
 * different answers). A `ResizeObserver` — not a one-shot `getBoundingClientRect`
 * — is what makes the count survive a window resize, a font swap or a phone
 * rotating into the tablet breakpoint.
 *
 * `null` means "not measured yet"; callers keep their server-rendered default
 * until the first observation, which keeps hydration deterministic.
 */
export function useElementHeight<T extends HTMLElement = HTMLDivElement>(): [
  React.RefObject<T | null>,
  number | null,
] {
  const ref = useRef<T | null>(null);
  const [height, setHeight] = useState<number | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const next = element.clientHeight;
      setHeight((current) => (current === next ? current : next));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return [ref, height];
}
