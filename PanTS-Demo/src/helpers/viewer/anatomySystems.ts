/** Body systems for the focus 3D view. Parts keep the colours the rest of the viewer gives them. */
export type SystemKey = "tumour" | "bones" | "arteries" | "veins" | "gut" | "organs" | "lungs" | "muscles" | "other";
export type DrawMode = "solid" | "glass" | "off";
export type ViewName = "tumour" | "organs" | "all";

// Order matters: the first pattern that matches a part's name wins.
export const SYSTEMS: { key: SystemKey; label: string; match: RegExp }[] = [
	{ key: "tumour", label: "Tumour", match: /lesion|tumou?r/i },
	{ key: "bones", label: "Bones", match: /vertebra|\brib\b|sternum|clavicle|scapula|humerus|femur|hip|sacrum|skull|mandible|maxilla|disc|cartilage|incisor|molar|canine|crown|bridge|implant/i },
	{ key: "veins", label: "Veins", match: /vein|cava|postcava|hepatic vessel/i },
	{ key: "arteries", label: "Arteries & heart", match: /aorta|artery|trunk|heart|atri|ventricle/i },
	{ key: "gut", label: "Stomach & bowel", match: /stomach|colon|duodenum|intestine|esophagus|rectum|bowel/i },
	{ key: "organs", label: "Organs", match: /liver|spleen|pancreas|kidney|gall|adrenal|bladder|prostate|thyroid|uterus/i },
	{ key: "lungs", label: "Lungs & airway", match: /lung|trachea|bronch|airway/i },
	{ key: "muscles", label: "Muscles", match: /muscle|iliopsoas|gluteus/i },
	{ key: "other", label: "Everything else", match: /./ },
];

export const systemOf = (name: string) => SYSTEMS.find((system) => system.match.test(name)) ?? SYSTEMS[SYSTEMS.length - 1];

/** What each view draws see-through; everything else stays solid. */
export const VIEW_GLASS: Record<ViewName, SystemKey[]> = {
	tumour: ["organs", "lungs", "muscles", "gut", "bones", "other"],
	organs: ["lungs", "muscles", "bones"],
	all: [],
};

export const modesFor = (view: ViewName) =>
	Object.fromEntries(SYSTEMS.map(({ key }) => [key, VIEW_GLASS[view].includes(key) ? "glass" : "solid"])) as Record<SystemKey, DrawMode>;

/** The focus view is opt-in: add ?view3d=new to a case address. */
export function isFocusViewAsked(): boolean {
	return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view3d") === "new";
}

/** The options under Meshes in the 3D pane's bottom bar, in the order they appear. */
export const FOCUS_VIEWS: { key: ViewName; label: string }[] = [
	{ key: "all", label: "All" },
	{ key: "organs", label: "Organs" },
	{ key: "tumour", label: "Tumour" },
];
