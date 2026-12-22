"""Interview Pipeline engine contracts (docs/PIPELINE.md) on real SQLite records."""
from datetime import datetime, timedelta, timezone

import pytest

from mailcheck import db, pipeline_engine as pe
from mailcheck.models import Classification, NormalizedMessage

NOW = datetime(2026, 12, 9, 18, tzinfo=timezone.utc)


@pytest.fixture
def conn(tmp_path):
    conn = db.connect(tmp_path / "pipeline.db")
    yield conn
    conn.close()


def account(conn, name="Thomas"):
    return db.add_account(conn, label=name, email=f"{name.lower()}@example.test")


_seq = iter(range(1, 10_000))


def mail(conn, aid, category, when, company="Acme", role="AI Engineer", deadline=None, handled=False, subject=None, summary=None, thread=None, sender="hr@acme.test"):
    key = f"m{next(_seq)}"
    msg = NormalizedMessage(account_id=aid, account_label="x", message_id=key, uid=key, folder="INBOX", from_addr=sender,
                            from_name="HR", subject=subject or f"{category} {company}", date_utc=when.replace(tzinfo=None), body="Hello")
    pk = db.upsert_message(conn, msg)
    if thread:
        conn.execute("UPDATE messages SET thread_id=? WHERE id=?", (thread, pk))
    db.save_classification(conn, pk, Classification(category=category, company=company, role=role, deadline=deadline, summary=summary or ""), "model", "v1")
    if handled:
        conn.execute("UPDATE messages SET handled_at=? WHERE id=?", (NOW.isoformat(), pk))
    conn.commit()
    return pk


def event(conn, aid, start, company="Acme", role="AI Engineer", stage="Recruiter Screen", status="Scheduled", url="https://zoom.us/j/1", created=None, sender=None):
    eid = conn.execute("""INSERT INTO interview_events(company,role,stage,status,start_at,end_at,meeting_url,needs_review,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,0,?,?)""", (company, role, stage, status, start.isoformat(), (start + timedelta(minutes=30)).isoformat(), url,
                                       (created or start - timedelta(days=2)).isoformat(), NOW.isoformat())).lastrowid
    conn.execute("INSERT INTO interview_sources(event_id,account_id,external_message_id,source_sender) VALUES(?,?,?,?)", (eid, aid, f"ev-{eid}-{aid}", sender))
    conn.commit()
    return eid


def board(conn, excluded=(), **kw):
    if "companies" in kw:
        kw["company_mode"] = kw.pop("companies")
    return pe.board(conn, excluded=set(excluded), now=NOW, **kw)


def only(result):
    assert len(result["opportunities"]) == 1, [o["company"] for o in result["opportunities"]]
    return result["opportunities"][0]


# ------------------------------------------------------------------ activation: every track starts with a calendar interview
def test_email_alone_never_creates_an_opportunity(conn):
    aid = account(conn)
    mail(conn, aid, "application_ack", NOW - timedelta(days=9))
    mail(conn, aid, "interview_invite", NOW - timedelta(days=3))
    mail(conn, aid, "assessment", NOW - timedelta(days=2))
    mail(conn, aid, "offer", NOW - timedelta(days=1), company="Covestro")
    mail(conn, aid, "rejection", NOW - timedelta(days=2))
    result = board(conn, companies="all")
    assert result["opportunities"] == [] and result["exceptions"] == []


def test_the_interview_opens_the_track_and_earlier_email_attaches(conn):
    aid = account(conn)
    mail(conn, aid, "interview_invite", NOW - timedelta(days=4))
    mail(conn, aid, "interview_invite", NOW - timedelta(days=90))      # too old to belong to it
    event(conn, aid, NOW + timedelta(days=2), created=NOW - timedelta(days=1))
    opp = only(board(conn))
    assert [e["kind"] for e in opp["timeline"]] == ["event", "interview_invite"]
    assert opp["actions"] == [] and opp["next_interview"]["stage"] == "Screening"
    assert set(opp["views"]) == {"all", "upcoming"}


