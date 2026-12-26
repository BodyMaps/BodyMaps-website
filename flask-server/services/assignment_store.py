"""Assignments: which annotator works on which range of cases, and how far along they are.

A manager hands an annotator a range of library case numbers (the numbers /case/<number> opens) for one task,
such as "Veins and arteries". The annotator sees their own list, opens each case, and marks it done or flagged.
A case with no mark is still to do. Two assignments for the same task that share a case are an overlap: the
manager is told and has to confirm, since doing the same work twice is usually a slip but sometimes the point
(a second reader).
"""

import uuid
from datetime import datetime

from sqlalchemy import and_, delete, func, select
from sqlalchemy import update as sql_update
from sqlalchemy.exc import IntegrityError

from models.annotation_assignment import AnnotationAssignment, AnnotationAssignmentCase
from models.engine import session_scope
from models.job import utcnow
from models.user import User
from models.user_role import UserRole
from models.project import DEFAULT_PROJECT_ID, ROLE_COLLABORATOR, ROLE_OWNER
from services import project_store, role_store

MAX_CASE_NUMBER = 200_000
MAX_RANGE_SIZE = 50_000
STATUS_DONE = "done"
STATUS_FLAGGED = "flagged"
STATUS_TODO = "todo"
CASE_STATUSES = frozenset({STATUS_DONE, STATUS_FLAGGED, STATUS_TODO})


class AssignmentError(ValueError):
    """A refused request. ``reason`` is machine readable; ``details`` carries extra data (e.g. the overlaps)."""

    def __init__(self, reason: str, message: str, details=None):
        super().__init__(message)
        self.reason = reason
        self.details = details or {}


def _clean_range(start, end) -> tuple[int, int]:
    for v in (start, end):
        if not isinstance(v, int) or isinstance(v, bool):
            raise AssignmentError("bad_range", "The first and last case must be whole numbers.")
    if not 1 <= start <= end <= MAX_CASE_NUMBER:
        raise AssignmentError("bad_range", f"Cases run from 1 up to {MAX_CASE_NUMBER}, with the first before the last.")
    if end - start + 1 > MAX_RANGE_SIZE:
        raise AssignmentError("bad_range", f"One assignment can hold at most {MAX_RANGE_SIZE} cases.")
    return start, end


def _clean_task(task) -> str:
    if task is not None and not isinstance(task, str):
        raise AssignmentError("bad_task", "The task must be text.")
    task = " ".join((task or "").split())
    if not task:
        raise AssignmentError("bad_task", "Say what should be annotated, for example Veins and arteries.")
    if len(task) > 120:
        raise AssignmentError("bad_task", "The task is limited to 120 characters.")
    return task


def _clean_note(note) -> str | None:
    if note is not None and not isinstance(note, str):
        raise AssignmentError("bad_note", "The note must be text.")
    note = (note or "").strip()
    if len(note) > 2000:
        raise AssignmentError("bad_note", "The note is limited to 2000 characters.")
    return note or None


def _clean_due(due) -> datetime | None:
    if due is None or due == "":
        return None
    if not isinstance(due, str):
        raise AssignmentError("bad_due", "The due date must look like 2026-12-31.")
    try:
        parsed = datetime.fromisoformat(due.replace("Z", "+00:00"))
    except ValueError:
        raise AssignmentError("bad_due", "The due date must look like 2026-12-31.")
    return parsed.replace(tzinfo=None) if parsed.tzinfo else parsed


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat() + "Z" if dt else None


def _counts(s, assignment_ids: list[str]) -> dict[str, dict[str, int]]:
    out = {i: {"done": 0, "flagged": 0} for i in assignment_ids}
    if not assignment_ids:
        return out
    rows = s.execute(
        select(AnnotationAssignmentCase.assignment_id, AnnotationAssignmentCase.status, func.count())
        .where(AnnotationAssignmentCase.assignment_id.in_(assignment_ids))
        .group_by(AnnotationAssignmentCase.assignment_id, AnnotationAssignmentCase.status)
    ).all()
    for aid, status, n in rows:
        if status in out[aid]:
            out[aid][status] = n
    return out


def _as_dict(a: AnnotationAssignment, user: User | None, counts: dict[str, int]) -> dict:
    total = a.range_end - a.range_start + 1
    return {
        "id": a.id,
        "project_id": a.project_id,
        "assignee": {"id": a.assignee_id, "name": (user.name if user else None), "email": (user.email if user else None)},
        "start": a.range_start,
        "end": a.range_end,
        "task": a.task,
        "tumor_review": a.tumor_review,
        "note": a.note,
        "due_at": _iso(a.due_at),
        "created_at": _iso(a.created_at),
        "total": total,
        "done": counts["done"],
        "flagged": counts["flagged"],
        "todo": max(0, total - counts["done"] - counts["flagged"]),
    }


