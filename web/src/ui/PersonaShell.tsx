import * as React from "react";
import { NavLink } from "react-router-dom";
import { Button } from "./button.tsx";
import { Sheet, SheetContent, SheetTrigger } from "./sheet.tsx";
import { cn } from "./cn.ts";
import { iconFor, MoreIcon, SunIcon, MoonIcon, GridIcon } from "./icons.ts";
import { useLayout, type Layout } from "./layout.ts";
import { brandStyle, useTheme } from "./theme.ts";
import { CommandPalette } from "./command-palette.tsx";
import { WORDS } from "./words.ts";

export interface ShellData {
  persona: { code: string; name: string } | null;
  home_key: string;
  menu: Array<{ to: string; label: string }>;
  brand: { name: string; logo_url: string; accent_color: string };
}

interface Props {
  shell: ShellData;
  userName: string;
  /** True for people who may also open the full menu (administrators). */
  canOpenAllApps: boolean;
  onAllApps: () => void;
  onLogout: () => void;
  /** Where a menu entry goes when its module is switched off for the customer: it is not offered. */
  isHidden?: (path: string) => boolean;
  /** Pages from before the new design keep their own dark look inside the frame. */
  legacy?: boolean;
  /** The layout can be forced (tests, previews); otherwise it follows the window. */
  layout?: Layout;
  children: React.ReactNode;
}

/** How many entries the phone's bottom bar shows before the rest go under "More". */
const PHONE_TABS = 4;

/**
 * The simple shell: a short menu chosen for the persona (7 entries at most), laid out for the device. Laptop: a sidebar. Tablet: a
 * rail of large touch targets. Phone: a bottom tab bar, with the rest under More.
 */
export function PersonaShell({ shell, userName, canOpenAllApps, onAllApps, onLogout, isHidden, legacy, layout: forced, children }: Props) {
  const detected = useLayout();
  const layout = forced ?? detected;
  const { theme, toggle } = useTheme();
  const items = shell.menu.filter((m) => !isHidden?.(m.to));
  const brand = shell.brand;
  const touch = layout !== "laptop";

  const brandBlock = (
    <div className="flex items-center gap-3 px-1" data-testid="brand">
      {brand.logo_url ? <img src={brand.logo_url} alt="" className="h-9 w-9 rounded-lg object-contain" /> : null}
      <span className={cn("font-bold", layout === "tablet" ? "sr-only" : "text-lg")}>{brand.name || "FutureForge"}</span>
    </div>
  );

  const link = (m: { to: string; label: string }, stacked: boolean) => {
    const Icon = iconFor(m.to);
    return (
      <NavLink
        key={m.to}
        to={m.to}
        end={m.to === "/"}
        className={({ isActive }) =>
          cn(
            "flex rounded-ui font-semibold no-underline transition-colors",
            stacked ? "min-h-14 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-xs" : "min-h-12 items-center gap-3 px-3 text-base",
            isActive ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-surface-2"
          )
        }
      >
        <Icon aria-hidden className={stacked ? "h-6 w-6" : "h-5 w-5"} />
        <span>{m.label}</span>
      </NavLink>
    );
  };

  const themeButton = (
    <Button variant="ghost" size={touch ? "large" : "default"} onClick={toggle} aria-label={WORDS.switchTheme} className="justify-start">
      {theme === "dark" ? <SunIcon aria-hidden className="h-5 w-5" /> : <MoonIcon aria-hidden className="h-5 w-5" />}
      <span className={layout === "tablet" ? "sr-only" : ""}>{theme === "dark" ? WORDS.lightTheme : WORDS.darkTheme}</span>
    </Button>
  );
  const allApps = canOpenAllApps ? (
    <Button variant="secondary" size={touch ? "large" : "default"} onClick={onAllApps} className="justify-start">
      <GridIcon aria-hidden className="h-5 w-5" />
      <span className={layout === "tablet" ? "sr-only" : ""}>{WORDS.allApps}</span>
    </Button>
  ) : null;
  const signOut = (
    <Button variant="ghost" size={touch ? "large" : "default"} onClick={onLogout} className="justify-start">
      <span className={layout === "tablet" ? "text-sm" : ""}>{WORDS.signOut}</span>
    </Button>
  );

  const content = <main className={cn("min-w-0 flex-1 overflow-auto p-6 2xl:p-10", layout === "phone" && "p-4 pb-28")}>{legacy ? <div className="legacy-surface p-4">{children}</div> : children}</main>;

  return (
    <div className={cn("ui-shell flex h-full", touch && "ui-touch", layout === "phone" && "flex-col")} data-layout={layout} style={brandStyle(brand.accent_color)}>
      {layout === "phone" ? (
        <header className="flex items-center justify-between border-b border-border bg-surface px-4 py-3">
          {brandBlock}
          {themeButton}
        </header>
      ) : (
        <aside
          className={cn("flex shrink-0 flex-col gap-2 border-r border-border bg-surface p-4", layout === "laptop" ? "w-64 2xl:w-72" : "w-28 items-stretch p-2")}
          aria-label={WORDS.menu}
        >
          {brandBlock}
          {layout === "laptop" ? <div className="mt-3"><CommandPalette items={items} /></div> : null}
          <nav className={cn("mt-4 flex flex-1 flex-col gap-1", layout === "tablet" && "gap-2")}>
            {items.map((m) => link(m, layout === "tablet"))}
          </nav>
          <div className="flex flex-col gap-1">
            <div className="px-3 text-sm text-muted">{layout === "laptop" ? `${userName}${shell.persona ? ` · ${shell.persona.name}` : ""}` : ""}</div>
            {themeButton}
            {allApps}
            {signOut}
          </div>
        </aside>
      )}
      {content}
      {layout === "phone" ? (
        <nav className="fixed inset-x-0 bottom-0 z-30 flex gap-1 border-t border-border bg-surface p-2" aria-label={WORDS.menu}>
          {items.slice(0, items.length > PHONE_TABS + 1 ? PHONE_TABS : items.length).map((m) => link(m, true))}
          {items.length > PHONE_TABS + 1 || canOpenAllApps ? (
            <Sheet>
              <SheetTrigger asChild>
                <button className="flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 rounded-ui px-1 text-xs font-semibold text-foreground hover:bg-surface-2">
                  <MoreIcon aria-hidden className="h-6 w-6" />
                  <span>{WORDS.more}</span>
                </button>
              </SheetTrigger>
              <SheetContent title={WORDS.more}>
                <div className="flex flex-col gap-2">
                  {items.slice(PHONE_TABS).map((m) => link(m, false))}
                  {allApps}
                  {signOut}
                </div>
              </SheetContent>
            </Sheet>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}