def test_in_progress_requires_an_active_technical_or_final_round(conn):
    aid = account(conn)
    for company in ("Screen only", "Assessment", "Technical", "Final", "Rejected", "Cancelled"):
        event(conn, aid, NOW - timedelta(days=6), company=company)
    mail(conn, aid, "assessment", NOW - timedelta(days=2), company="Assessment")
    event(conn, aid, NOW + timedelta(days=1), company="Technical", stage="Technical Interview")
    event(conn, aid, NOW - timedelta(days=1), company="Final", stage="Final Round")
    event(conn, aid, NOW - timedelta(days=2), company="Rejected", stage="Technical Interview")
    mail(conn, aid, "rejection", NOW - timedelta(days=1), company="Rejected")
    event(conn, aid, NOW + timedelta(days=1), company="Cancelled", stage="Technical Interview", status="Cancelled")

    result = board(conn)
    assert result["counts"]["in_progress"] == 2
    assert {item["company"] for item in result["opportunities"] if "in_progress" in item["views"]} == {"Technical", "Final"}


def test_a_new_invitation_after_an_interview_asks_to_schedule(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=5))
    mail(conn, aid, "interview_invite", NOW - timedelta(days=2))
    opp = only(board(conn))
    assert opp["next_action"]["type"] == "schedule" and opp["next_action"]["timing"] is None  # no deadline, never "overdue"
    event(conn, aid, NOW + timedelta(days=2), stage="Technical Interview", created=NOW - timedelta(days=1))
    assert only(board(conn))["actions"] == []


def test_application_portal_mail_and_cold_outreach_are_not_part_of_a_track(conn):
    """Real case: a security code to resubmit an application kept Compass alive with a false Reply action."""
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=60), company="Compass")
    mail(conn, aid, "info_request", NOW - timedelta(days=10), company="Compass",
         subject="Security code for your application to Compass", summary="A security code is provided to complete and resubmit your application.")
    mail(conn, aid, "info_request", NOW - timedelta(days=9), company="Compass", subject="EEO survey for Senior Software Engineer")
    mail(conn, aid, "recruiter_outreach", NOW - timedelta(days=8), company="Compass", subject="Exciting new opportunity at Compass")
    opp = only(board(conn, companies="all"))
    assert opp["evidence_count"] == 1 and opp["actions"] == [] and opp["outcome"] == "no_response"
    mail(conn, aid, "rejection", NOW - timedelta(days=5), company="Compass", subject="Thank you for your interest in Compass")
    assert only(board(conn, companies="all"))["outcome"] == "rejected"      # outcomes are never filtered by wording


def test_confirmations_and_reminders_do_not_ask_to_schedule(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=5))
    mail(conn, aid, "interview_invite", NOW - timedelta(days=2), subject="Updated invitation: Eric Wang and Vicente @ Mon",
         summary="An updated calendar invitation for an HR conversation.")
    mail(conn, aid, "interview_invite", NOW - timedelta(days=1), subject="Checking In - Shield",
         summary="The sender is checking in to provide a meeting link for a scheduled chat.")
    assert only(board(conn))["actions"] == [] or only(board(conn))["next_action"]["type"] != "schedule"
    mail(conn, aid, "interview_invite", NOW - timedelta(hours=5), subject="Next steps", summary="Requesting availability for a second round interview.")
    assert only(board(conn))["next_action"]["type"] == "schedule"


def test_triage_done_does_not_resolve_a_recruitment_obligation(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=3))
    mail(conn, aid, "assessment", NOW - timedelta(days=1), handled=True)
    assert only(board(conn))["next_action"]["type"] == "assessment"


