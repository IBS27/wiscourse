import { useMutation } from "convex/react";
import { Link } from "@tanstack/react-router";
import {
  ChevronRight,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  RefreshCw,
  Settings,
  Sun,
} from "lucide-react";
import { api } from "../../../convex/_generated/api";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  dropdownItemClass,
} from "@/components/ui/dropdown-menu";
import { Kbd } from "./bits";
import { useSignOut } from "@/lib/sign-out";
import type { useSyncInfo } from "@/lib/sync-info";
import { setTheme, useTheme, type Theme } from "@/lib/theme";
import { formatSince } from "@/lib/dates";
import { cn } from "@/lib/utils";
import type { ReactNode } from "react";

const THEME_LABEL: Record<Theme, string> = { light: "Light", dark: "Dark", system: "System" };
const THEME_ICON: Record<Theme, typeof Sun> = { light: Sun, dark: Moon, system: Monitor };

export function ProfileMenuDropdown({
  variant,
  open,
  onOpenChange,
  name,
  email,
  info,
  now,
  daysLeft,
  attention,
  trigger,
}: {
  variant: "sidebar" | "avatar";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  email: string | undefined;
  info: ReturnType<typeof useSyncInfo>;
  now: number;
  daysLeft: number | undefined;
  attention: boolean;
  trigger: ReactNode;
}) {
  const signOut = useSignOut();
  const theme = useTheme();
  const requestSync = useMutation(api.sync.requestSync);
  const ThemeIcon = THEME_ICON[theme];

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        side={variant === "sidebar" ? "top" : "bottom"}
        align={variant === "sidebar" ? "start" : "end"}
      >
        <div className="px-2 pt-[6px] pb-[7px]">
          <div className="font-medium text-ink">{name}</div>
          {email && <div className="mt-px text-[12px] text-ink-3">{email}</div>}
        </div>
        <DropdownMenuSeparator />
        {info?.connected && (attention || daysLeft !== undefined) && (
          <>
            <DropdownMenuItem asChild className={cn(attention && "[&_svg]:text-red")}>
              <Link to="/settings">
                <KeyRound />
                {info.invalid ? "Reconnect Canvas" : "Renew token"}
                <span className={cn("ml-auto text-xs text-ink-3", attention && "text-red")}>
                  {info.invalid
                    ? "expired"
                    : daysLeft !== undefined
                      ? `${daysLeft} day${daysLeft === 1 ? "" : "s"} left`
                      : ""}
                </span>
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem asChild>
          <Link to="/settings">
            <Settings />
            Settings
            <Kbd className="ml-auto">⌘ ,</Kbd>
          </Link>
        </DropdownMenuItem>
        {info?.connected && (
          <DropdownMenuItem onSelect={() => void requestSync()}>
            <RefreshCw />
            Sync now
            <span className="ml-auto text-xs text-ink-3">
              {info.syncing
                ? "syncing…"
                : info.lastSyncedAt !== undefined
                  ? formatSince(info.lastSyncedAt, now)
                  : ""}
            </span>
          </DropdownMenuItem>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={dropdownItemClass}>
            <ThemeIcon />
            Theme
            <span className="ml-auto flex items-center gap-1 text-xs text-ink-3">
              {THEME_LABEL[theme]}
              <ChevronRight className="size-3!" />
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={theme} onValueChange={(v) => setTheme(v as Theme)}>
              {(["system", "light", "dark"] as const).map((t) => {
                const Icon = THEME_ICON[t];
                return (
                  <DropdownMenuRadioItem key={t} value={t}>
                    <Icon />
                    {THEME_LABEL[t]}
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={signOut.pending}
          onSelect={(event) => {
            event.preventDefault();
            void signOut.run();
          }}
        >
          <LogOut />
          {signOut.pending ? "Signing out…" : "Sign out"}
        </DropdownMenuItem>
        {signOut.error && (
          <p role="alert" className="max-w-64 px-2 py-1 text-xs text-destructive">
            {signOut.error}
          </p>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
