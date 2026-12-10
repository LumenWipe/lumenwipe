import { useEffect, useRef, type RefObject } from "react";

/** Focuses the target once on mount, or, while a dialog holds the page inert (the risk notice on a
 *  first visit), as soon as the page is given back: on the frame after, so the dialog's own return
 *  of focus to where it was has already run. */
export function useFocusWhenReachable<T extends HTMLElement>(): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    const target = ref.current;
    const holder = target?.closest("[inert]");
    if (!target) return;
    if (!holder) {
      target.focus();
      return;
    }
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (target.closest("[inert]")) return;
      observer.disconnect();
      frame = requestAnimationFrame(() => target.focus());
    });
    observer.observe(holder, { attributes: true, attributeFilter: ["inert"] });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);
  return ref;
}