# ------------------------------------------------------------------ identity
def test_candidates_and_roles_are_never_merged(conn):
    thomas, danny = account(conn, "Thomas"), account(conn, "Danny")
    event(conn, thomas, NOW + timedelta(days=1), role="AI Engineer")
    event(conn, danny, NOW + timedelta(days=1), role="AI Engineer")
    event(conn, thomas, NOW + timedelta(days=2), role="Data Engineer")
    mail(conn, thomas, "interview_invite", NOW - timedelta(days=2), role="Data Engineer")
    opps = board(conn)["opportunities"]
    assert sorted((o["candidate"], o["role"]) for o in opps) == [("Danny", "AI Engineer"), ("Thomas", "AI Engineer"), ("Thomas", "Data Engineer")]
    assert len({o["id"] for o in opps}) == 3
    data = next(o for o in opps if o["role"] == "Data Engineer")
    assert data["evidence_count"] == 2


def test_meeting_names_requisition_numbers_and_abbreviations_are_one_role(conn):
    """Real calendar data: stage names in the role field and role spelling variants."""
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=20), company="Postman", role="Recruiter Screen")
    event(conn, aid, NOW - timedelta(days=12), company="Postman", role="AI Innovation Engineer - 80107")
    event(conn, aid, NOW - timedelta(days=6), company="Postman", role="AI Innovation Engineer (Remote)", stage="Technical Interview")
    event(conn, aid, NOW + timedelta(days=1), company="Postman", role="R2 interview", stage="Hiring Manager")
    event(conn, aid, NOW - timedelta(days=9), company="Patronus AI", role="MTS - Engineering")
    event(conn, aid, NOW - timedelta(days=3), company="Patronus AI", role="Member of Technical Staff - Engineering")
    opps = {o["company"]: o for o in board(conn)["opportunities"]}
    assert set(opps) == {"Postman", "Patronus AI"}
    assert opps["Postman"]["role"] == "AI Innovation Engineer (Remote)" and len(opps["Postman"]["interviews"]) == 4
    assert len(opps["Patronus AI"]["interviews"]) == 2


def test_company_name_variants_join_the_interviewing_company(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=3), company="Plaud", role="")
    mail(conn, aid, "interview_invite", NOW - timedelta(days=1), company="Plaud AI")
    event(conn, aid, NOW - timedelta(days=4), company="Stanford Blood Center", role="")
    mail(conn, aid, "info_request", NOW - timedelta(days=1), company="Stanford")
    result = board(conn)
    by = {o["company"]: o for o in result["opportunities"]}
    assert set(by) == {"Plaud", "Stanford Blood Center"}
    assert by["Plaud"]["next_action"]["type"] == "schedule" and by["Stanford Blood Center"]["next_action"]["type"] == "reply"


def test_a_rejection_in_the_interview_email_thread_closes_the_track(conn):
    """Real case (Halvik): the rejection named "Patent Center role" but replied in the interview thread."""
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=20), company="Halvik", role="", stage="Recruiter Screen")
    event(conn, aid, NOW - timedelta(days=14), company="Halvik", role="AI/ML Engineer (Senior)")
    mail(conn, aid, "interview_invite", NOW - timedelta(days=17), company="Halvik", role="", subject="URGENT: Halvik - Interview Rescheduling Request", thread="t-halvik")
    mail(conn, aid, "rejection", NOW - timedelta(days=9), company="Halvik", role="Patent Center role", subject="Re: URGENT: Halvik - Interview Rescheduling Request", thread="t-halvik")
    assert only(board(conn, companies="all"))["outcome"] == "rejected"


def test_the_roles_named_by_interview_emails_identify_the_track(conn):
    """Real case (Ridgeline): the calendar saved another role; the interview emails and the rejection
    named "Senior Staff AI Infrastructure Engineer". Rejections for other applications stay out."""
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=40), company="Ridgeline", role="Senior Staff AI Data Platform Engineer", stage="Phone Screen")
    event(conn, aid, NOW - timedelta(days=27), company="Ridgeline", role="", stage="Technical Interview")
    mail(conn, aid, "interview_invite", NOW - timedelta(days=26), company="Ridgeline", role="Senior Staff AI Infrastructure Engineer", subject="Ridgeline Interview Availability Request")
    event(conn, aid, NOW - timedelta(days=8), company="Ridgeline", role="", stage="Behavioral Interview")
    mail(conn, aid, "rejection", NOW - timedelta(days=17), company="Ridgeline", role="AI Product Manager, AI Platform - Quality and Evaluation", subject="Ridgeline Application Update")
    opp = only(board(conn))
    assert opp["outcome"] is None                                  # another application's rejection
    assert [m["stage"] for m in opp["interviews"]] == ["Technical", "Technical", "Screening"]   # later rounds are technical
    mail(conn, aid, "rejection", NOW - timedelta(days=5), company="Ridgeline", role="Senior Staff AI Infrastructure Engineer", subject="Ridgeline Follow Up")
    assert only(board(conn, companies="all"))["outcome"] == "rejected"


