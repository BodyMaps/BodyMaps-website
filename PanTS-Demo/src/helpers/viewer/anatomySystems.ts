/** All / Organs / Tumour for the 3D pane: which structures the standard mesh viewer draws, and how strongly. */
export type ViewName = "all" | "organs" | "tumour";
export type Look = "solid" | "shell" | "hidden";

/** The focus views are opt-in: add ?view3d=new to a case address. */
export function isFocusViewAsked(): boolean {
	return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view3d") === "new";
}

/** The options under Meshes in the 3D pane's bottom bar, in the order they appear. */
export const FOCUS_VIEWS: { key: ViewName; label: string }[] = [
	{ key: "all", label: "All" },
	{ key: "organs", label: "Organs" },
	{ key: "tumour", label: "Tumour" },
];

/** Bones, and the cartilage and discs that join them, share one ivory, the default bone colour of 3D Slicer, so the skeleton reads as one thing. */
export const BONE_COLOR: [number, number, number, number] = [241, 214, 145, 255];
const BONE = /vertebra|\brib\b|sternum|clavicle|scapula|humerus|femur|\bhip\b|sacrum|skull|mandible|maxilla|costal cartilage|intervertebral disc/i;
export const isBone = (name: string) => BONE.test(name);

const TUMOUR = /\b(lesion|tumou?r)\b/i;
const ORGAN = /liver|spleen|pancreas|kidney|gall|adrenal|bladder|prostate|thyroid|uterus|stomach|colon|duodenum|intestine|esophagus|rectum/i;
const MAJOR_VESSEL = /aorta|cava|portal|splenic|hepatic vessel|renal (artery|vein)/i;

/**
 * Looks by part id; a part that is not listed is solid. Tumour shows the tumour, the organ it sits in as a
 * see-through shell, and the major vessels, the way surgical planning figures draw it.
 */
export function partLooks(view: ViewName, parts: { id: number; name: string }[]): Record<number, Look> {
	const looks: Record<number, Look> = {};
	if (view === "all") return looks;
	// "Liver Lesion" sits in "Liver", "Pancreatic Tumor" in "Pancreas": the first five letters are enough.
	const hosts = parts.filter((part) => TUMOUR.test(part.name)).map((part) => part.name.slice(0, 5).toLowerCase());
	// A scan without a tumour has nothing to focus on, so Tumour shows the organs.
	const wanted: ViewName = view === "tumour" && !hosts.length ? "organs" : view;
	for (const { id, name } of parts) {
		const tumour = TUMOUR.test(name);
		if (wanted === "organs") {
			looks[id] = tumour || ORGAN.test(name) || MAJOR_VESSEL.test(name) ? "solid" : "hidden";
		} else {
			const host = ORGAN.test(name) && hosts.some((start) => name.toLowerCase().includes(start));
			looks[id] = tumour || MAJOR_VESSEL.test(name) ? "solid" : host ? "shell" : "hidden";
		}
	}
	return looks;
}
