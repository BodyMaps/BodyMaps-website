import { describe, expect, it } from "vitest";
import { isBone, partLooks } from "./anatomySystems";

const parts = ["Liver Lesion", "Liver", "Spleen", "Aorta", "Portal and Splenic Vein", "Left Rib 10", "Left Atrium"]
	.map((name, id) => ({ id, name }));
const looksByName = (view: Parameters<typeof partLooks>[0], list = parts) => {
	const looks = partLooks(view, list);
	return Object.fromEntries(list.map(({ id, name }) => [name, looks[id] ?? "solid"]));
};

describe("3D focus views", () => {
	it("knows which parts are bone", () => {
		expect(["Left Rib 10", "Vertebra L1", "Sternum", "Right Hip", "Costal Cartilages"].every(isBone)).toBe(true);
		expect(["Liver", "Brachiocephalic Trunk", "Right Hippocampus"].some(isBone)).toBe(false);
	});

	it("leaves every structure as it is in All", () => {
		expect(partLooks("all", parts)).toEqual({});
	});

	it("leaves out a whole that is also drawn as its pieces", () => {
		const list = ["Kidney", "Left Kidney", "Right Kidney", "Left Lung", "Left Lung Upper Lobe", "Left Lung Lower Lobe",
			"Vertebrae", "Vertebra L1", "Vertebra L2", "Liver"].map((name, id) => ({ id, name }));
		const hidden = Object.entries(partLooks("all", list)).filter(([, look]) => look === "hidden").map(([id]) => list[+id].name);
		expect(hidden).toEqual(["Kidney", "Left Lung", "Vertebrae"]);
	});

	it("shows the tumour, a shell of its organ and the major vessels in Tumour", () => {
		expect(looksByName("tumour")).toEqual({
			"Liver Lesion": "solid", Liver: "shell", Spleen: "hidden", Aorta: "solid",
			"Portal and Splenic Vein": "solid", "Left Rib 10": "hidden", "Left Atrium": "hidden",
		});
	});

	it("hides bones and the rest in Organs, which is also what Tumour shows without a tumour", () => {
		expect(looksByName("organs").Spleen).toBe("solid");
		expect(looksByName("organs")["Left Rib 10"]).toBe("hidden");
		expect(looksByName("tumour", parts.slice(1))).toEqual(looksByName("organs", parts.slice(1)));
	});
});
