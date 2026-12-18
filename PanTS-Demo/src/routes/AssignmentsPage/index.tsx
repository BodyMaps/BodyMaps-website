import { lazy, Suspense, useMemo, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import AssignmentCaseCard from "../../components/AssignmentCaseCard";
import { useAuth } from "../../contexts/authContext";
import { type Assignment, type CaseStatus, dueLabel, dueState, isLibraryAssignment, memberProjects, nextTodo, ownedProjects, rangeLabel, statusOf } from "../../helpers/assignments";
import { projectCaseId } from "../../helpers/projectScans";
import { useMyAssignments } from "../../helpers/useMyAssignments";
import home from "../Homepage/Homepage.module.css";
import ManagePanel from "./ManagePanel";
import "./AssignmentsPage.css";

const ProjectsPanel = lazy(() => import("./ProjectsPanel"));

// The annotator's own list of cases, laid out like the Dataset page: a card per case with its state written under it,
// and filters for pending, complete and flagged cases. Reached from the Assignments tab in the side menu.
// Project owners also get a Manage view here (hand out cases, everyone's progress, who the collaborators are), for each
// project they own; it is shown only to them, and the server checks the role on every call.

type Filter = "all" | CaseStatus;
const PAGE = 24;
const FILTERS: { value: Filter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "todo", label: "Pending" },
	{ value: "done", label: "Complete" },
	{ value: "flagged", label: "Flagged" },
];

type Row = { a: Assignment; n: number; status: CaseStatus };

