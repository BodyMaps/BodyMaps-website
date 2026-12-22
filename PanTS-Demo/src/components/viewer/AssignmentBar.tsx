import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../../contexts/authContext";
import {
	type Assignment,
	type CaseStatus,
	type Review,
	assessments,
	flagReasons,
	assignmentsFor,
	fetchMine,
	isLibraryAssignment,
	markCase,
	memberProjects,
	nextTodo,
	statusOf,
} from "../../helpers/assignments";
import { caseIdToNumber } from "../../helpers/caseNumbering";
import { parseProjectCaseId, projectCaseId, projectCode } from "../../helpers/projectScans";
import "./AssignmentBar.css";

// A slim strip above the viewer for an annotator whose assignment includes this case: what to annotate, how far along
// they are, and one click to mark the case and go to the next one. It shows nothing for anyone else, and nothing when
// the case is not in any of their assignments, so it never changes the viewer for ordinary visitors.

/** What /case/<...> takes for case `k` of an assignment: the library number, or the project's own scan id. */
const hrefFor = (a: Assignment, k: number) => (isLibraryAssignment(a) ? String(k) : projectCaseId(a.project_id!, k));

const STATUS_TEXT: Record<CaseStatus, string> = { todo: "Not marked yet", done: "Marked done", flagged: "Flagged for a second look" };

export default function AssignmentBar({ caseId, saveBlock }: { caseId: string; saveBlock?: string }) {
	const { user, isAuthenticated } = useAuth();
	const eligible = isAuthenticated && !!user && memberProjects(user).length > 0;
	const [list, setList] = useState<Assignment[] | null>(null);
	// A project's scan is PRJ_<project code>_<number>; the number counts that project's own cases.
	const project = parseProjectCaseId(caseId);
	const n = project ? project.number : caseIdToNumber(caseId);

	useEffect(() => {
		if (!eligible) return;
		let cancelled = false;
		void fetchMine().then((res) => {
			if (!cancelled && res.ok) setList(res.data.assignments);
		});
		return () => { cancelled = true; };
	}, [eligible, user?.id]);

	// Only assignments of the project this case belongs to are numbered like it: the shared library for a library case,
	// that one project for a project case. Another project counts its own cases from 1.
	const matches = useMemo(() => {
		if (!list || n === null) return [];
		const same = project
			? list.filter((a) => !isLibraryAssignment(a) && projectCode(a.project_id!) === project.code)
			: list.filter(isLibraryAssignment);
		return assignmentsFor(same, n);
	}, [list, n, project?.code]); // eslint-disable-line react-hooks/exhaustive-deps
	if (!eligible || n === null || matches.length === 0 || !list) return null;
	// Keyed by case so a new case starts clean: no old error, no old "all done" message.
	return <Strip key={caseId} saveBlock={saveBlock} n={n} matches={matches} setList={setList} />;
}

