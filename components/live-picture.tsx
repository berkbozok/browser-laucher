"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import type { MarkBox } from "@/lib/types";

/** Places to mark in red on the picture, from a comparison. */
export type PictureMarks = {
  /** Width divided by height of the picture the marks were found on. */
  aspect: number;
  boxes: MarkBox[];
};

/**
 * A picture of one of the launcher's windows that keeps itself up to date.
 * Each new picture is fetched in full before it replaces the old one, so
 * the box never blinks.
 */
export function LivePicture({
  windowKey,
  every,
  label,
  fit = "cover",
  marks = null,
  hidden = false,
  className = "",
}: {
  windowKey: string;
  /** Milliseconds between pictures. */
  every: number;
  /** Read out in place of the picture. */
  label: string;
  /** "cover" fills the box from the top; "contain" shows the whole window. */
  fit?: "cover" | "contain";
  marks?: PictureMarks | null;
  /** The window is completely covered by others right now. */
  hidden?: boolean;
  className?: string;
}) {
  const [picture, setPicture] = useState<string | null>(null);
  // The last few pictures came back exactly the same.
  const [unchanged, setUnchanged] = useState(false);
  const box = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    let current: string | null = null;
    let fetching = false;
    let lastSize = -1;
    let sameInARow = 0;
    // Only boxes on screen (or about to be) are kept up to date. Every
    // picture costs macOS a new capture process, which it checks and flags;
    // thirty boxes refreshing at once, most of them scrolled out of sight,
    // were enough to bog the whole machine down.
    let inView = false;
    // Cancels the request in flight when the box goes away. Browsers send
    // only six requests to one server at a time, so with thirty boxes a
    // request nobody waits for any more holds up the ones that matter.
    // (React starts every box twice in development, which made the first
    // round of pictures arrive only after a second, useless round.)
    const cancel = new AbortController();

    const refresh = async () => {
      window.clearTimeout(timer);
      fetching = true;
      // Nobody is looking at a hidden tab or a box scrolled out of sight,
      // so don't take pictures for them.
      if (document.visibilityState === "visible" && inView) {
        try {
          const response = await fetch(
            `/api/preview/${encodeURIComponent(windowKey)}`,
            {
              cache: "no-store",
              // A request that never comes back mustn't stop this box from
              // ever updating again.
              signal: AbortSignal.any([
                cancel.signal,
                AbortSignal.timeout(15_000),
              ]),
            },
          );
          if (response.ok) {
            const blob = await response.blob();
            // The same size twice running is, for a picture, the same picture.
            sameInARow = blob.size === lastSize ? sameInARow + 1 : 0;
            lastSize = blob.size;
            setUnchanged(sameInARow >= 2);
            const next = URL.createObjectURL(blob);
            if (stopped) {
              URL.revokeObjectURL(next);
              return;
            }
            const previous = current;
            current = next;
            setPicture(next);
            if (previous) URL.revokeObjectURL(previous);
          }
          // Otherwise keep showing the last picture we got: the window may
          // just be minimised.
        } catch {
          // The server didn't answer; the next round will try again.
        }
      }
      fetching = false;
      if (!stopped) timer = window.setTimeout(() => void refresh(), every);
    };

    // Coming into view: a fresh picture straight away rather than at the
    // next round. The first report says whether it starts out in view.
    const watcher = new IntersectionObserver(
      (entries) => {
        const was = inView;
        inView = entries.some((entry) => entry.isIntersecting);
        if (inView && !was && !fetching && !stopped) void refresh();
      },
      { rootMargin: "300px 0px" },
    );
    if (box.current) watcher.observe(box.current);

    return () => {
      stopped = true;
      watcher.disconnect();
      cancel.abort();
      window.clearTimeout(timer);
      if (current) URL.revokeObjectURL(current);
    };
  }, [windowKey, every]);

  return (
    <span
      ref={box}
      className={`relative block overflow-hidden bg-zinc-100 dark:bg-zinc-950 ${className}`}
    >
      {picture ? (
        <Image
          src={picture}
          alt={label}
          fill
          unoptimized
          sizes="(min-width: 640px) 40vw, 50vw"
          className={
            fit === "cover" ? "object-cover object-top" : "object-contain"
          }
        />
      ) : (
        <span className="absolute inset-0 flex items-center justify-center text-xs text-zinc-400 dark:text-zinc-600">
          Waiting for a picture…
        </span>
      )}
      {picture && hidden && unchanged ? (
        // Some browsers stop drawing a window nobody can see, so a picture
        // that stops changing while its window is covered is probably that.
        <span className="absolute bottom-1.5 left-1.5 max-w-[calc(100%-0.75rem)] rounded-md bg-black/75 px-2 py-1 text-[0.6875rem] leading-tight text-white backdrop-blur-sm">
          Hidden behind other windows · may be paused · click to show
        </span>
      ) : null}
      {picture && marks && marks.boxes.length > 0 ? (
        // Scaled and placed exactly like the picture under it.
        <svg
          aria-hidden="true"
          viewBox={`0 0 1000 ${1000 / marks.aspect}`}
          preserveAspectRatio={
            fit === "cover" ? "xMidYMin slice" : "xMidYMid meet"
          }
          className="pointer-events-none absolute inset-0 size-full"
        >
          {marks.boxes.map((box, index) => (
            <rect
              key={index}
              x={box.x * 1000}
              y={(box.y * 1000) / marks.aspect}
              width={box.width * 1000}
              height={(box.height * 1000) / marks.aspect}
              className="fill-red-500/45"
            />
          ))}
        </svg>
      ) : null}
    </span>
  );
}
