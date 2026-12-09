import type { Color } from "@cornerstonejs/core/types";
import { IconArrowLeft, IconCheck, IconChevronRight, IconCurrentLocation } from "@tabler/icons-react";
import React, { useState } from "react";
import {
	MiscColorMap, OrganSystems,
	OrganSystemsArray,
	segmentation_categories
} from "../helpers/constants";
import { deepIsEqual } from "../helpers/utils";
import {
	type AllSystems,
	type OrganSystemsAllType,
	type SubSystems,
	type CheckBoxData
} from "../types";
import { track } from "../helpers/analytics";

type ChipBoxProps = {
	labelColorMap: { [key: number]: number[] };
	system: AllSystems;
	setCheckState: React.Dispatch<React.SetStateAction<boolean[]>>;
	checkState: boolean[];
	level: number;
	OrganSystem: OrganSystemsAllType;
	onJumpToOrgan?: (label: number) => void;
};

type Props = {
	labelColorMap: { [key: number]: Color };
	setCheckState: React.Dispatch<React.SetStateAction<boolean[]>>;
	checkState: boolean[];
	sessionId: string | undefined;
	setShowOrganDetails: React.Dispatch<React.SetStateAction<boolean>>;
	showOrganDetails: boolean;
	onJumpToOrgan?: (label: number) => void;
	customOrgans?: CheckBoxData[];
	// The groups to list and what is in them. Defaults to the PanTS organ systems; a CancerVerse case
	// passes its single "Tumors" group (its masks hold tumors only, and only the types the scan has).
	systemList?: AllSystems[];
	systemMap?: OrganSystemsAllType;
	title?: string;
	// Shown instead of the groups when none of them has anything to toggle.
	emptyNote?: string;
};

const getOrganIdx = (organ: string) => {
	return segmentation_categories.indexOf(organ as never);
};

export function systemOrganSlots(system: OrganSystemsAllType, key: AllSystems): number[] {
	const members = system[key] ?? [];
	return members.flatMap((member) => {
		if (typeof member === "string") {
			const index = getOrganIdx(member);
			return index >= 0 ? [index + 1] : [];
		}
		const childKey = Object.keys(member)[0] as AllSystems | undefined;
		return childKey ? systemOrganSlots(member, childKey) : [];
	});
}

export function groupCheckState(slots: number[], checkState: boolean[]): boolean | "mixed" {
	const selected = slots.filter((slot) => checkState[slot]).length;
	return selected === 0 ? false : selected === slots.length ? true : "mixed";
}

type OrganRowProps = {
	id: number;
	label: string;
	color: number[] | Color | undefined;
	checkState: boolean[];
	setCheckState: React.Dispatch<React.SetStateAction<boolean[]>>;
	onJumpToOrgan?: (label: number) => void;
};

/**
 * One organ in the list. Every row has the same shape as a group row, so siblings line up whether or not
 * they have children: a chevron-sized slot, then the colour chip and the jump button. The chip is the
 * checkbox: a coloured frame means the organ is shown, no frame means it is hidden. Only the top-level
 * systems keep a tick box, as their toggle-all.
 */
function OrganRow({ id, label, color, checkState, setCheckState, onJumpToOrgan }: OrganRowProps) {
	const rgb = color ? `rgb(${color[0]}, ${color[1]}, ${color[2]})` : "gray";
	const on = !!checkState[id];
	const toggle = () => {
		track("viewer_toggle_organ");
		setCheckState((prev) => {
			const next = [...prev];
			next[id] = !next[id];
			return next;
		});
	};
	return (
		<div className="vp-organs__row flex items-center gap-2">
			<span aria-hidden="true" className="vp-organs__slot" />
			<button
				type="button"
				role="checkbox"
				aria-checked={on}
				aria-label={label}
				className={`vp-organ-chip text-white text-md rounded-md p-1 cursor-pointer ${on ? "is-on" : ""}`}
				style={{ "--chip-color": rgb } as React.CSSProperties}
				onClick={toggle}
			>
				{label}
			</button>
			{onJumpToOrgan && (
				<button
					type="button"
					className="vp-organs__jump"
					title={`Jump to ${label}`}
					aria-label={`Jump to ${label}`}
					onClick={(e) => {
						e.stopPropagation();
						onJumpToOrgan(id);
					}}
				>
					<IconCurrentLocation size={15} />
				</button>
			)}
		</div>
	);
}

