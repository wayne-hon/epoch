import { useEffect, useState } from "react";

/** Keep full-screen views below the actual (possibly expanded) site header. */
export function usePageHeight(minWidth: number | null) {
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    if (minWidth === null) return;
    const header = document.querySelector("header");
    const measure = () =>
      setHeight(
        window.innerWidth < minWidth
          ? null
          : Math.max(0, window.innerHeight - (header?.getBoundingClientRect().height ?? 0)),
      );
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (header) observer?.observe(header);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [minWidth]);
  return minWidth === null ? null : height;
}
