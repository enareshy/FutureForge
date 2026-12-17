import * as React from "react";
import { Link } from "react-router-dom";
import { Badge } from "./badge.tsx";
import { Button } from "./button.tsx";
import { Card, CardTitle, CardValue } from "./card.tsx";
import { cn } from "./cn.ts";
import { useLayout, type Layout } from "./layout.ts";
import { WORDS } from "./words.ts";

export interface HomeCard {
  key: string;
  title: string;
  feature: string | null;
  unit: string;
  value: number | string;
  hint: string | null;
  action: { label: string; to: string };
}
export interface HomeData {
  persona: { code: string; name: string } | null;
  cards: HomeCard[];
  missions: { count: number; to: string };
  alerts: { count: number; to: string };
}

interface Props {
  home: HomeData;
  userName: string;
  /** deployment.features: a card of a module the customer does not use is not shown. */
  features?: Record<string, boolean> | null;
  layout?: Layout;
  /** Something to show between the two summaries and the cards (today's missions). */
  extra?: React.ReactNode;
}

/** The front page of a persona: at most five cards, each a live number and one action, then My missions and Alerts. */
export function PersonaHome({ home, userName, features, layout: forced, extra }: Props) {
  const detected = useLayout();
  const layout = forced ?? detected;
  const cards = home.cards.filter((c) => !(c.feature && features && features[c.feature] === false));
  const touch = layout !== "laptop";
  const first = (userName || "").split(" ")[0];

  const summary = (label: string, hint: string, n: number, to: string, tone: "attention" | "alert") => (
    <Link to={to} className="no-underline" aria-label={`${label}: ${n}`}>
      <Card className={cn("flex items-center justify-between gap-4 hover:border-accent", touch && "min-h-20")}>
        <div>
          <div className="text-lg font-semibold">{label}</div>
          <div className="text-sm text-muted">{hint}</div>
        </div>
        <Badge tone={n > 0 ? tone : "neutral"} className="text-lg">{n}</Badge>
      </Card>
    </Link>
  );

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 2xl:max-w-[1500px]" data-layout={layout}>
      <header>
        <h1 className="text-3xl font-bold tracking-tight">{first ? `Hello, ${first}` : WORDS.home}</h1>
        {home.persona ? <p className="text-muted">{home.persona.name}</p> : null}
      </header>

      <div className={cn("grid gap-4", layout === "phone" ? "grid-cols-1" : "grid-cols-2")}>
        {summary(WORDS.missions, WORDS.missionsHint, home.missions.count, home.missions.to, "attention")}
        {summary(WORDS.alerts, WORDS.alertsHint, home.alerts.count, home.alerts.to, "alert")}
      </div>

      {extra}

      {cards.length === 0 ? (
        <p className="text-muted">{WORDS.nothingWaiting}</p>
      ) : (
        <div className={cn("grid gap-4", layout === "laptop" ? "grid-cols-3" : layout === "tablet" ? "grid-cols-2" : "grid-cols-1")} aria-label="Cards">
          {cards.map((c) => (
            <Card key={c.key} className="flex flex-col gap-3" data-card={c.key}>
              <CardTitle>{c.title}</CardTitle>
              <CardValue className={typeof c.value === "string" ? "text-2xl" : undefined}>{c.value}</CardValue>
              <p className="min-h-5 text-sm text-muted">{typeof c.value === "number" ? [c.unit, c.hint].filter(Boolean).join(" · ") : c.hint ?? ""}</p>
              <Button asChild size={touch ? "large" : "default"} className="mt-auto">
                <Link to={c.action.to}>{c.action.label}</Link>
              </Button>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