function Checked({
	OrganSystem,
	system,
	labelColorMap,
	checkState,
	setCheckState,
	level = 0,
	onJumpToOrgan,
}: ChipBoxProps) {
	const [collapsed, setCollapsed] = useState(false);
	const groupState = groupCheckState(systemOrganSlots(OrganSystem, system), checkState);
	const partialToggled = groupState === true;
	const chipState = partialToggled ? "is-on" : groupState === "mixed" ? "is-mixed" : "";
	const updateToggle = (toggled: boolean) => {
		if (!OrganSystem[system]) return;
		track("viewer_toggle_organ");
		const slots = systemOrganSlots(OrganSystem, system);
		setCheckState((previous) => {
			const next = [...previous];
			slots.forEach((slot) => { next[slot] = toggled; });
			return deepIsEqual(next, previous) ? previous : next;
		});
	};
  let color = null;
  if (system in MiscColorMap) {
    color = MiscColorMap[system as SubSystems];
    color = `rgb(${color[0]}, ${color[1]}, ${color[2]})`
  }

	if (!OrganSystem[system] || level > 1) return null;
	const listId = `organ-group-${system.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
	return (
		<div className="flex gap-2 flex-col">
			{level === 0 ? (
				// A top-level system: the name opens and closes it, and its tick box shows or hides everything in it.
				<div className="vp-organs__row flex items-center gap-2">
					<button
						type="button"
						className="vp-organs__toggle flex items-center gap-2 cursor-pointer"
						aria-label={system}
						aria-expanded={collapsed}
						aria-controls={listId}
						onClick={() => setCollapsed((prev) => !prev)}
					>
						<IconChevronRight className={`vp-organs__chevron ${collapsed ? "is-open" : ""}`} />
						<span className="text-white text-lg">{system}</span>
					</button>
					<button
						type="button"
						role="checkbox"
						aria-checked={groupState}
						aria-label={`Toggle ${system}`}
						className={`vp-checkbox ml-auto ${partialToggled ? "vp-checkbox--on" : ""}`}
						onClick={() => updateToggle(!partialToggled)}
					>
						{partialToggled && <IconCheck size={13} stroke={3} />}
					</button>
				</div>
			) : (
				// A sub-group (Pancreas, Kidneys): the chevron opens it, and its chip shows or hides all of it, like an
				// organ chip. A full frame means all of it is shown, a faint frame some of it.
				<div className="vp-organs__row flex items-center gap-2">
					<button
						type="button"
						className="vp-organs__toggle flex items-center cursor-pointer"
						aria-label={`${system} organs`}
						aria-expanded={collapsed}
						aria-controls={listId}
						onClick={() => setCollapsed((prev) => !prev)}
					>
						<IconChevronRight className={`vp-organs__chevron ${collapsed ? "is-open" : ""}`} />
					</button>
					<button
						type="button"
						role="checkbox"
						aria-checked={groupState}
						aria-label={system}
						className={`vp-organ-chip text-white text-md rounded-md p-1 cursor-pointer ${chipState}`}
						style={{ "--chip-color": color ?? "gray" } as React.CSSProperties}
						onClick={() => updateToggle(!partialToggled)}
					>
						{system}
					</button>
				</div>
			)}
			<div
				hidden={!collapsed}
				className={`vp-organs__children flex flex-col gap-2 transition-all duration-100 origin-top ${
					!collapsed ? "hidden scale-y-0" : "scale-y-100"
				}`}
				id={listId}
			>
				{OrganSystem[system].map((organ) => {
					if (typeof organ === "string") {
						const id = getOrganIdx(organ) + 1;
						return (
							<OrganRow
								key={organ}
								id={id}
								label={organ.replaceAll("_", " ")}
								color={labelColorMap[id]}
								checkState={checkState}
								setCheckState={setCheckState}
								onJumpToOrgan={onJumpToOrgan}
							/>
						);
					}
					if (typeof organ === "object" && Object.keys(organ).length === 1) {
						const organKey: AllSystems = Object.keys(organ)[0] as AllSystems;
						return (
							<Checked
								key={organKey}
								OrganSystem={organ}
								system={organKey}
								labelColorMap={labelColorMap}
								checkState={checkState}
								setCheckState={setCheckState}
								level={level + 1}
								onJumpToOrgan={onJumpToOrgan}
							/>
						);
					}
					return null;
				})}
			</div>
		</div>
	);
}

function OrganCheckbox({
	setCheckState,
	checkState,
	labelColorMap,
	setShowOrganDetails,
	showOrganDetails,
	onJumpToOrgan,
	customOrgans = [],
	systemList = OrganSystemsArray,
	systemMap = OrganSystems,
	title = "Organs",
	emptyNote,
}: Props) {
	const toggleAll = () => {
		setCheckState((prev) => {
			let newState = [...prev];
			const trueCount = newState.filter((val) => val === true).length;
			if (trueCount > newState.length / 2) {
				newState = newState.map(() => false);
			} else {
				newState = newState.map(() => true);
			}
			return newState;
		});
	};

	// Docked in the viewer's body row (left of the stage), not a fixed overlay.
	// Kept mounted with display toggled so the expand/collapse state survives.
	return (
		<div
			role="region"
			aria-label={title}
			className={`vp-organs flex-col gap-4 w-72 px-4 pb-4 pt-4 ${
				showOrganDetails ? "vp-organs--open" : ""
			}`}
		>
			<div className="flex justify-between items-center w-full">

			<div className="flex gap-2 items-center justify-start">
				<button type="button" className="vp-organs__back" aria-label={`Close ${title.toLowerCase()} panel`} onClick={() => setShowOrganDetails(false)}>
					<IconArrowLeft aria-hidden="true" />
				</button>
			<div className="vp-organs__title">{title}</div>
			</div>
			<button className="vp-btn" onClick={() => toggleAll()}>
				Toggle all
			</button></div>
			<div className="vp-organs__list flex flex-col gap-1 overflow-y-auto">
				{emptyNote && systemList.every((system) => (systemMap[system] ?? []).length === 0) && (
					<div className="text-white text-md opacity-70">{emptyNote}</div>
				)}
				{systemList.map((system: AllSystems, idx) => {
					if (emptyNote && (systemMap[system] ?? []).length === 0) return null;
					return (
						<Checked
							level={0}
							OrganSystem={systemMap}
							key={idx}
							system={system}
							labelColorMap={labelColorMap}
							checkState={checkState}
							setCheckState={setCheckState}
							onJumpToOrgan={onJumpToOrgan}
						/>
					);
				})}
			</div>
			{customOrgans.length > 0 && (
				<div className="flex gap-2 flex-col">
					<div className="text-white text-lg">Custom Classes</div>
					<div className="vp-organs__children flex flex-col gap-2">
						{customOrgans.map((organ) => (
							<OrganRow
								key={organ.id}
								id={organ.id}
								label={organ.label}
								color={labelColorMap[organ.id]}
								checkState={checkState}
								setCheckState={setCheckState}
								onJumpToOrgan={onJumpToOrgan}
							/>
						))}
					</div>
				</div>
			)}
			<div className="w-full"></div>
		</div>
	);
}
export default OrganCheckbox;
