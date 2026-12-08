import { useEffect, useState } from 'react';

function matches(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(query).matches;
}

/** Tracks a CSS media query, re-rendering when it starts or stops matching. */
export default function useMediaQuery(query: string): boolean {
  const [match, setMatch] = useState(() => matches(query));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(query);
    const onChange = () => setMatch(mql.matches);
    onChange();
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, [query]);

  return match;
}

/** Below Tailwind's `sm` breakpoint: phones and the mobile web layout. */
export const NARROW_VIEWPORT_QUERY = '(max-width: 639px)';