def _find_overlaps(s, start: int, end: int, task: str, project_id: str, ignore_id: str | None = None) -> list[dict]:
    q = select(AnnotationAssignment, User).join(User, User.id == AnnotationAssignment.assignee_id).where(
        and_(AnnotationAssignment.project_id == project_id,
             AnnotationAssignment.range_start <= end, AnnotationAssignment.range_end >= start,
             func.lower(AnnotationAssignment.task) == task.lower())
    )
    if ignore_id:
        q = q.where(AnnotationAssignment.id != ignore_id)
    out = []
    for a, u in s.execute(q).all():
        out.append({
            "id": a.id, "assignee": u.name or u.email, "start": a.range_start, "end": a.range_end,
            "shared_start": max(start, a.range_start), "shared_end": min(end, a.range_end),
        })
    return out


def _require_annotator(s, user_id: str, project_id: str = DEFAULT_PROJECT_ID) -> User:
    """The account, when it is a member of the project and so may be handed its cases."""
    who = s.get(User, user_id) if isinstance(user_id, str) else None
    if who is None or who.deletion_requested_at is not None:
        raise AssignmentError("no_such_person", "That account was not found.")
    if project_store.member_role(user_id, project_id) is None:
        raise AssignmentError("not_an_annotator", "Only a collaborator can be given cases. Add them to the project first.")
    return who


def project_of(assignment_id: str) -> str:
    """The project an assignment belongs to. LookupError when there is no such assignment."""
    with session_scope() as s:
        a = s.get(AnnotationAssignment, assignment_id) if isinstance(assignment_id, str) else None
        if a is None:
            raise LookupError(assignment_id)
        return a.project_id


def create(*, assignee_id: str, start, end, task, tumor_review=False, note=None, due=None, created_by: str, force: bool = False,
           project_id: str = DEFAULT_PROJECT_ID) -> dict:
    if not isinstance(tumor_review, bool):
        raise AssignmentError("bad_review", "Expected a boolean review mode.")
    start, end = _clean_range(start, end)
    task, note, due_at = _clean_task(task), _clean_note(note), _clean_due(due)
    if not project_store.exists(project_id):
        raise LookupError(project_id)
    with session_scope() as s:
        assignee = _require_annotator(s, assignee_id, project_id)
        overlaps = _find_overlaps(s, start, end, task, project_id)
        if overlaps and not force:
            raise AssignmentError("overlap", "Part of this range is already assigned for the same task.", {"overlaps": overlaps})
        a = AnnotationAssignment(
            id=str(uuid.uuid4()), assignee_id=assignee_id, project_id=project_id, range_start=start, range_end=end,
            task=task, tumor_review=tumor_review, note=note, due_at=due_at, created_by=created_by,
        )
        s.add(a)
        s.flush()
        result = _as_dict(a, assignee, {"done": 0, "flagged": 0})
        result["overlaps"] = overlaps
        return result


def list_all(project_id: str = DEFAULT_PROJECT_ID) -> list[dict]:
    """Every assignment of one project, newest first, with progress."""
    with session_scope() as s:
        rows = s.execute(
            select(AnnotationAssignment, User)
            .join(User, User.id == AnnotationAssignment.assignee_id)
            .where(AnnotationAssignment.project_id == project_id)
            .order_by(AnnotationAssignment.created_at.desc(), AnnotationAssignment.range_start)
        ).all()
        return _with_reviews(s, rows, include_marks=False)


def _with_reviews(s, rows, *, include_marks: bool) -> list[dict]:
    ids = [a.id for a, _ in rows]
    counts = _counts(s, ids)
    out = {a.id: _as_dict(a, u, counts[a.id]) for a, u in rows}
    for item in out.values():
        if include_marks:
            item["marks"] = {}
        if item["tumor_review"]:
            item["reviews"] = {}
    # Managers need individual results only for review assignments.
    wanted = ids if include_marks else [a.id for a, _ in rows if a.tumor_review]
    if wanted:
        for mark in s.scalars(select(AnnotationAssignmentCase).where(AnnotationAssignmentCase.assignment_id.in_(wanted))):
            item = out[mark.assignment_id]
            key = str(mark.case_number)
            if include_marks:
                item["marks"][key] = mark.status
            if item["tumor_review"]:
                item["reviews"][key] = {"assessment": mark.assessment, "flag_reason": mark.flag_reason}
    return list(out.values())