export default function AssignmentsPage() {
	const { user, loading, isAuthenticated } = useAuth();
	const owned = useMemo(() => ownedProjects(user), [user]);
	const isManager = owned.length > 0;
	const eligible = memberProjects(user).length > 0;
	const isAdmin = user?.roles?.includes("admin") ?? false;
	const [params, setParams] = useSearchParams();
	const requestedView = params.get("view");
	const showProjects = isAdmin && (requestedView === "projects" || !eligible);
	const showManage = isManager && !showProjects && requestedView !== "mine";
	const showMine = eligible && !showManage && !showProjects;
	const selectView = (view: "manage" | "mine" | "projects") => setParams((previous) => {
		const next = new URLSearchParams(previous);
		if (view === "manage") next.delete("view");
		else next.set("view", view);
		return next;
	});
	const [projectId, setProjectId] = useState<string | null>(null);
	const project = owned.find((p) => p.id === projectId) ?? owned[0];
	const { assignments, error, reload } = useMyAssignments(eligible);
	// Until they choose, show what is left to do: finished cases would otherwise fill the top of the list.
	const [picked, setPicked] = useState<Filter | null>(null);
	const [which, setWhich] = useState("all");
	const [shown, setShown] = useState(PAGE);

	const chosen = useMemo(() => (assignments ?? []).filter((a) => which === "all" || a.id === which), [assignments, which]);
	const counts = useMemo(() => chosen.reduce((c, a) => ({ todo: c.todo + a.todo, done: c.done + a.done, flagged: c.flagged + a.flagged }), { todo: 0, done: 0, flagged: 0 }), [chosen]);
	const total = counts.todo + counts.done + counts.flagged;
	const filter: Filter = picked ?? (counts.todo > 0 ? "todo" : "all");

	// Only the cards on screen are built: an assignment can hold tens of thousands of cases.
	const rows = useMemo(() => {
		const out: Row[] = [];
		const heads = chosen.map((a) => ({ a, at: a.start }));
		while (out.length <= shown) {
			let best: { a: Assignment; at: number } | null = null;
			for (const h of heads) if (h.at <= h.a.end && (best === null || h.at < best.at)) best = h;
			if (!best) break;
			const n = best.at++;
			const status = statusOf(best.a, n);
			if (filter === "all" || filter === status) out.push({ a: best.a, n, status });
		}
		return out;
	}, [chosen, filter, shown]);
	const more = rows.length > shown;
	const visible = rows.slice(0, shown);

	if (!loading && !isAuthenticated) return <Navigate to="/" replace />;
	if (!loading && !eligible && !isAdmin) return <Navigate to="/dashboard" replace />;

	const pick = (value: Filter) => { setPicked(value); setShown(PAGE); };
	const pickAssignment = (value: string) => { setWhich(value); setShown(PAGE); };
	const resume = chosen.map((a) => ({ a, n: nextTodo(a) })).find((x) => x.n !== null);
	const dueSoonest = chosen.filter((a) => a.todo > 0 && a.due_at).sort((x, y) => Date.parse(x.due_at!) - Date.parse(y.due_at!))[0];

	return (
		<div className={home.page}>
			<main className={home.main} aria-labelledby="assignments-title" data-testid="assignments-page">
				<div className={home.heading}>
					<span className={home.eyebrow}>{showManage || showProjects ? "Manage" : "Annotate"}</span>
					<h1 id="assignments-title">Assignments</h1>
					<p>{showManage ? "Hand out cases, follow everyone's progress and choose who annotates." : showProjects ? "Create projects and manage their owners and training permissions." : "The cases handed to you. Open one, annotate it, then mark it done or flag it."}</p>
				</div>

				{(isManager || isAdmin) && (
					<div className="asg-views" role="group" aria-label="Assignments view">
						{isManager && <button type="button" className={`asg-pill ${showManage ? "asg-pill--on" : ""}`} aria-pressed={showManage} onClick={() => selectView("manage")}>Manage</button>}
						{eligible && (
							<button type="button" className={`asg-pill ${showMine ? "asg-pill--on" : ""}`} aria-pressed={showMine} onClick={() => selectView("mine")}>
								My cases{assignments && assignments.length > 0 ? <span className="asg-pill-count">{assignments.reduce((n, a) => n + a.todo, 0)}</span> : null}
							</button>
						)}
						{isAdmin && <button type="button" className={`asg-pill ${showProjects ? "asg-pill--on" : ""}`} aria-pressed={showProjects} onClick={() => selectView("projects")}>Projects</button>}
					</div>
				)}

				{showProjects && (
					<Suspense fallback={<p className="asg-page-note" role="status">Loading projects…</p>}>
						<ProjectsPanel />
					</Suspense>
				)}

				{showManage && owned.length > 1 && (
					<label className="asg-project-pick">
						<span>Project</span>
						<select className="asg-input" value={project?.id ?? ""} onChange={(e) => setProjectId(e.target.value)} data-testid="project-select">
							{owned.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
						</select>
					</label>
				)}
				{showManage && project && <ManagePanel key={project.id} project={project} />}

				{showMine && error && <p className={home.error} role="alert">{error} <button type="button" className="asg-link-btn" onClick={reload}>Try again</button></p>}
				{showMine && assignments === null && !error && <p className="asg-page-note">Loading…</p>}

				{showMine && assignments !== null && assignments.length === 0 && (
					<div className="asg-empty" data-testid="no-assignments">
						<h2>Nothing assigned to you yet</h2>
						<p>When cases are handed to you, they appear here and you will see a notice when you open the website.</p>
					</div>
				)}

				{showMine && assignments !== null && assignments.length > 0 && (
					<>
						<section className="asg-summary-card" aria-label="Progress">
							<div className="asg-summary-top">
								<div>
									<strong data-testid="summary">{counts.done} of {total} complete</strong>
									<span className="asg-summary-sub">
										{counts.todo} pending{counts.flagged ? `, ${counts.flagged} flagged` : ""}
										{dueSoonest && dueLabel(dueSoonest.due_at) ? <span className={`asg-due asg-due--${dueState(dueSoonest.due_at)}`}>{dueState(dueSoonest.due_at) === "overdue" ? "Overdue, was due" : "Next due"} {dueLabel(dueSoonest.due_at)}</span> : null}
									</span>
								</div>
								{resume ? (
									<Link className="asg-primary" to={`/case/${isLibraryAssignment(resume.a) ? resume.n : projectCaseId(resume.a.project_id!, resume.n!)}`}>
										{counts.done + counts.flagged === 0 ? "Start" : "Continue"} with case {resume.n}
									</Link>
								) : <span className="asg-finished" role="status">Everything is marked. Nice work.</span>}
							</div>
							<div className="asg-bar-track" role="progressbar" aria-label="Overall progress" aria-valuemin={0} aria-valuemax={total} aria-valuenow={counts.done}>
								<div className="asg-bar-done" style={{ width: `${total ? (100 * counts.done) / total : 0}%` }} />
								<div className="asg-bar-flag" style={{ width: `${total ? (100 * counts.flagged) / total : 0}%` }} />
							</div>
						</section>

						<div className="asg-toolbar">
							<div className="asg-filters" role="group" aria-label="Show cases">
								{FILTERS.map((f) => (
									<button key={f.value} type="button" className={`asg-pill ${filter === f.value ? "asg-pill--on" : ""}`} aria-pressed={filter === f.value} onClick={() => pick(f.value)}>
										{f.label} <span className="asg-pill-count">{f.value === "all" ? total : counts[f.value]}</span>
									</button>
								))}
							</div>
							{assignments.length > 1 && (
								<label className="asg-which">
									<span>Assignment</span>
									<select value={which} onChange={(e) => pickAssignment(e.target.value)}>
										<option value="all">All assignments</option>
										{assignments.map((a) => <option key={a.id} value={a.id}>{a.task}, cases {rangeLabel(a)}</option>)}
									</select>
								</label>
							)}
						</div>

						{chosen.length === 1 && (
							<section className="asg-task-card" data-testid="task-line" aria-label="What to annotate">
								<div className="asg-task-main">
									<span className="asg-task-label">What to annotate</span>
									<h2>{chosen[0].task}</h2>
								</div>
								<span className="asg-task-range">Cases {rangeLabel(chosen[0])}</span>
								{chosen[0].note && <p className="asg-task-note">{chosen[0].note}</p>}
							</section>
						)}

						{visible.length === 0 ? (
							<p className="asg-page-note" data-testid="no-matches">
								{filter === "todo" ? "No pending cases. Everything is marked." : filter === "done" ? "No cases are complete yet." : filter === "flagged" ? "No cases are flagged." : "No cases."}
							</p>
						) : (
							<ul className="asg-grid" aria-label="Cases">
								{visible.map(({ a, n, status }) => (
									<li key={`${a.id}-${n}`}>
										<AssignmentCaseCard number={n} status={status} task={assignments.length > 1 && which === "all" ? a.task : undefined} next={status === "todo" && resume?.a.id === a.id && resume.n === n} projectCaseId={isLibraryAssignment(a) ? undefined : projectCaseId(a.project_id!, n)} />
									</li>
								))}
							</ul>
						)}
						{more && (
							<div className="asg-more">
								<button type="button" className="asg-secondary" onClick={() => setShown((s) => s + PAGE)}>Show more</button>
							</div>
						)}
					</>
				)}
			</main>
		</div>
	);
}
