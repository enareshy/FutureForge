// A department's helper (D16): a simple original robot drawn in SVG in the helper's colour. No character art from anywhere else. With style "plain" (D17,
// helpers.style) it is a neutral round badge with the department's initial instead.
import * as React from "react";

interface Props { color: string; name: string; size?: number; plain?: boolean; className?: string; title?: string }

export function Helper({ color, name, size = 56, plain = false, className, title }: Props) {
  const label = title ?? name;
  if (plain) {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" role="img" aria-label={label} className={className} data-helper="plain">
        <circle cx="32" cy="32" r="30" fill="#13213A" stroke="#23365A" strokeWidth="2" />
        <text x="32" y="40" textAnchor="middle" fontSize="24" fontWeight="700" fill="#F1F5F9">{(name || "?").slice(0, 1).toUpperCase()}</text>
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" role="img" aria-label={label} className={className} data-helper={name}>
      {/* antenna */}
      <line x1="32" y1="6" x2="32" y2="14" stroke={color} strokeWidth="3" strokeLinecap="round" />
      <circle cx="32" cy="5" r="3.5" fill="#F5B83D" />
      {/* head */}
      <rect x="12" y="14" width="40" height="30" rx="11" fill={color} />
      <rect x="18" y="21" width="28" height="15" rx="7" fill="#0B1426" />
      <circle cx="26" cy="28.5" r="3.4" fill="#F1F5F9" />
      <circle cx="38" cy="28.5" r="3.4" fill="#F1F5F9" />
      {/* ears */}
      <rect x="7" y="24" width="5" height="10" rx="2.5" fill={color} opacity="0.75" />
      <rect x="52" y="24" width="5" height="10" rx="2.5" fill={color} opacity="0.75" />
      {/* body */}
      <rect x="20" y="46" width="24" height="14" rx="6" fill={color} opacity="0.85" />
      <circle cx="32" cy="53" r="2.6" fill="#0B1426" />
    </svg>
  );
}
export default Helper;