def list_for(user_id: str) -> list[dict]:
    """One account's own assignments, in every project, with the status of every case marked so far."""
    with session_scope() as s:
        rows = s.execute(
            select(AnnotationAssignment, User)
            .join(User, User.id == AnnotationAssignment.assignee_id)
            .where(AnnotationAssignment.assignee_id == user_id)
            .order_by(AnnotationAssignment.range_start)
        ).all()
        return _with_reviews(s, rows, include_marks=True)


def update(assignment_id: str, changes: dict) -> dict:
    """Change an assignment's person, task, note or due date. Only keys present in ``changes`` are touched."""
    with session_scope() as s:
        a = s.get(AnnotationAssignment, assignment_id)
        if a is None:
            raise LookupError(assignment_id)
        if "assignee_id" in changes:
            _require_annotator(s, changes["assignee_id"], a.project_id)
            a.assignee_id = changes["assignee_id"]
        if "task" in changes:
            a.task = _clean_task(changes["task"])
        if "note" in changes:
            a.note = _clean_note(changes["note"])
        if "due" in changes:
            a.due_at = _clean_due(changes["due"])
        s.flush()
        return _as_dict(a, s.get(User, a.assignee_id), _counts(s, [a.id])[a.id])


def delete_assignment(assignment_id: str) -> bool:
    with session_scope() as s:
        a = s.get(AnnotationAssignment, assignment_id)
        if a is None:
            return False
        s.execute(delete(AnnotationAssignmentCase).where(AnnotationAssignmentCase.assignment_id == assignment_id))
        s.delete(a)
        return True


def set_case_status(assignment_id: str, case_number, status, *, assessment=None, flag_reason=None,
                    acting_user_id: str, is_manager: bool = False) -> dict:
    """Mark one case of an assignment. Only its assignee, or an owner of its project, may."""
    if not isinstance(status, str) or status not in CASE_STATUSES:
        raise AssignmentError("bad_status", "The status must be done, flagged or todo.")
    if not isinstance(case_number, int) or isinstance(case_number, bool):
        raise AssignmentError("bad_case", "The case must be a number.")
    with session_scope() as s:
        a = s.get(AnnotationAssignment, assignment_id)
        if a is None:
            raise LookupError(assignment_id)
        if a.assignee_id != acting_user_id and not (is_manager or project_store.is_owner(acting_user_id, a.project_id)):
            raise PermissionError(assignment_id)
        if not a.range_start <= case_number <= a.range_end:
            raise AssignmentError("outside_range", "That case is not part of this assignment.")
        if a.tumor_review and status == STATUS_DONE:
            valid = assessment in ("present", "absent", "uncertain") and flag_reason is None
        elif a.tumor_review and status == STATUS_FLAGGED:
            valid = flag_reason in ("poor_quality", "ambiguous_lesion", "incorrect_mask", "other") and assessment is None
        else:
            valid = assessment is None and flag_reason is None
        if not valid:
            raise AssignmentError("bad_review", "Invalid assessment or reason for this status.")
        values = dict(status=status, assessment=assessment, flag_reason=flag_reason, updated_at=utcnow())
        mark = (AnnotationAssignmentCase.assignment_id == assignment_id) & (AnnotationAssignmentCase.case_number == case_number)
        if status == STATUS_TODO:
            s.execute(delete(AnnotationAssignmentCase).where(mark))
        else:
            # Two tabs, a double click, or a manager marking at the same moment can race to insert the same row.
            # Update first; insert only if nothing was there, and if someone else inserted in between, update theirs.
            changed = s.execute(sql_update(AnnotationAssignmentCase).where(mark).values(**values)).rowcount
            if not changed:
                try:
                    with s.begin_nested():
                        s.add(AnnotationAssignmentCase(assignment_id=assignment_id, case_number=case_number,
                                                       **values))
                except IntegrityError:
                    s.execute(sql_update(AnnotationAssignmentCase).where(mark).values(**values))
        s.flush()
        return _as_dict(a, s.get(User, a.assignee_id), _counts(s, [a.id])[a.id])


def _flags(person: dict, role: str | None) -> dict:
    return {**person, "annotator": role == ROLE_COLLABORATOR, "manager": role == ROLE_OWNER}


def _refused(e: project_store.ProjectError) -> AssignmentError:
    return AssignmentError(e.reason, str(e))


