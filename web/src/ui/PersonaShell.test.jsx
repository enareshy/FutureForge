import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import shellData from "../../../server/services/personas/shell.json";
import { PersonaShell } from "./PersonaShell.tsx";
import { PersonaHome } from "./PersonaHome.tsx";
import { layoutFor, BREAKPOINTS } from "./layout.ts";
import { hasJargon, plain, count, GLOSSARY } from "./words.ts";
import { brandStyle, readableOn } from "./theme.ts";

// What a person sees at each width: the two laptop widths first, then the tablet and the phone.
const WIDTHS = [
  [1920, "laptop"],
  [1366, "laptop"],
  [768, "tablet"],
  [375, "phone"],
];
const setWidth = (w) => {
  window.innerWidth = w;
  act(() => { window.dispatchEvent(new Event("resize")); });
};

const operatorHome = {
  persona: { code: "operator", name: "Machine operator" },
  cards: [
    { key: "my_machine", title: "My machine", feature: "mes_core", unit: "", value: "CNC lathe 1", hint: "CNC lathe 1", action: { label: "Open my jobs", to: "/shop-floor" } },
    { key: "next_job", title: "Next job", feature: "mes_core", unit: "", value: "WO-000007 · Turn shaft", hint: "6 EA to make", action: { label: "Start the job", to: "/shop-floor" } },
  ],
  missions: { count: 0, to: "/workflows" },
  alerts: { count: 3, to: "/notifications" },
};
const operatorShell = {
  persona: operatorHome.persona,
  home_key: "shop_floor",
  menu: shellData.profiles.shop_floor.menu,
  brand: { name: "Acme Works", logo_url: "", accent_color: "" },
};
const tree = (props = {}, home = operatorHome) => (
  <MemoryRouter initialEntries={["/"]}>
    <PersonaShell shell={operatorShell} userName="Omar Operator" canOpenAllApps={false} onAllApps={() => {}} onLogout={() => {}} {...props}>
      <PersonaHome home={home} userName="Omar Operator" features={{ mes_core: true }} />
    </PersonaShell>
  </MemoryRouter>
);

beforeEach(() => {
  window.innerWidth = 1366;
  window.localStorage.clear();
});

describe("the menu of every persona", () => {
  it("has at most the limit of entries, and a profile for each kind of home", () => {
    expect(shellData.limits).toEqual({ menu: 7, cards: 5 });
    const homes = Object.keys(shellData.profiles);
    expect(homes.length).toBeGreaterThanOrEqual(15);
    for (const [key, p] of Object.entries(shellData.profiles)) {
      expect(p.menu.length, `${key} menu`).toBeGreaterThan(0);
      expect(p.menu.length, `${key} menu`).toBeLessThanOrEqual(shellData.limits.menu);
      expect(p.cards.length, `${key} cards`).toBeLessThanOrEqual(shellData.limits.cards);
      expect(p.menu[0].to, `${key} starts at home`).toBe("/");
      expect(new Set(p.menu.map((m) => m.to)).size, `${key} has no repeats`).toBe(p.menu.length);
    }
  });

  it("uses plain words, with no shorthand", () => {
    for (const p of Object.values(shellData.profiles)) for (const m of p.menu) expect(hasJargon(m.label), m.label).toBe(false);
    expect(hasJargon("Open the PO list")).toBe(true);
    expect(plain("PO")).toBe("Purchase order");
    expect(plain("anything else")).toBe("anything else");
    expect(count(1, "order")).toBe("1 order");
    expect(count(3, "order")).toBe("3 orders");
    for (const g of Object.values(GLOSSARY)) expect(g.means.length).toBeGreaterThan(5);
  });
});

describe("the layouts", () => {
  it("name the width ranges: laptop, tablet, phone", () => {
    expect(layoutFor(1920)).toBe("laptop");
    expect(layoutFor(1366)).toBe("laptop");
    expect(layoutFor(BREAKPOINTS.tablet)).toBe("laptop");
    expect(layoutFor(BREAKPOINTS.tablet - 1)).toBe("tablet");
    expect(layoutFor(768)).toBe("tablet");
    expect(layoutFor(BREAKPOINTS.phone)).toBe("tablet");
    expect(layoutFor(375)).toBe("phone");
  });

  it.each(WIDTHS)("the operator's home at %i px wide is the %s layout", (width, layout) => {
    window.innerWidth = width;
    const { container } = render(tree());
    expect(container.querySelector(".ui-shell")).toHaveAttribute("data-layout", layout);
    // the same three things at every width: their machine, their next job and alerts
    expect(screen.getByText("My machine")).toBeInTheDocument();
    expect(screen.getByText("CNC lathe 1", { selector: "div" })).toBeInTheDocument();
    expect(screen.getByText("Next job")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Alerts: 3" })).toBeInTheDocument();
    // and only those: two cards, no other module's numbers
    expect(container.querySelectorAll("[data-card]").length).toBe(2);
    const navs = screen.getAllByRole("navigation");
    expect(navs.length).toBeGreaterThan(0);
    const entries = within(navs[0]).getAllByRole("link");
    expect(entries.length).toBeLessThanOrEqual(7);
    if (layout === "phone") {
      expect(container.querySelector("aside")).toBeNull(); // a bottom tab bar instead of a sidebar
      expect(navs[0].className).toMatch(/fixed/);
      expect(navs[0].className).toMatch(/bottom-0/);
    } else {
      expect(container.querySelector("aside")).not.toBeNull();
    }
    expect(container.querySelector(".ui-shell").className.includes("ui-touch")).toBe(layout !== "laptop");
  });

  it("follows the window when it is resized or turned", () => {
    const { container } = render(tree());
    expect(container.querySelector(".ui-shell")).toHaveAttribute("data-layout", "laptop");
    setWidth(768);
    expect(container.querySelector(".ui-shell")).toHaveAttribute("data-layout", "tablet");
    setWidth(375);
    expect(container.querySelector(".ui-shell")).toHaveAttribute("data-layout", "phone");
    setWidth(1920);
    expect(container.querySelector(".ui-shell")).toHaveAttribute("data-layout", "laptop");
  });

  it("puts what does not fit on the phone's bottom bar under More", async () => {
    window.innerWidth = 375;
    const menu = shellData.profiles.planning.menu; // 7 entries
    render(tree({ shell: { ...operatorShell, menu } }));
    const bar = screen.getAllByRole("navigation")[0];
    expect(within(bar).getAllByRole("link").length).toBe(4);
    await userEvent.click(within(bar).getByRole("button", { name: "More" }));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getAllByRole("link").length).toBe(menu.length - 4);
  });
});

