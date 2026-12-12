"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export const DOCK_MIN_WIDTH = 360;
export const DOCK_MIN_HEIGHT = 380;
const EDGE = 8;

/** Keep a floating window inside the viewport and above the minimum size. */
export function clampBounds(bounds: WindowBounds, viewport: Viewport): WindowBounds {
  // On a viewport smaller than the preferred minimum the window must still fit.
  const maxWidth = Math.max(240, viewport.width - EDGE * 2);
  const maxHeight = Math.max(260, viewport.height - EDGE * 2);
  const width = Math.min(Math.max(bounds.width, Math.min(DOCK_MIN_WIDTH, maxWidth)), maxWidth);
  const height = Math.min(Math.max(bounds.height, Math.min(DOCK_MIN_HEIGHT, maxHeight)), maxHeight);
  const x = Math.min(Math.max(bounds.x, EDGE), Math.max(EDGE, viewport.width - width - EDGE));
  const y = Math.min(Math.max(bounds.y, EDGE), Math.max(EDGE, viewport.height - height - EDGE));
  return { x, y, width, height };
}

function defaultBounds(viewport: Viewport): WindowBounds {
  const width = Math.min(460, viewport.width - EDGE * 2);
  const height = Math.min(700, viewport.height - EDGE * 2);
  return clampBounds(
    { x: viewport.width - width - 24, y: viewport.height - height - 24, width, height },
    viewport,
  );
}

function readViewport(): Viewport {
  return {
    width: typeof window === "undefined" ? 1280 : window.innerWidth,
    height: typeof window === "undefined" ? 800 : window.innerHeight,
  };
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  mode: "move" | "resize";
  originWidth: number;
  originHeight: number;
}

/**
 * Draggable + resizable floating window geometry (no third-party dependency).
 *
 * - drag by the header, resize from the bottom-right grip;
 * - geometry is clamped to the viewport on every pointer move and on `resize`;
 * - bounds persist in localStorage so the window reopens where it was left;
 * - pointer capture keeps the gesture alive when the cursor leaves the window.
 */
export function useFloatingWindow(storageKey: string) {
  const [bounds, setBounds] = useState<WindowBounds>(() => defaultBounds(readViewport()));
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => {
    const saved = window.localStorage.getItem(storageKey);
    if (saved !== null) {
      try {
        const parsed = JSON.parse(saved) as Partial<WindowBounds>;
        if (typeof parsed.x === "number" && typeof parsed.y === "number") {
          setBounds(
            clampBounds(
              {
                x: parsed.x,
                y: parsed.y,
                width: parsed.width ?? defaultBounds(readViewport()).width,
                height: parsed.height ?? defaultBounds(readViewport()).height,
              },
              readViewport(),
            ),
          );
        }
      } catch {
        // Corrupt preference: keep the default position.
      }
    }
    const onResize = () => setBounds((current) => clampBounds(current, readViewport()));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [storageKey]);

  const persist = useCallback(
    (next: WindowBounds) => {
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        // A blocked localStorage only loses the position, not the window.
      }
    },
    [storageKey],
  );

  const beginDrag = useCallback(
    (event: React.PointerEvent<HTMLElement>, mode: "move" | "resize") => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: bounds.x,
        originY: bounds.y,
        originWidth: bounds.width,
        originHeight: bounds.height,
        mode,
      };
    },
    [bounds],
  );

  const moveDrag = useCallback((event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    setBounds((current) => {
      const next =
        drag.mode === "move"
          ? { ...current, x: drag.originX + dx, y: drag.originY + dy }
          : { ...current, width: drag.originWidth + dx, height: drag.originHeight + dy };
      return clampBounds(next, readViewport());
    });
  }, []);

  const endDrag = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (dragRef.current === null) return;
      dragRef.current = null;
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // Pointer already released.
      }
      setBounds((current) => {
        persist(current);
        return current;
      });
    },
    [persist],
  );

  return { bounds, beginDrag, moveDrag, endDrag };
}
