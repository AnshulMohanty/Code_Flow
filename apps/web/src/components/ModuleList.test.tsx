import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ModuleList } from "./ModuleList";

const items = Array.from({ length: 26_727 }, (_, i) => ({ id: `pkg/dir${i % 300}/file${i}.go` }));

describe("ModuleList — every module, virtualized", () => {
  it("renders only the rows in view out of 26,727", () => {
    render(<ModuleList items={items} selectedId={null} onSelect={() => undefined} />);
    const rows = screen.getAllByRole("listitem");
    expect(rows.length).toBeLessThan(40);
    expect(screen.getByText("26,727 modules")).toBeInTheDocument();
  });

  it("filters by path, says how many match, and selects on click", async () => {
    const onSelect = vi.fn();
    render(<ModuleList items={items} selectedId={null} onSelect={onSelect} />);
    fireEvent.change(screen.getByLabelText(/find a module/i), { target: { value: "file26726" } });
    expect(await screen.findByText("1 of 26,727")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("pkg/dir26/file26726.go"));
    expect(onSelect).toHaveBeenCalledWith("pkg/dir26/file26726.go");
  });

  it("says so when nothing matches", async () => {
    render(<ModuleList items={items} selectedId={null} onSelect={() => undefined} />);
    fireEvent.change(screen.getByLabelText(/find a module/i), { target: { value: "nope-nothing" } });
    expect(await screen.findByText(/No module path contains/)).toBeInTheDocument();
  });
});
