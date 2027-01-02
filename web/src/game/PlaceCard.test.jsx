// The Sales office says how many quotes are sent back to you, as the Sales menu and the quote list do.
import React from "react";
import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { PlaceCard } from "./PlaceCard.tsx";
import { PlaceMap } from "./PlaceMap.tsx";
import { placeLabel } from "./placesModel.ts";

const sentBackQuest = { key: "my_work:sales_quote_sent_back:4", kind: "task", title: "Change and send again: quote Q-00004 for Harbour", impact: "sample.sales-head sent it back: Raise the price", actions: [], source: { module: "my_work", type: "sales_quote_sent_back", id: 4, link: "/quotes/Q-00004" }, reward: 0, thread_ref: { type: "sales_quote", id: 4 } };
const office = (over = {}) => ({
  key: "sales", name: "Sales office", restricted: false, outline: null, outline_from: null, light: "attention", light_word: "Needs a look", why: "", quest_count: 3, sent_back: 2,
  top_quest: sentBackQuest, helper: { name: "Sal", color: "#3366ff" }, route: "/quotes", say: "Change and send again: quote Q-00004 for Harbour.", ...over,
});
const inRouter = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe("the Sales office and quotes sent back", () => {
  it("the card counts them and opens the quote list on Sent back to me", () => {
    inRouter(<PlaceCard place={office()} />);
    const link = screen.getByRole("link", { name: "2 quotes sent back to you" });
    expect(link).toHaveAttribute("href", "/quotes?view=sent-back-to-me");
  });

  it("the main button opens the quote sent back, not the quest log", () => {
    inRouter(<PlaceCard place={office()} />);
    const main = screen.getByRole("link", { name: "Open the quote" });
    expect(main).toHaveAttribute("href", "/quotes/Q-00004");
  });

  it("says nothing about quotes when none are sent back", () => {
    inRouter(<PlaceCard place={office({ sent_back: 0, quest_count: 1, top_quest: null, light: "ok", light_word: "All good" })} />);
    expect(screen.queryByText(/sent back to you/)).toBeNull();
  });

  it("tells the Sales head how many wait for changes, without making it their quest", () => {
    inRouter(<PlaceCard place={office({ sent_back: 0, sent_back_waiting: 3, quest_count: 0, top_quest: null, light: "ok", light_word: "All good" })} />);
    expect(screen.getByRole("link", { name: "3 quotes sent back, waiting for changes" })).toHaveAttribute("href", "/quotes?view=Rejected");
    expect(placeLabel(office({ sent_back: 0, sent_back_waiting: 3, quest_count: 0, light_word: "All good" }))).toBe("Sales office: All good, 3 quotes sent back, waiting for changes");
  });

  it("the place's spoken name includes them, on the map too", () => {
    expect(placeLabel(office())).toBe("Sales office: Needs a look, 3 quests, 2 quotes sent back to you");
    expect(placeLabel(office({ sent_back: 1, quest_count: 1 }))).toBe("Sales office: Needs a look, 1 quest, 1 quote sent back to you");
    expect(placeLabel(office({ sent_back: 0, quest_count: 0 }))).toBe("Sales office: Needs a look");
    inRouter(<PlaceMap floor={null} places={[office()]} selected={null} onSelect={() => {}} />);
    const list = screen.getByRole("list", { name: "Places" });
    expect(within(list).getByRole("button", { name: "Sales office: Needs a look, 3 quests, 2 quotes sent back to you" })).toBeInTheDocument();
  });
});
