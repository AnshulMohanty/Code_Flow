import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ModuleFacts } from "../lib/moduleIndex";
import { ModuleSearch } from "./ModuleSearch";
import { FileList } from "./FileList";

const facts = (id: string, importers: number): ModuleFacts => ({
  id,
  path: id,
  label: id.replace(/\.go$/, ""),
  role: "source",
  lane: "domain-engine",
  loc: 10,
  importers,
  imports: 0,
  inCycle: false,
  needle: id.toLowerCase(),
  base: id.toLowerCase().split("/").pop()!,
});

const index = Array.from({ length: 26_727 }, (_, i) => facts(`pkg/dir${i % 300}/file${i}.go`, i % 7));

describe("ModuleSearch — jump to a module", () => {
  it("shows the best matches with their facts, says how many matched, and picks with Enter", async () => {
    const onPick = vi.fn();
    render(<ModuleSearch index={index} selectedId={null} onPick={onPick} />);
    const input = screen.getByLabelText(/jump to a module/i);
    // file267, file2670–2679 and file26700–26726: 38 paths contain "file267".
    fireEvent.change(input, { target: { value: "file267" } });
    expect(await screen.findByText(/38 matches — showing the best 8/)).toBeInTheDocument();
    expect(document.querySelectorAll(".msearch-row")).toHaveLength(8);
    expect(screen.getAllByText(/Domain logic · source · used by/).length).toBeGreaterThan(0);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(String(onPick.mock.calls[0][0])).toMatch(/file267/);
  });

  it("offers the quick picks while empty, and says when nothing matches", async () => {
    render(<ModuleSearch index={index} selectedId={null} onPick={() => undefined} quickPicks={index.slice(0, 3)} quickTitle="Most imported" />);
    expect(screen.getByText("Most imported")).toBeInTheDocument();
    expect(document.querySelectorAll(".msearch-row")).toHaveLength(3);
    fireEvent.change(screen.getByLabelText(/jump to a module/i), { target: { value: "nope-nothing" } });
    expect(await screen.findByText(/No module path contains/)).toBeInTheDocument();
  });
});

describe("FileList — a list that says how long it is", () => {
  it("shows the first few with a 'Show all N' that expands, and virtualizes a long expansion", () => {
    const ids = Array.from({ length: 500 }, (_, i) => `src/f${i}.ts`);
    render(<FileList ids={ids} onPick={() => undefined} initial={6} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: /Show all 500 \(494 more\)/ }));
    // Virtualized: far fewer rows in the page than 500.
    expect(screen.getAllByRole("listitem").length).toBeLessThan(40);
    expect(screen.getByRole("button", { name: /Show fewer/ })).toBeInTheDocument();
  });

  it("renders its empty sentence instead of an empty box", () => {
    render(<FileList ids={[]} onPick={() => undefined} empty="Nothing imports it." />);
    expect(screen.getByText("Nothing imports it.")).toBeInTheDocument();
  });
});
