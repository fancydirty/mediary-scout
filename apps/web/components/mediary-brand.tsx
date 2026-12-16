import type { CueExpression } from "./cue/cue-expression";

// The same vector originals as the native app. Let the wordmark follow the theme.
export function MediaryWordmark() {
  return (
    <svg width={116} height={34} viewBox="0 0 126 36" fill="currentColor"
      role="img" aria-label="巡影 Mediary">
      <path d="M1 27V4h6.2L14 18.4 20.7 4H27v23h-5.3V12.6l-5.8 12.2h-3.8L6.3 12.6V27Z" />
      <path fillRule="evenodd" d="M46.5 19.8H34c.4 2.35 2 3.6 4.44 3.6 1.85 0 3.13-.66 4.3-1.9l3.05 2.66c-1.8 2.21-4.23 3.27-7.54 3.27-5.63 0-9.38-3.73-9.38-9.19 0-5.33 3.78-9.3 9.03-9.3 5.6 0 8.72 3.78 8.72 9.17 0 .58-.04 1.1-.12 1.69ZM34 16.56h7.7c-.21-2.12-1.57-3.6-3.78-3.6-2.11 0-3.6 1.28-3.92 3.6Z" />
      <path fillRule="evenodd" d="M61.1 3h5v24h-4.95v-2.2c-1.24 1.62-3.05 2.63-5.64 2.63-4.37 0-8.05-3.49-8.05-9.21 0-5.65 3.65-9.28 8.07-9.28 2.48 0 4.28.95 5.57 2.54ZM56.88 13.38c-2.54 0-4.28 1.96-4.28 4.82 0 2.85 1.74 4.77 4.28 4.77s4.34-1.94 4.34-4.77-1.8-4.82-4.34-4.82Z" />
      <path d="M68.9 9.4H74V27h-5.1z" />
      <circle cx={71.45} cy={4.25} r={2.96} fill="#35D477" />
      <path fillRule="evenodd" d="M76.7 11.17c2.14-1.4 4.64-2.23 7.8-2.23 5.16 0 7.93 2.45 7.93 7.43V27h-4.9v-2.05a7 7 0 0 1-5.59 2.48c-3.45 0-6.04-2.02-6.04-5.4 0-3.7 2.77-5.55 7.54-5.55h4v-.2c0-2.17-1.48-3.19-3.74-3.19-1.82 0-3.66.59-5.17 1.55Zm10.75 8.4h-3.16c-2.1 0-3.42.56-3.42 2.1 0 1.31 1.05 2.13 2.64 2.13 2.27 0 3.94-1.55 3.94-3.39Z" />
      <path d="M94.9 9.4h5v3c.96-2.21 2.87-3.54 5.38-3.43v4.97c-3.47-.18-5.3 1.5-5.3 5.22V27H94.9ZM105.9 9.4h5.63l3.98 11.48 3.89-11.48h5.28l-7.18 18.63c-1.73 4.47-3.69 6.18-7.63 6.18-1.37 0-2.72-.34-3.95-1.03l1.59-3.8c.64.34 1.32.56 2.08.56 1.54 0 2.4-.64 3.17-2.63Z" />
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
