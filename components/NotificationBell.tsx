/**
 * Notification Bell Component
 * Fixed to properly handle state switching only when unreadCount actually changes
 */

import WorkspaceBellIcon from "@/components/WorkspaceBellIcon";

type NotificationBellProps = {
  unreadCount: number;
  onClick?: () => void;
  className?: string;
  disabled?: boolean;
};

export default function NotificationBell({
  unreadCount,
  onClick,
  className = '',
  disabled = false,
}: NotificationBellProps) {
  return (
    <div className="relative inline-flex items-center">
      <button
        className="relative flex-shrink-0 rounded-full p-2 transition-colors hover:bg-gray-100"
        onClick={onClick}
        aria-label="Notifications"
        disabled={disabled}
      >
        <WorkspaceBellIcon
          className={className}
          ringing={unreadCount > 0}
          size={20}
        />
        
        {/* Badge only shows when unreadCount > 0 */}
        {unreadCount > 0 && (
          <span
            className="absolute top-0 right-0 inline-flex items-center justify-center px-2 py-1 text-xs font-bold leading-none text-white transform translate-x-1/2 -translate-y-1/2 bg-red-600 rounded-full border-2 border-white"
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>
    </div>
  );
}