def test_a_short_name_shared_by_two_employers_is_not_guessed(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=3), company="United Airlines")
    event(conn, aid, NOW - timedelta(days=3), company="United Health Group")
    mail(conn, aid, "rejection", NOW - timedelta(days=1), company="United")
    result = board(conn)
    assert len(result["opportunities"]) == 2 and all(o["outcome"] is None for o in result["opportunities"])
    [x] = result["exceptions"]
    assert x["reason"].startswith("Matches several companies") and len(x["candidates"]) == 2


def test_a_meeting_title_joins_the_track_its_sender_already_wrote_to(conn):
    """Real case (AAA): rounds 2 and 3 were saved as "Interview: Danny Vo - Software Engineer";
    the invites came from the AAA recruiter whose emails are already in the AAA track."""
    aid = account(conn, "Danny")
    event(conn, aid, NOW - timedelta(days=36), company="AAA Auto Club Enterprises", role="Software Engineer", sender="interviewscheduling@aaa.phenomscheduling.com")
    mail(conn, aid, "interview_invite", NOW - timedelta(days=19), company="AAA Auto Club Enterprises", role="Software Engineer",
         subject="AAA Software Engineer", summary="Requesting availability for a virtual interview.", sender="Graham.Adriana@ace.aaa.com")
    event(conn, aid, NOW - timedelta(days=16), company="Interview: Danny Vo - Software Engineer", role="Software Engineer", stage="Other", sender="Graham.Adriana@ace.aaa.com")
    event(conn, aid, NOW - timedelta(days=9), company="2nd Interview: Danny Vo - Software Engineer", role="Software Engineer", stage="Other", sender="Graham.Adriana@ace.aaa.com")
    event(conn, aid, NOW - timedelta(days=9), company="Evan quick call", role="", sender="evan@gmail.com")   # a personal address ties to nothing
    result = board(conn)
    opp = only(result)
    assert [m["stage"] for m in opp["interviews"]] == ["Technical", "Technical", "Screening"]
    assert "schedule" not in [a["type"] for a in opp["actions"]]
    assert [x["company"] for x in result["exceptions"]] == ["Evan quick call"]


def test_meeting_titles_are_not_companies(conn):
    aid = account(conn)
    event(conn, aid, NOW + timedelta(days=1), company="Interview: Danny Vo - Software Engineer", role="Software Engineer")
    event(conn, aid, NOW + timedelta(days=1), company="Evan quick call", role="")
    result = board(conn)
    assert result["opportunities"] == []
    assert [x["reason"] for x in result["exceptions"]] == ["Company not identified"] * 2


def test_role_less_evidence_joins_the_only_open_process_or_waits_for_review(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=5), role="AI Engineer")
    event(conn, aid, NOW + timedelta(days=1), role="")               # one role: attached
    assert len(only(board(conn))["interviews"]) == 2
    event(conn, aid, NOW - timedelta(days=4), role="Data Engineer")
    event(conn, aid, NOW + timedelta(days=3), role="")               # two open roles: ambiguous
    result = board(conn)
    assert len(result["opportunities"]) == 2
    ambiguous = [x for x in result["exceptions"] if x["kind"] == "event"]
    assert len(ambiguous) == 2 and len(ambiguous[0]["candidates"]) == 2
    target = ambiguous[0]["candidates"][0]
    pe.link_evidence(conn, ambiguous[0]["key"], "link", target)
    result = board(conn)
    assert len([x for x in result["exceptions"] if x["kind"] == "event"]) == 1
    assert {o["id"] for o in result["opportunities"]} >= {target}
    with pytest.raises(LookupError):
        pe.link_evidence(conn, "event:1:99999", "dismiss", None)


