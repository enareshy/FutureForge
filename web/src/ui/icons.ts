import { Wrench, ClipboardList, ClipboardCheck, Bell, BarChart3, CalendarClock, PackageCheck, FileText, ShoppingCart, Boxes, Factory, ShieldCheck, Truck, Settings, Layers, ListTree, GitPullRequest, Home, Circle, Menu, Sun, Moon, LayoutGrid } from "lucide-react";
import type { ComponentType } from "react";

type Icon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
const ICONS: Record<string, Icon> = { Wrench, ClipboardList, ClipboardCheck, Bell, BarChart3, CalendarClock, PackageCheck, FileText, ShoppingCart, Boxes, Factory, ShieldCheck, Truck, Settings, Layers, ListTree, GitPullRequest, Home, Circle, Menu, Sun, Moon, LayoutGrid } as unknown as Record<string, Icon>;
const pick = (name: string): Icon => ICONS[name] ?? ICONS.Circle;

/** The picture beside a menu entry, chosen by where it goes (a path not listed gets a plain dot). */
const BY_PATH: Array<[string, string]> = [
  ["/shop-floor", "Wrench"],
  ["/my-work", "ClipboardList"],
  ["/workflows", "ClipboardCheck"],
  ["/notifications", "Bell"],
  ["/analytics", "BarChart3"],
  ["/planning", "CalendarClock"],
  ["/planning/alerts", "Bell"],
  ["/procurement/receiving", "PackageCheck"],
  ["/procurement/dock", "PackageCheck"],
  ["/procurement/invoices", "FileText"],
  ["/procurement", "ShoppingCart"],
  ["/stock", "Boxes"],
  ["/production", "Factory"],
  ["/manufacturing-quality", "ShieldCheck"],
  ["/dispatch", "Truck"],
  ["/service", "Settings"],
  ["/pdm", "Layers"],
  ["/bom", "ListTree"],
  ["/change", "GitPullRequest"],
  ["/", "Home"],
];

export function iconFor(path: string): Icon {
  const hit = BY_PATH.find(([p]) => (p === "/" ? path === "/" : path.startsWith(p)));
  return pick(hit ? hit[1] : "Circle");
}
export const MoreIcon: Icon = pick("Menu");
export const SunIcon: Icon = pick("Sun");
export const MoonIcon: Icon = pick("Moon");
export const GridIcon: Icon = pick("LayoutGrid");
export const BellIcon: Icon = pick("Bell");
