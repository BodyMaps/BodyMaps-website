/**
 * The viewer's Organs panel (OrganCheckbox). Group headers are real
 * disclosure buttons, organs and sub-group chips are real checkboxes, and a
 * system reads as mixed while only some of its organs are shown, including
 * organs that sit in a sub-group (kidney left inside Kidneys inside the
 * Urinary System). Labels are the dataset's own: Title Case systems and
 * organ keys with spaces.
 */
import { describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import OrganCheckbox, { groupCheckState, systemOrganSlots } from "../components/OrganCheckbox";
import { OrganSystems, segmentation_categories } from "../helpers/constants";

vi.mock("../helpers/analytics", () => ({ track: vi.fn() }));
import { track } from "../helpers/analytics";

const SLOTS = segmentation_categories.length + 1;
const slotOf = (organ: string) => segmentation_categories.indexOf(organ as never) + 1;

function Panel({ initial = false, onJump }: { initial?: boolean; onJump?: (label: number) => void }) {
	const [checkState, setCheckState] = useState<boolean[]>(() => Array(SLOTS).fill(initial));
	const [open, setOpen] = useState(true);
	return (
		<OrganCheckbox
			checkState={checkState}
			setCheckState={setCheckState}
			labelColorMap={{}}
			sessionId={undefined}
			showOrganDetails={open}
			setShowOrganDetails={setOpen}
			onJumpToOrgan={onJump}
		/>
	);
}

describe("Organs panel", () => {
	it("records one analytics event for an organ toggle in StrictMode", () => {
		vi.mocked(track).mockClear();
		render(<StrictMode><Panel /></StrictMode>);
		fireEvent.click(screen.getByRole("button", { name: "Digestive System" }));
		fireEvent.click(screen.getByRole("button", { name: "Liver organs" }));
		vi.mocked(track).mockClear();

		fireEvent.click(screen.getByRole("checkbox", { name: "liver" }));

		expect(vi.mocked(track)).toHaveBeenCalledTimes(1);
	});

	it("expands a system from a real disclosure button, and collapsed rows are out of reach", () => {
		render(<Panel />);
		const urinary = screen.getByRole("button", { name: "Urinary System" });
		expect(urinary).toHaveAttribute("aria-expanded", "false");
		// Collapsed: its organs are hidden, so not in the tab order or the tree.
		expect(screen.queryByRole("checkbox", { name: "bladder" })).toBeNull();

		fireEvent.click(urinary);

		expect(urinary).toHaveAttribute("aria-expanded", "true");
		const list = document.getElementById(urinary.getAttribute("aria-controls")!);
		expect(list).not.toBeNull();
		expect(within(list!).getByRole("checkbox", { name: "bladder" })).toBeInTheDocument();
	});

	it("shows a system as mixed while only a sub-group organ is on", () => {
		render(<Panel initial={false} />);
		fireEvent.click(screen.getByRole("button", { name: "Urinary System" }));
		fireEvent.click(screen.getByRole("button", { name: "Kidneys organs" }));

		const system = screen.getByRole("checkbox", { name: "Toggle Urinary System" });
		const kidneys = screen.getByRole("checkbox", { name: "Kidneys" });
		expect(system).toHaveAttribute("aria-checked", "false");

		const kidneyLeft = screen.getByRole("checkbox", { name: "kidney left" });
		expect(kidneyLeft.tagName).toBe("BUTTON");
		fireEvent.click(kidneyLeft);

		expect(kidneyLeft).toHaveAttribute("aria-checked", "true");
		expect(kidneys).toHaveAttribute("aria-checked", "mixed");
		expect(system).toHaveAttribute("aria-checked", "mixed");
	});

	it("turns every nested organ on from a mixed system checkbox, then off again", () => {
		render(<Panel initial={false} />);
		fireEvent.click(screen.getByRole("button", { name: "Urinary System" }));
		fireEvent.click(screen.getByRole("button", { name: "Kidneys organs" }));
		fireEvent.click(screen.getByRole("checkbox", { name: "kidney left" }));
		const system = screen.getByRole("checkbox", { name: "Toggle Urinary System" });

		fireEvent.click(system);

		expect(system).toHaveAttribute("aria-checked", "true");
		for (const name of ["kidney left", "kidney right", "kidney lesion", "bladder"]) {
			expect(screen.getByRole("checkbox", { name })).toHaveAttribute("aria-checked", "true");
		}

		fireEvent.click(system);

		expect(system).toHaveAttribute("aria-checked", "false");
		expect(screen.getByRole("checkbox", { name: "kidney right" })).toHaveAttribute("aria-checked", "false");
	});

	it("keeps each organ's jump button reachable next to its checkbox", () => {
		const onJump = vi.fn();
		render(<Panel initial={true} onJump={onJump} />);
		fireEvent.click(screen.getByRole("button", { name: "Lymphatic System" }));

		const jump = screen.getByRole("button", { name: "Jump to spleen" });
		fireEvent.click(jump);

		expect(onJump).toHaveBeenCalledWith(slotOf("spleen"));
		// Row and jump button share the row wrapper that reveals the button on
		// hover or keyboard focus (see .vp-organs__row in VisualizationPage.css).
		const row = screen.getByRole("checkbox", { name: "spleen" }).closest(".vp-organs__row");
		expect(row).toContainElement(jump);
	});

	it("names systems in Title Case and organs by their key with spaces", () => {
		render(<Panel />);
		fireEvent.click(screen.getByRole("button", { name: "Digestive System" }));
		expect(screen.getByRole("checkbox", { name: "Toggle Digestive System" })).toBeInTheDocument();
		expect(screen.getByRole("checkbox", { name: "common bile duct" })).toBeInTheDocument();
		expect(screen.getByRole("checkbox", { name: "cbd stent" })).toBeInTheDocument();
	});

	it("closes from a labelled back button", () => {
		render(<Panel />);
		const region = screen.getByRole("region", { name: "Organs" });
		fireEvent.click(screen.getByRole("button", { name: "Close organs panel" }));
		expect(region).not.toHaveClass("vp-organs--open");
	});

	it("titles and closes a Tumors panel by its own title", () => {
		render(
			<OrganCheckbox
				checkState={Array(SLOTS).fill(true)}
				setCheckState={() => {}}
				labelColorMap={{}}
				sessionId={undefined}
				showOrganDetails
				setShowOrganDetails={() => {}}
				systemList={["Tumors"]}
				systemMap={{ Tumors: ["liver_lesion"] }}
				title="Tumors"
			/>,
		);
		expect(screen.getByRole("region", { name: "Tumors" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Close tumors panel" })).toBeInTheDocument();
		expect(screen.queryByRole("region", { name: "Organs" })).toBeNull();
	});
});

describe("groupCheckState / systemOrganSlots", () => {
	it("counts sub-group organs as part of their system", () => {
		const slots = systemOrganSlots(OrganSystems, "Urinary System");
		expect(slots).toEqual(expect.arrayContaining([
			slotOf("kidney_left"), slotOf("kidney_right"), slotOf("kidney_lesion"), slotOf("bladder"),
		]));
	});

	it("is checked, unchecked or mixed", () => {
		const state = Array(SLOTS).fill(false);
		const slots = [slotOf("kidney_left"), slotOf("bladder")];
		expect(groupCheckState(slots, state)).toBe(false);
		state[slotOf("kidney_left")] = true;
		expect(groupCheckState(slots, state)).toBe("mixed");
		state[slotOf("bladder")] = true;
		expect(groupCheckState(slots, state)).toBe(true);
	});

	it("lists the Digestive System in anatomical order, with the liver lesion under the liver", () => {
		const top = OrganSystems["Digestive System"].map((e) => (typeof e === "string" ? e : Object.keys(e)[0]));
		expect(top).toEqual([
			"stomach", "duodenum", "intestine", "Colon",
			"Liver", "gall_bladder", "common_bile_duct", "cbd_stent",
			"Pancreas",
		]);
		const liver = OrganSystems["Digestive System"].find((e) => typeof e !== "string" && "Liver" in e);
		expect(liver).toEqual({ Liver: ["liver", "liver_lesion"] });
	});

	it("gives every row the same shape, and keeps tick boxes only on the top-level systems", () => {
		render(<Panel initial />);
		fireEvent.click(screen.getByRole("button", { name: "Digestive System" }));
		fireEvent.click(screen.getByRole("button", { name: "Pancreas organs" }));
		const list = document.getElementById("organ-group-digestive-system")!;
		const rows = [...list.querySelectorAll<HTMLElement>(":scope > .vp-organs__row, :scope > div > .vp-organs__row")];
		// duodenum (a single organ) and Pancreas (a group) are siblings: same parent list, same row shape.
		const duodenum = screen.getByRole("checkbox", { name: "duodenum" }).closest(".vp-organs__row")!;
		const pancreas = screen.getByRole("checkbox", { name: "Pancreas" }).closest(".vp-organs__row")!;
		expect(rows).toContain(duodenum);
		expect(rows).toContain(pancreas);
		for (const row of [duodenum, pancreas]) {
			expect(row.firstElementChild?.matches(".vp-organs__slot, button[aria-expanded]")).toBe(true);
		}
		// No tick box on any organ or sub-group row: the chip's coloured frame shows what is on.
		expect(list.querySelector(".vp-checkbox")).toBeNull();
		const chip = screen.getByRole("checkbox", { name: "duodenum" });
		expect(chip).toHaveClass("vp-organ-chip", "is-on");
		fireEvent.click(chip);
		expect(chip).toHaveAttribute("aria-checked", "false");
		expect(chip).not.toHaveClass("is-on");
		// The system keeps its toggle-all tick box.
		expect(screen.getByRole("checkbox", { name: "Toggle Digestive System" })).toHaveClass("vp-checkbox");
		// The Pancreas chip toggles the whole group and shows a faint frame while only some parts are on.
		const pancreasChip = screen.getByRole("checkbox", { name: "Pancreas" });
		fireEvent.click(screen.getByRole("checkbox", { name: "pancreas head" }));
		expect(pancreasChip).toHaveAttribute("aria-checked", "mixed");
		expect(pancreasChip).toHaveClass("is-mixed");
		fireEvent.click(pancreasChip);
		expect(pancreasChip).toHaveAttribute("aria-checked", "true");
		expect(screen.getByRole("checkbox", { name: "pancreas head" })).toHaveAttribute("aria-checked", "true");
		// The pancreas parts are one step in, inside the group's own list.
		const parts = document.getElementById("organ-group-pancreas")!;
		expect(parts).toHaveClass("vp-organs__children");
		expect(within(parts).getByRole("checkbox", { name: "pancreas head" })).toBeInTheDocument();
	});

});