def test_reprocessing_and_arrival_order_do_not_change_the_result(tmp_path):
    def run(order):
        conn = db.connect(tmp_path / f"{order}.db")
        aid = account(conn)
        steps = [lambda: mail(conn, aid, "interview_invite", NOW - timedelta(days=6)),
                 lambda: event(conn, aid, NOW - timedelta(days=3), stage="Technical Interview"),
                 lambda: mail(conn, aid, "offer", NOW - timedelta(days=1))]
        for i in order:
            steps[i]()
        first, second = board(conn), board(conn)
        conn.close()
        assert first == second
        o = only(first)
        return o["stage"], o["outcome"], [a["type"] for a in o["actions"]], o["evidence_count"]
    assert run((0, 1, 2)) == run((2, 1, 0)) == ("offer", None, ["review_offer"], 3)


def test_the_opportunity_id_and_decisions_survive_new_interviews(conn, monkeypatch):
    monkeypatch.setattr(pe, "_now", lambda: NOW)
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=5))
    first = only(board(conn))["id"]
    pe.add_note(conn, first, "Spoke with the hiring manager")
    pe.correct(conn, first, "company", "Acme Robotics", "")
    event(conn, aid, NOW + timedelta(days=2), created=NOW - timedelta(days=1))
    assert only(board(conn))["id"] == first
    # An even earlier interview synced late becomes the anchor; decisions stay attached by alias.
    event(conn, aid, NOW - timedelta(days=12), created=NOW - timedelta(days=14))
    opp = only(board(conn))
    assert opp["id"] != first and opp["company"] == "Acme Robotics"
    assert [n["text"] for n in pe.extras(conn, opp["id"])["notes"]] == ["Spoke with the hiring manager"]


# ------------------------------------------------------------------ lifecycle
def test_rejection_closes_only_the_matched_process_and_old_rejections_are_ignored(conn):
    aid = account(conn)
    mail(conn, aid, "rejection", NOW - timedelta(days=90))            # before any interview
    event(conn, aid, NOW - timedelta(days=40), created=NOW - timedelta(days=42))
    mail(conn, aid, "rejection", NOW - timedelta(days=35))
    event(conn, aid, NOW + timedelta(days=2), created=NOW - timedelta(days=1))   # a later, new hiring process
    opps = sorted(board(conn, companies="all")["opportunities"], key=lambda o: o["started_at"])
    assert [(o["outcome"], o["condition"], o["evidence_count"]) for o in opps] == [("rejected", "closed", 2), (None, "active", 1)]


def test_two_weeks_of_silence_after_the_last_interview_ends_the_track(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=10), stage="Technical Interview")
    waiting = only(board(conn))
    assert waiting["outcome"] is None and waiting["condition"] == "active"
    assert pe._parse(waiting["awaiting_reply_until"]).date() == (NOW + timedelta(days=4)).date()
    other = account(conn, "Danny")
    event(conn, other, NOW - timedelta(days=16), company="Beta", stage="Technical Interview")
    beta = next(o for o in board(conn, companies="all")["opportunities"] if o["company"] == "Beta")
    assert (beta["outcome"], beta["outcome_label"], beta["condition"]) == ("no_response", "No response", "closed")
    assert beta["actions"] == [] and "closed" in beta["views"]


