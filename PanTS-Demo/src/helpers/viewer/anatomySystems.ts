/** Body systems for the focus 3D view: one colour family each, so neighbours read as "what kind of thing". */
export type SystemKey = "tumour" | "bones" | "arteries" | "veins" | "gut" | "organs" | "lungs" | "muscles" | "other";
export type DrawMode = "solid" | "glass" | "off";
export type ViewName = "tumour" | "organs" | "all";

// Order matters: the first pattern that matches a part's name wins.
export const SYSTEMS: { key: SystemKey; label: string; color: string; match: RegExp }[] = [
	{ key: "tumour", label: "Tumour", color: "#f4ff3d", match: /lesion|tumou?r/i },
	{ key: "bones", label: "Bones", color: "#e8dfc8", match: /vertebra|\brib\b|sternum|clavicle|scapula|humerus|femur|hip|sacrum|skull|mandible|maxilla|disc|cartilage|incisor|molar|canine|crown|bridge|implant/i },
	{ key: "veins", label: "Veins", color: "#4d8dff", match: /vein|cava|postcava|hepatic vessel/i },
	{ key: "arteries", label: "Arteries & heart", color: "#ff4d5e", match: /aorta|artery|trunk|heart|atri|ventricle/i },
	{ key: "gut", label: "Stomach & bowel", color: "#f2a08a", match: /stomach|colon|duodenum|intestine|esophagus|rectum|bowel/i },
	{ key: "organs", label: "Organs", color: "#b06a4f", match: /liver|spleen|pancreas|kidney|gall|adrenal|bladder|prostate|thyroid|uterus/i },
	{ key: "lungs", label: "Lungs & airway", color: "#8fd4e6", match: /lung|trachea|bronch|airway/i },
	{ key: "muscles", label: "Muscles", color: "#c9606a", match: /muscle|iliopsoas|gluteus/i },
	{ key: "other", label: "Everything else", color: "#b79be8", match: /./ },
];

export const systemOf = (name: string) => SYSTEMS.find((system) => system.match.test(name)) ?? SYSTEMS[SYSTEMS.length - 1];

/** What each view draws as faint surroundings; everything else stays solid. */
export const VIEW_GLASS: Record<ViewName, SystemKey[]> = {
	tumour: ["lungs", "muscles", "gut", "bones"],
	organs: ["lungs", "muscles", "bones"],
	all: [],
};

export const modesFor = (view: ViewName) =>
	Object.fromEntries(SYSTEMS.map(({ key }) => [key, VIEW_GLASS[view].includes(key) ? "glass" : "solid"])) as Record<SystemKey, DrawMode>;
