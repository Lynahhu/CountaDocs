import Image from "next/image";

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
    <Image
      alt=""
      aria-hidden="true"
      className={className}
      height={size}
      src={ringing ? "/bell-active.png" : "/bell-idle.png"}
      style={{ width: size, height: size, objectFit: "contain", flexShrink: 0 }}
      unoptimized
      width={size}
    />
  );
}
