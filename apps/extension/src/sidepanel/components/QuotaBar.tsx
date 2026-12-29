import type { PortraitQuota } from "@charviz/shared";

function resetTime(quota: PortraitQuota): string {
  return new Date(quota.resetsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** Explains why there are no portraits left, in the reader's own time zone. */
export function quotaMessage(quota: PortraitQuota): string {
  const reason =
    quota.used >= quota.limit
      ? `You have used all ${quota.limit} of today's portraits.`
      : "CharViz has painted all its portraits for today.";
  return `${reason} You get new ones at ${resetTime(quota)}.`;
}

export function QuotaBar({ quota }: { quota: PortraitQuota }) {
  const { used, left } = quota;
  const share = left === 0 ? 100 : (used / (used + left)) * 100;
  return (
    <div className="mt-2 text-xs">
      <div className="flex justify-between gap-2 tabular-nums">
        <span>
          Portraits today: {used} used, <strong>{left} left</strong>
        </span>
        <span className="text-soft">Resets at {resetTime(quota)}</span>
      </div>
      <div
        role="progressbar"
        aria-label="Portraits used today"
        aria-valuemin={0}
        aria-valuemax={used + left}
        aria-valuenow={used}
        className="mt-1 h-1.5 overflow-hidden rounded-full bg-raised"
      >
        <div
          className={`h-full rounded-full ${left === 0 ? "bg-danger" : "bg-gold"}`}
          style={{ width: `${share}%` }}
        />
      </div>
    </div>
  );
}
