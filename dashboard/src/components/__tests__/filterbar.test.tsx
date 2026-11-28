import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { FilterBar } from "../FilterBar";
import { providerLabel } from "../usage/usageProviders";

describe("providerLabel", () => {
  it("names pi and opencode", () => {
    expect(providerLabel("pi")).toBe("Pi");
    expect(providerLabel("opencode")).toBe("OpenCode");
  });
});

describe("FilterBar", () => {
  it("emits a source change preserving the device", async () => {
    const onChange = vi.fn();
    render(
      <FilterBar
        filters={{ device: "d1" }}
        sources={["cursor"]}
        devices={[]}
        onChange={onChange}
      />,
    );
    await userEvent.selectOptions(screen.getByLabelText("Source"), "cursor");
    expect(onChange).toHaveBeenCalledWith({ device: "d1", source: "cursor" });
  });
  it("offers the four reader sources in order when there is no data", () => {
    render(<FilterBar filters={{}} sources={[]} devices={[]} onChange={() => {}} />);
    const labels = within(screen.getByLabelText("Source"))
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(labels).toEqual(["All sources", "Claude Code", "Codex", "Pi", "OpenCode"]);
  });
  it("offers the reader sources, then other sources from the data and the filter", () => {
    render(
      <FilterBar
        filters={{ source: "zed" }}
        sources={["codex", "cursor"]}
        devices={[]}
        onChange={() => {}}
      />,
    );
    const options = within(screen.getByLabelText("Source"))
      .getAllByRole("option")
      .map((option) => option.getAttribute("value"));
    expect(options).toEqual(["", "claude", "codex", "pi", "opencode", "cursor", "zed"]);
  });
  it("clears filters", async () => {
    const onChange = vi.fn();
    render(
      <FilterBar
        filters={{ source: "cursor" }}
        sources={["cursor"]}
        devices={[]}
        onChange={onChange}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /clear/i }));
    expect(onChange).toHaveBeenCalledWith({});
  });
  it("reflects dates and emits inclusive UTC end dates", async () => {
    const onChange = vi.fn();
    render(
      <FilterBar
        filters={{ from: "2026-06-01T00:00:00.000Z" }}
        sources={[]}
        devices={[]}
        onChange={onChange}
      />,
    );
    expect(screen.getByLabelText("From")).toHaveValue("2026-06-01");
    await userEvent.type(screen.getByLabelText("To"), "2026-06-25");
    expect(onChange).toHaveBeenLastCalledWith({
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-25T23:59:59.999Z",
    });
  });
});
