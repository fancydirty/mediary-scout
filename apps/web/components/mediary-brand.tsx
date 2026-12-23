import type { CueExpression } from "./cue/cue-expression";

/** One set of paths for the header, welcome, access and Sync screens. */
export function MediaryWordmark({ monochrome = false, compact = false }: { monochrome?: boolean; compact?: boolean }) {
  const accent = monochrome ? "currentColor" : "var(--m2-brand-emerald)";
  return (
    <svg className="m2-wordmark" width={compact ? 128 : 177} height={compact ? 21 : 29} viewBox="0 0 492 80"
      role="img" aria-label="巡影 Mediary">
      <g transform="scale(.8)"><path fill={accent} d="M5 88V27C5 12 16.88 7.22 29 14.21L46 24.03V49.13L28 38.74V61.5C28 74.72 20.15 79.25 5 88Z M95 88V27C95 12 83.12 7.22 71 14.21L54 24.03V49.13L72 38.74V61.5C72 74.72 79.85 79.25 95 88Z M38 55.1Q38 51.3 41.29 53.2L62.95 65.7Q66.24 67.6 62.95 69.5L41.29 82Q38 83.9 38 80.1Z"/></g>
      <g fill="currentColor" fillRule="evenodd">
        <path transform="translate(96 15.5)" d="M1.5 4.3 5.9 0.7 13.7 9 9.1 12.9Z M.8 17H13V35.6C16.3 40 20.5 41.6 28.3 41.6H51L49.1 47.4H27.5C18.5 47.4 13.9 45.7 10.3 41.7L3.1 48.4 0.1 42.7 7.2 37V22.6H.8Z M21.4 1.5h6.2L20.4 18.6l7.6 17.8h-6.5L14 18.6Z M33.6 1.5h6.2L32.6 18.6l7.6 17.8h-6.5L26.2 18.6Z M45.8 1.5h6.2L44.8 18.6l7.6 17.8h-6.5L38.4 18.6Z"/>
        <path transform="translate(152 15.5)" d="M2.4 1H29.4V17.5H2.4ZM7.9 5V7.6H24V5ZM7.9 11V13.6H24V11Z M.2 21H13.5L12.3 18.8H18.5L19.7 21H31V25.3H.2Z M3 27.4H28.8V37.3H18.9V44.1Q18.9 48.4 14.7 48.4H10.3L9 43.9H12.4Q13.5 43.9 13.5 42.7V37.3H3ZM8.3 31V33.8H23.5V31Z M5.6 38.5H11.1Q9.1 43.9 4 48L0 44.8Q3.9 41.7 5.6 38.5ZM20.8 39.6 25.3 37.8 30.3 43.9 25.8 46.4Z M44.9 0.2 49.6 3.8Q43.9 11.7 33.3 16.1L30.3 11.2Q39.6 7.4 44.9 0.2Z M45.5 14.9 50.2 18.5Q44.1 27.1 33.7 31.8L30.4 26.9Q39.9 22.8 45.5 14.9Z M46.1 30.1 51 33.5Q44.6 43.6 32.6 48.8L29.1 44Q40.1 39.4 46.1 30.1Z"/>
        <g transform="translate(222 4.5) scale(2.12)">
          <path d="M1 27V4h6.2L14 18.4 20.7 4H27v23h-5.3V12.6l-5.8 12.2h-3.8L6.3 12.6V27Z"/>
          <path d="M46.5 19.8H34c.4 2.35 2 3.6 4.44 3.6 1.85 0 3.13-.66 4.3-1.9l3.05 2.66c-1.8 2.21-4.23 3.27-7.54 3.27-5.63 0-9.38-3.73-9.38-9.19 0-5.33 3.78-9.3 9.03-9.3 5.6 0 8.72 3.78 8.72 9.17 0 .58-.04 1.1-.12 1.69ZM34 16.56h7.7c-.21-2.12-1.57-3.6-3.78-3.6-2.11 0-3.6 1.28-3.92 3.6Z"/>
          <path d="M61.1 3h5v24h-4.95v-2.2c-1.24 1.62-3.05 2.63-5.64 2.63-4.37 0-8.05-3.49-8.05-9.21 0-5.65 3.65-9.28 8.07-9.28 2.48 0 4.28.95 5.57 2.54ZM56.88 13.38c-2.54 0-4.28 1.96-4.28 4.82 0 2.85 1.74 4.77 4.28 4.77s4.34-1.94 4.34-4.77-1.8-4.82-4.34-4.82Z"/>
          <path d="M68.9 9.4H74V27h-5.1z"/>
          <path d="M76.7 11.17c2.14-1.4 4.64-2.23 7.8-2.23 5.16 0 7.93 2.45 7.93 7.43V27h-4.9v-2.05a7 7 0 0 1-5.59 2.48c-3.45 0-6.04-2.02-6.04-5.4 0-3.7 2.77-5.55 7.54-5.55h4v-.2c0-2.17-1.48-3.19-3.74-3.19-1.82 0-3.66.59-5.17 1.55Zm10.75 8.4h-3.16c-2.1 0-3.42.56-3.42 2.1 0 1.31 1.05 2.13 2.64 2.13 2.27 0 3.94-1.55 3.94-3.39Z"/>
          <path d="M94.9 9.4h5v3c.96-2.21 2.87-3.54 5.38-3.43v4.97c-3.47-.18-5.3 1.5-5.3 5.22V27H94.9ZM105.9 9.4h5.63l3.98 11.48 3.89-11.48h5.28l-7.18 18.63c-1.73 4.47-3.69 6.18-7.63 6.18-1.37 0-2.72-.34-3.95-1.03l1.59-3.8c.64.34 1.32.56 2.08.56 1.54 0 2.4-.64 3.17-2.63Z"/>
          <circle cx="71.45" cy="4.25" r="2.96" fill={accent}/>
        </g>
      </g>
    </svg>
  );
}

export function LibraryMark({ active, size = 22 }: { active: boolean; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 30 30" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" fill="none">
      <path d="M6.4 23.5 2.8 10Q2.3 8 4.1 7.5L9 6.3M9.7 24 8.2 7.6Q8 5.5 9.9 5.2L15.7 4.6" />
      <rect x={12} y={5} width={14} height={20} rx={3} transform="rotate(9 19 15)" fill={active ? "currentColor" : "none"} />
    </svg>
  );
}

export function CueFace({ size = 28, muted = false, expression = "still" }: {
  size?: number; muted?: boolean; expression?: CueExpression;
}) {
  return (
    <svg aria-hidden="true" data-cue-face={expression} className="shrink-0" width={size} height={size}
      viewBox="0 0 48 48" opacity={muted ? 0.72 : 1} fill="none">
      <path d="M5 20C10 10 34 13 39 25Q45 43 28 45L19 44Q5 47 4 34Z" fill="#688e82" />
      <g className="cue-mask" stroke="#10221a" strokeWidth={5} strokeLinecap="round">
        <rect x={3} y={6} width={42} height={32} rx={16} fill="#d6fff0" stroke="none" transform="rotate(-11 24 22)" />
        <g className="cue-gaze">
          <path className="cue-pupil" d="M17 21v5" />
          <path className="cue-pupil" d="M29 19v5" />
        </g>
        <path className="cue-smile" opacity={0} strokeWidth={3.3} d="M13.6 24.6q2.4-5.5 6.6-1.1M25.8 22.5q2.4-5.5 6.6-1.1" />
      </g>
    </svg>
  );
}
