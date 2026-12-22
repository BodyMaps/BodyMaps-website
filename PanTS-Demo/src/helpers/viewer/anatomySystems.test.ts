import { describe, expect, it } from "vitest";
import { modesFor, systemOf } from "./anatomySystems";

describe("anatomy systems", () => {
	it("puts parts in the system a reader would expect", () => {
		const cases: [string, string][] = [
			["Liver Lesion", "tumour"], ["Liver", "organs"], ["Hepatic Vessel", "veins"], ["Portal and Splenic Vein", "veins"],
			["Pulmonary Vein", "veins"], ["Aorta", "arteries"], ["Left Rib 10", "bones"], ["Costal Cartilages", "bones"],
			["Small Intestine", "gut"], ["Left Lung Upper Lobe", "lungs"], ["Right Iliopsoas", "muscles"], ["Spinal Cord", "other"],
		];
		for (const [name, system] of cases) expect([name, systemOf(name).key]).toEqual([name, system]);
	});

	it("draws surroundings as glass in the tumour view and everything solid in 'all'", () => {
		expect(modesFor("tumour").muscles).toBe("glass");
		expect(modesFor("tumour").tumour).toBe("solid");
		expect(Object.values(modesFor("all")).every((mode) => mode === "solid")).toBe(true);
	});
});