function Strip({ n, matches, setList, saveBlock }: { saveBlock?: string; n: number; matches: Assignment[]; setList: React.Dispatch<React.SetStateAction<Assignment[] | null>> }) {
	const navigate = useNavigate();
	const [picked, setPicked] = useState<string | null>(null);
	const [draft, setDraft] = useState<Review | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [finished, setFinished] = useState<string | null>(null);
	const alive = useRef(true);
	// A ref as well as the busy state: two clicks inside one frame must still save once.
	const inFlight = useRef(false);

	useEffect(() => {
		alive.current = true;
		return () => { alive.current = false; };
	}, []);

	const current = matches.find((a) => a.id === picked) ?? matches[0];
	const status = statusOf(current, n);
	const review = draft ?? current.reviews?.[n] ?? {};
	const blocked = busy || Boolean(saveBlock);

	const apply = async (next: CaseStatus, advance: boolean) => {
		if (inFlight.current || (advance && saveBlock)) return;
		inFlight.current = true;
		setBusy(true);
		setError(null);
		const result = current.tumor_review && advance ? review : undefined;
		const res = await markCase(current.id, n, next, result);
		inFlight.current = false;
		if (!alive.current) return;
		setBusy(false);
		if (!res.ok) {
			setError(res.status === 401 ? "You are signed out. Sign in again to save." : "Couldn't save that. Try again.");
			return;
		}
		const updated: Assignment = { ...res.data, marks: { ...(current.marks ?? {}) } };
		if (next === "todo") delete updated.marks![String(n)];
		else updated.marks![String(n)] = next;
		if (current.tumor_review) {
			updated.reviews = { ...current.reviews };
			if (result) updated.reviews[n] = result;
			else delete updated.reviews[n];
			setDraft(null);
		}
		setList((all) => (all ? all.map((a) => (a.id === updated.id ? updated : a)) : all));
		if (!advance) return;
		const target = nextTodo(updated, n);
		if (target === null) setFinished(`All ${updated.total} cases in "${updated.task}" are marked. Nice work.`);
		else navigate(`/case/${hrefFor(updated, target)}`);
	};

	const skipTo = nextTodo(current, n);

	return (
		<div className="asg-bar" role="region" aria-label="Assignment" data-testid="assignment-bar">
			<div className="asg-bar-info">
				{matches.length > 1 ? (
					<select aria-label="Assignment" value={current.id} disabled={busy} onChange={(e) => {
							setPicked(e.target.value);
							setDraft(null);
							setFinished(null);
							setError(null);
						}}>
						{matches.map((a) => <option key={a.id} value={a.id}>{a.task}</option>)}
					</select>
				) : (
					<strong className="asg-bar-task">{current.task}</strong>
				)}
				<span className="asg-bar-meta">
					Case {n} · your cases {current.start} to {current.end} · {current.done} of {current.total} done
				</span>
				<span className={`asg-bar-status asg-bar-status--${status}`} data-testid="assignment-status">{STATUS_TEXT[status]}</span>
			</div>
			<div className="asg-bar-actions">
				{finished ? (
					<span className="asg-bar-finished" role="status">{finished}</span>
				) : (
					<>
						{current.tumor_review ? (
							<>
								<div className="asg-findings" role="group" aria-label="Tumor assessment">
									{(Object.keys(assessments) as Array<keyof typeof assessments>).map((key) => (
										<label key={key}>
											<input type="radio" name="tumor-assessment" checked={review.assessment === key}
												disabled={busy} onChange={() => setDraft({ assessment: key })} />
											{assessments[key]}
										</label>
									))}
								</div>
								<select aria-label="Flag reason" disabled={busy} value={review.flag_reason ?? ""}
									onChange={(e) => setDraft({ flag_reason: (e.target.value || null) as Review["flag_reason"] })}>
									<option value="">Flag reason…</option>
									{Object.entries(flagReasons).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
								</select>
								<button type="button" className="asg-bar-btn asg-bar-btn--primary"
									disabled={blocked || (!review.assessment && !review.flag_reason)}
									onClick={() => void apply(review.flag_reason ? "flagged" : "done", true)}>
									{busy ? "Saving…" : review.flag_reason ? "Flag & next" : "Save & next"}
								</button>
							</>
						) : (
							<>
								<button type="button" className="asg-bar-btn asg-bar-btn--primary" disabled={blocked} onClick={() => void apply("done", true)}>
									{busy ? "Saving…" : "Done, next case"}
								</button>
								<button type="button" className="asg-bar-btn" disabled={blocked} onClick={() => void apply("flagged", true)}>Flag, next case</button>
							</>
						)}
						{status !== "todo" && (
							<button type="button" className="asg-bar-btn" disabled={busy} onClick={() => void apply("todo", false)}>Mark as not done</button>
						)}
						{skipTo !== null && skipTo !== n && (
							<Link className="asg-bar-btn" to={`/case/${hrefFor(current, skipTo)}`}>Skip to case {skipTo}</Link>
						)}
					</>
				)}
				<Link className="asg-bar-link" to="/assignments">All my cases</Link>
			</div>
			{saveBlock && <p className="asg-bar-error" role="status">{saveBlock}</p>}
			{error && <p className="asg-bar-error" role="alert">{error}</p>}
		</div>
	);
}
