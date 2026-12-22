export default function Logo(props: { class?: string; title?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 256 256"
      class={props.class ?? "h-6 w-6"}
      role="img"
      aria-label={props.title ?? "shellbri"}
    >
      <rect
        x="1"
        y="1"
        width="254"
        height="254"
        rx="56"
        fill="#0d1117"
        stroke="#30363d"
        stroke-width="2"
      />
      <g transform="translate(-15 2)">
        <g
          fill="none"
          stroke="#e6edf3"
          stroke-width="18"
          stroke-linejoin="miter"
          stroke-miterlimit="10"
        >
          <path d="M107 80H62V126H98V172H53" />
          <path d="M132 80V172H170V126H132" />
        </g>
        <rect x="189" y="163" width="44" height="18" fill="#f5a524" />
      </g>
    </svg>
  );
}
