// The round logo in the middle of the nav. A placeholder monogram until the brand mark arrives:
// replace this one component (an <svg> or an <img>) and nothing else needs to change.
export function Logo() {
  return (
    <svg viewBox="0 0 40 40" width="40" height="40" aria-hidden="true" focusable="false" className="logo-mark">
      <circle cx="20" cy="20" r="20" fill="currentColor" />
      <text x="20" y="25.5" textAnchor="middle" fontSize="15" fontWeight="650" letterSpacing="-0.5" fill="var(--bg)" fontFamily="var(--font-ui)">
        E8
      </text>
    </svg>
  );
}
