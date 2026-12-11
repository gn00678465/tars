import { useEffect, useRef, useState } from "react";

/** How long a copy button shows its check, as CopyCommand's 已複製. */
const SHOWN_MS = 1800;

/**
 * Copies text to the clipboard; `copied` is true for a moment after it worked. A page without
 * the clipboard (an insecure origin, an old browser) copies nothing and shows nothing.
 */
export function useCopy(): { copied: boolean; copy: (text: string) => void } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = (text: string) => {
    const clip = globalThis.navigator?.clipboard;
    if (clip === undefined) return;
    void clip.writeText(text).then(
      () => {
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), SHOWN_MS);
      },
      () => undefined,
    );
  };
  return { copied, copy };
}