def test_a_final_round_waits_a_month_and_any_reply_restarts_the_wait(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=20), stage="Final Round")
    final = only(board(conn))
    assert final["outcome"] is None and final["awaiting_after_final"]
    event(conn, aid, NOW - timedelta(days=20), company="Beta")
    mail(conn, aid, "info_request", NOW - timedelta(days=5), company="Beta")
    beta = next(o for o in board(conn)["opportunities"] if o["company"] == "Beta")
    assert beta["outcome"] is None and pe._parse(beta["awaiting_reply_until"]) > NOW
    event(conn, aid, NOW - timedelta(days=40), company="Gamma", stage="Final Round")
    gamma = next(o for o in board(conn, companies="all")["opportunities"] if o["company"] == "Gamma")
    assert gamma["outcome"] == "no_response"
    event(conn, aid, NOW + timedelta(days=1), company="Gamma", created=NOW - timedelta(days=1))   # a new round reopens it
    gamma = next(o for o in board(conn)["opportunities"] if o["company"] == "Gamma")
    assert gamma["outcome"] is None and gamma["next_interview"]


def test_cancellation_and_elapsed_interviews_do_not_decide_the_outcome(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=1), status="Cancelled")
    opp = only(board(conn))
    assert opp["outcome"] is None and opp["next_action"]["type"] == "reschedule"
    assert opp["interviews"][0]["state"] == "cancelled"


def test_deadlines_only_come_from_the_employer(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=5))
    mail(conn, aid, "assessment", NOW - timedelta(days=3), deadline="2026-12-08")
    assert only(board(conn))["next_action"]["timing"] == "overdue"
    other = account(conn, "Danny")
    event(conn, other, NOW - timedelta(days=6), company="Beta")
    follow = next(o for o in board(conn)["opportunities"] if o["company"] == "Beta")["next_action"]
    assert follow["type"] == "follow_up" and follow["suggested"] and follow["timing"] is None


def test_follow_up_counts_business_days_in_chicago():
    friday_evening_chicago = datetime(2026, 12, 5, 1, tzinfo=timezone.utc)   # Fri Dec 4, 7 PM CST
    due = pe._business_days_after(friday_evening_chicago, 1)
    assert due.astimezone(pe.ZoneInfo(pe.CHICAGO)).strftime("%a %d") == "Mon 07"


def test_join_needs_a_meeting_link_and_a_near_interview(conn):
    aid = account(conn)
    event(conn, aid, NOW + timedelta(hours=3))
    assert only(board(conn))["next_action"]["type"] == "join"
    other = account(conn, "Danny")
    event(conn, other, NOW + timedelta(hours=3), company="Beta", url="javascript:alert(1)")
    beta = next(o for o in board(conn)["opportunities"] if o["company"] == "Beta")
    assert beta["next_action"] is None and beta["next_interview"]["meeting_url"] is None


# ------------------------------------------------------------------ feedback
def test_negative_feedback_changes_tracking_not_recruitment_truth(conn):
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=4), company="Acme Inc")
    mail(conn, aid, "interview_invite", NOW - timedelta(days=2), company="Acme Inc")
    event(conn, aid, NOW - timedelta(days=4), company="Globex")
    tracked = board(conn, excluded={"acme"})
    assert [o["company"] for o in tracked["opportunities"]] == ["Globex"]
    assert tracked["company_counts"] == {"tracked": 1, "excluded": 1, "all": 2}
    hidden = only(board(conn, excluded={"acme"}, companies="excluded"))
    assert hidden["actions"] == [] and hidden["suppressed_actions"] == 1 and hidden["interviews"]
    restored = next(o for o in board(conn, companies="all")["opportunities"] if o["company"] == "Acme Inc")
    assert restored["next_action"]["type"] == "schedule"


def test_feedback_covers_longer_names_of_the_same_company(conn):
    aid = account(conn)
    event(conn, aid, NOW + timedelta(days=1), company="Toyota Financial Services")
    event(conn, aid, NOW + timedelta(days=1), company="Orenda Group")
    event(conn, aid, NOW + timedelta(days=1), company="Rokt")
    result = board(conn, excluded={"toyota", "orenda", "roku"})
    assert [o["company"] for o in result["opportunities"]] == ["Rokt"]


