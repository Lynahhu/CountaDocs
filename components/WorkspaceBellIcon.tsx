type WorkspaceBellIconProps = {
  ringing?: boolean;
  size?: number;
  className?: string;
};

export default function WorkspaceBellIcon({
  ringing = false,
  size = 22,
  className = "",
}: WorkspaceBellIconProps) {
  return (
    <svg
      aria-hidden="true"
      className={`notification-bell${ringing ? " active" : ""}${className ? ` ${className}` : ""}`}
      fill="none"
      height={size}
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      viewBox="0 0 24 24"
      width={size}
    >
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" />
    </svg>
  );
}
