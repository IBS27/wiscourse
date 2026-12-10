import { lazy, Suspense, useState } from "react";
import { useUser } from "@clerk/clerk-react";
import { ChevronsUpDown } from "lucide-react";
import { useSyncInfo } from "@/lib/sync-info";
import { DAY_MS } from "@/lib/dates";
import { useNow } from "@/lib/hooks";
import { cn } from "@/lib/utils";

const LazyProfileMenuDropdown = lazy(() =>
  import("./profile-menu-dropdown").then((m) => ({ default: m.ProfileMenuDropdown })),
);

export function ProfileMenu({ variant = "sidebar" }: { variant?: "sidebar" | "avatar" }) {
  const { user } = useUser();
  const info = useSyncInfo();
  const now = useNow();
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);

  const name = user?.fullName ?? user?.username ?? "Account";
  const email = user?.primaryEmailAddress?.emailAddress;
  const initials =
    (user?.firstName?.[0] ?? "") + (user?.lastName?.[0] ?? "") || name.slice(0, 2).toUpperCase();

  const daysLeft =
    info?.expiresAt === undefined ? undefined : Math.ceil((info.expiresAt - now) / DAY_MS);
  const attention = info?.invalid === true || (daysLeft !== undefined && daysLeft <= 14);

  const preload = () => {
    void import("./profile-menu-dropdown");
  };

  const trigger =
    variant === "sidebar" ? (
      <button
        type="button"
        onMouseEnter={preload}
        onFocus={preload}
        onClick={
          loaded
            ? undefined
            : () => {
                setLoaded(true);
                setOpen(true);
              }
        }
        className="flex h-[34px] w-full items-center gap-[9px] rounded-lg px-2 text-[13px] font-medium text-ink-2 outline-none hover:bg-hover hover:text-ink data-[state=open]:bg-hover data-[state=open]:text-ink"
      >
        <Avatar initials={initials} attention={attention} />
        <span className="truncate">{name}</span>
        <ChevronsUpDown className="ml-auto size-[14px] text-ink-3" />
      </button>
    ) : (
      <button
        type="button"
        onMouseEnter={preload}
        onFocus={preload}
        onClick={
          loaded
            ? undefined
            : () => {
                setLoaded(true);
                setOpen(true);
              }
        }
        className="shrink-0 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-line-2"
        aria-label="Account"
      >
        <Avatar initials={initials} attention={attention} size={36} />
      </button>
    );

  if (!loaded) return trigger;

  return (
    <Suspense fallback={trigger}>
      <LazyProfileMenuDropdown
        variant={variant}
        open={open}
        onOpenChange={setOpen}
        name={name}
        email={email}
        info={info}
        now={now}
        daysLeft={daysLeft}
        attention={attention}
        trigger={trigger}
      />
    </Suspense>
  );
}

function Avatar({ initials, attention, size = 22 }: { initials: string; attention: boolean; size?: number }) {
  return (
    <span
      className={cn(
        "relative grid shrink-0 place-items-center rounded-full border border-line bg-chip font-semibold text-ink-2",
        size >= 32 ? "text-[12.5px]" : "text-[10px]",
      )}
      style={{ width: size, height: size }}
    >
      {initials}
      {attention && (
        <span className="absolute -top-[2px] -right-[2px] size-2 rounded-full border-2 border-sidebar bg-red" />
      )}
    </span>
  );
}