# ------------------------------------------------------------------ decisions
def test_corrections_persist_until_newer_evidence_and_detect_lost_updates(conn, monkeypatch):
    monkeypatch.setattr(pe, "_now", lambda: NOW)
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=5))
    opp = only(board(conn))
    pe.correct(conn, opp["id"], "outcome", "withdrawn", "")
    assert only(board(conn, companies="all"))["outcome"] == "withdrawn"
    with pytest.raises(FileExistsError):
        pe.correct(conn, opp["id"], "outcome", "closed", "")
    with pytest.raises(LookupError):
        pe.correct(conn, "op_missing", "outcome", "closed", None)
    mail(conn, aid, "interview_invite", NOW + timedelta(minutes=1))
    reopened = only(board(conn, companies="all"))
    assert reopened["outcome"] is None and reopened["reopened"]


def test_rename_and_merge_are_reversible_admin_decisions(conn, monkeypatch):
    monkeypatch.setattr(pe, "_now", lambda: NOW)
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=6), company="Generalist", role="AI Engineer")
    event(conn, aid, NOW + timedelta(days=1), company="GAI Labs", role="AI Engineer")
    source, target = sorted(board(conn)["opportunities"], key=lambda o: o["company"])
    pe.correct(conn, target["id"], "company", "Generalist AI", "")
    pe.correct(conn, source["id"], "merged_into", target["id"], "")
    merged = only(board(conn))
    assert merged["id"] == target["id"] and merged["company"] == "Generalist AI" and merged["company_source"] == "manual"
    assert len(merged["interviews"]) == 2 and merged["merged_from"][0]["id"] == source["id"]
    with pytest.raises(ValueError):
        pe.correct(conn, target["id"], "merged_into", target["id"], None)
    assert {h["kind"] for h in pe.extras(conn, target["id"])["history"]} >= {"correction", "merge"}
    pe.correct(conn, source["id"], "merged_into", "", target["id"])
    assert len(board(conn)["opportunities"]) == 2


def test_action_states_and_counts_follow_the_same_predicates(conn, monkeypatch):
    monkeypatch.setattr(pe, "_now", lambda: NOW)
    aid = account(conn)
    event(conn, aid, NOW - timedelta(days=4))
    mail(conn, aid, "interview_invite", NOW - timedelta(days=2))
    result = board(conn)
    opp = result["opportunities"][0]
    assert result["counts"]["needs_action"] == 1
    with pytest.raises(LookupError):
        pe.set_action(conn, opp["id"], "ac_not_real", "done")
    pe.set_action(conn, opp["id"], opp["next_action"]["id"], "done")
    result = board(conn)
    assert result["counts"]["needs_action"] == 0 and result["opportunities"][0]["all_actions"][0]["state"] == "done"
    assert all(result["counts"][view] == sum(view in o["views"] for o in result["opportunities"]) for view in pe.VIEWS)
    assert pe.extras(conn, opp["id"])["history"][0]["kind"] == "action"


def test_board_endpoint_needs_gateway_feedback_when_gateway_managed(tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from unittest.mock import patch
    from mailcheck import config
    from mailcheck.web import pipeline_engine_routes as routes
    path = tmp_path / "mail.db"
    conn = db.connect(path)
    aid = account(conn)
    event(conn, aid, NOW + timedelta(days=1), company="Acme")
    conn.close()
    app = FastAPI()

    @app.middleware("http")
    async def role(request, call_next):
        request.state.role = request.headers.get("x-role", "admin")
        return await call_next(request)
    routes.install(app, gateway_managed=True)
    with patch.object(config, "db_path", return_value=path), patch.object(config, "config_dir", return_value=tmp_path):
        client = TestClient(app)
        assert client.get("/api/pipeline-board").status_code == 503
        header = {routes.FEEDBACK_HEADER: routes.encode_keys({"acme"})}
        assert client.get("/api/pipeline-board?companies=excluded", headers=header).json()["company_counts"]["excluded"] == 1
        assert client.get("/api/pipeline-board", headers={**header, "x-role": "bidder"}).status_code == 403