def assignable_people(project_id: str = DEFAULT_PROJECT_ID) -> list[dict]:
    """Accounts that may be given cases in a project, flagged with whether each is a collaborator and/or an owner.
    For the built-in JHU project those are the accounts holding an annotating role."""
    if project_id != DEFAULT_PROJECT_ID:
        try:
            members = project_store.members(project_id)
        except project_store.ProjectError as e:
            raise _refused(e)
        return [_flags({"id": m["id"], "name": m["name"], "email": m["email"]}, m["role"]) for m in members]
    with session_scope() as s:
        rows = s.execute(
            select(User).join(UserRole, UserRole.user_id == User.id)
            .where(UserRole.role.in_(sorted(role_store.ANNOTATING_ROLES)), User.deletion_requested_at.is_(None))
            .group_by(User.id).order_by(func.lower(func.coalesce(User.name, User.email)))
        ).scalars().all()
        people = [{"id": u.id, "name": u.name, "email": u.email} for u in rows]
    held = role_store.roles_for_many([p["id"] for p in people])
    for p in people:
        p["annotator"] = role_store.ROLE_ANNOTATOR in held.get(p["id"], [])
        p["manager"] = role_store.ROLE_ANNOTATION_MANAGER in held.get(p["id"], [])
    return people


MIN_SEARCH = 3
MAX_SEARCH_RESULTS = 8


def search_accounts(query: str, project_id: str = DEFAULT_PROJECT_ID) -> list[dict]:
    """Accounts matching part of a name or email, for choosing who to make an annotator.

    Deliberately narrow: at least MIN_SEARCH characters and at most MAX_SEARCH_RESULTS rows, so a manager can find
    one person but cannot page through everyone's email address. Accounts being deleted are left out.

    Only the built-in JHU project searches by part of a name; every other project finds an account by its full
    email address, so an owner there can add someone they already know and cannot browse the accounts of other groups.
    """
    if project_id != DEFAULT_PROJECT_ID:
        try:
            found = project_store.find_by_email(project_id, query)
        except project_store.ProjectError as e:
            raise _refused(e)
        if found is None:
            return []
        return [_flags(found, project_store.member_role(found["id"], project_id))]
    query = (query or "").strip()
    if len(query) < MIN_SEARCH:
        raise AssignmentError("short_query", "Type at least 3 letters of a name or email.")
    found = role_store.search_people(query=query[:100], limit=MAX_SEARCH_RESULTS * 2)["people"]
    out = []
    for p in found:
        if p.get("deletion_requested_at"):
            continue
        held = set(p["roles"])
        out.append({
            "id": p["id"], "name": p.get("name"), "email": p["email"],
            "annotator": role_store.ROLE_ANNOTATOR in held, "manager": role_store.ROLE_ANNOTATION_MANAGER in held,
        })
    return out[:MAX_SEARCH_RESULTS]


def _live_account(user_id) -> User:
    with session_scope() as s:
        u = s.get(User, user_id) if isinstance(user_id, str) else None
        if u is None or u.is_system or u.deletion_requested_at is not None:
            raise AssignmentError("no_such_person", "That account was not found.")
        return u


def make_annotator(user_id, granted_by: str, project_id: str = DEFAULT_PROJECT_ID) -> dict:
    """Give an account the annotator role (and so the ability to be handed cases). Idempotent."""
    u = _live_account(user_id)
    if project_id != DEFAULT_PROJECT_ID:
        try:
            added = project_store.add_member(project_id, u.id, ROLE_COLLABORATOR, acting_user_id=granted_by, acting_is_admin=False)
        except project_store.ProjectError as e:
            raise _refused(e)
        return _flags({"id": u.id, "name": u.name, "email": u.email}, added["role"])
    held = role_store.grant(u.id, role_store.ROLE_ANNOTATOR, granted_by=granted_by)
    return {"id": u.id, "name": u.name, "email": u.email,
            "annotator": role_store.ROLE_ANNOTATOR in held, "manager": role_store.ROLE_ANNOTATION_MANAGER in held}


def remove_annotator(user_id, acting_user_id: str, project_id: str = DEFAULT_PROJECT_ID) -> dict:
    """Take the annotator role away. Finished marks stay on record; they just cannot be handed new cases."""
    u = _live_account(user_id)
    if project_id != DEFAULT_PROJECT_ID:
        try:
            project_store.remove_member(project_id, u.id, acting_user_id=acting_user_id, acting_is_admin=False)
        except project_store.ProjectError as e:
            raise _refused(e)
        return _flags({"id": u.id, "name": u.name, "email": u.email}, None)
    held = role_store.revoke(u.id, role_store.ROLE_ANNOTATOR, acting_user_id=acting_user_id)
    return {"id": u.id, "name": u.name, "email": u.email,
            "annotator": role_store.ROLE_ANNOTATOR in held, "manager": role_store.ROLE_ANNOTATION_MANAGER in held}