describe("the front page", () => {
  it("shows My missions and Alerts, at most five cards, and hides a module the customer does not use", () => {
    const cards = Array.from({ length: 5 }, (_, i) => ({ key: `c${i}`, title: `Card ${i}`, feature: i === 4 ? "procurement" : "mes_core", unit: "orders", value: i, hint: null, action: { label: `Go ${i}`, to: "/x" } }));
    const { container } = render(
      <MemoryRouter>
        <PersonaHome home={{ ...operatorHome, cards }} userName="Pat" features={{ mes_core: true, procurement: false }} layout="laptop" />
      </MemoryRouter>
    );
    expect(screen.getByRole("link", { name: /My missions/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Alerts/ })).toBeInTheDocument();
    expect(container.querySelectorAll("[data-card]").length).toBe(4);
    expect(screen.queryByText("Card 4")).toBeNull();
    // every card: a live number and one action
    for (const el of container.querySelectorAll("[data-card]")) expect(within(el).getAllByRole("link").length).toBe(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Hello, Pat");
  });

  it("says so when nothing is waiting", () => {
    render(<MemoryRouter><PersonaHome home={{ ...operatorHome, cards: [] }} userName="" layout="laptop" /></MemoryRouter>);
    expect(screen.getByText("Nothing is waiting for you.")).toBeInTheDocument();
  });
});

describe("the shell", () => {
  it("offers All apps only to those who may open the full menu", async () => {
    const onAllApps = vi.fn();
    const { unmount } = render(tree({ canOpenAllApps: true, onAllApps }));
    await userEvent.click(screen.getByRole("button", { name: "All apps" }));
    expect(onAllApps).toHaveBeenCalled();
    unmount();
    render(tree());
    expect(screen.queryByRole("button", { name: "All apps" })).toBeNull();
  });

  it("hides the entries of a module the customer does not use", () => {
    render(tree({ shell: { ...operatorShell, menu: shellData.profiles.buying.menu }, isHidden: (p) => p.startsWith("/procurement") }));
    expect(screen.queryByRole("link", { name: "Buying" })).toBeNull();
    expect(screen.getByRole("link", { name: "Plan" })).toBeInTheDocument();
  });

  it("wears the customer's name, logo and colour", () => {
    const { container } = render(tree({ shell: { ...operatorShell, brand: { name: "Acme Works", logo_url: "https://cdn.example/acme.png", accent_color: "#ff6600" } } }));
    expect(screen.getAllByText("Acme Works").length).toBeGreaterThan(0);
    expect(container.querySelector("img")).toHaveAttribute("src", "https://cdn.example/acme.png");
    expect(container.querySelector(".ui-shell").style.getPropertyValue("--ui-accent")).toBe("#ff6600");
    expect(brandStyle("not a colour")).toEqual({});
    expect(readableOn("#ffffff")).toBe("#0b1020");
    expect(readableOn("#102040")).toBe("#ffffff");
  });

  it("starts persona users in the game look, switches to light and back, and remembers it", async () => {
    render(tree());
    const before = document.documentElement.getAttribute("data-theme");
    expect(before).toBe("game"); // 00b rule 8: the game theme is the default for persona users
    await userEvent.click(screen.getByRole("button", { name: "Switch the look of the screens" }));
    const after = document.documentElement.getAttribute("data-theme");
    expect(after).not.toBe(before);
    expect(window.localStorage.getItem("ff.theme")).toBe(after);
    expect(after).toBe("light");
  });
});

describe("the alert count on the phone (D14)", () => {
  it("is a badge on the bottom bar, and the floating alert button is not shown", async () => {
    const { LiveAlertsOnPhone } = await import("./PersonaShell.d14-fixture.jsx");
    render(<MemoryRouter><LiveAlertsOnPhone /></MemoryRouter>);
    const bar = screen.getAllByRole("navigation", { name: "Menu" }).at(-1);
    const entry = within(bar).getByRole("link", { name: "Alerts, 4 open" });
    expect(entry).toHaveAttribute("href", "/planning/alerts");
    expect(within(entry).getByText("4")).toBeInTheDocument();
    expect(document.querySelector("[data-alert-badge]")).toBeNull();
  });

  it("is not added to the bar on a laptop or a tablet, where the floating button stays", () => {
    render(tree({ layout: "laptop", alertCount: null }));
    expect(document.querySelector("[data-phone-alerts]")).toBeNull();
  });
});
