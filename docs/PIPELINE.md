# Interview Pipeline: domain contract

The Interview Pipeline (`/interview-processes`) is a deterministic projection of evidence OfferPath already stores. It is computed by `mailcheck/pipeline_engine.py`, served at `GET /api/pipeline-board`, and tested in `tests/test_pipeline_engine.py`.

## Why the old pipeline was empty

The earlier pipeline (now at `/interview-processes/manual`) only contained opportunities an admin created by hand, or accepted one piece of evidence at a time in *Review evidence*. Nothing created opportunities automatically. On the live workspace it held **0 opportunities and 0 links**, against 590 calendar events and about 380 interview, assessment and offer emails. Its tables and pages are kept unchanged.

## Concepts

| Concept | In OfferPath |
|---|---|
| Candidate | A mail profile (enabled account). Profiles are never merged. |
| Application | A confirmed application (`application_receipts`). This never opens an opportunity by itself. |
| Evidence | A calendar event from the Interview calendar's own list (`interviews.list_events`), or a message's latest Triage classification. |
| Opportunity | One hiring process: candidate × employer × role × period. |
| Interview | A calendar event linked to an opportunity. |
| Action | An outstanding obligation derived from evidence, with a trigger and a resolution rule. |
| Feedback | Company feedback from the Interview calendar (the existing store, unchanged). |
| Exception | Evidence the engine could not attribute to exactly one opportunity. |

Each opportunity keeps these dimensions separate:

- **stage**: engaged, screening, assessment, technical, hiring manager, interview (type unknown), final round, or offer;
- **outcome**: rejected, withdrawn, offer accepted, hired, closed, or none;
- **condition**: active, inactive or closed;
- **tracking**: tracked or excluded;
- **actions**: the outstanding obligations;
- **interview state**: upcoming, in progress, elapsed or cancelled, per event.

An elapsed interview does not mean it was attended. A cancelled interview does not mean rejection.

## Activation: every track starts with a calendar interview

Only a calendar interview event opens an opportunity. An email never does, whatever its category: an invitation, assessment, offer or rejection without an interview on the calendar is not a pipeline process (yet).

Email attaches to a process that an interview opened:
- **Before the first interview.** Email up to 45 days before the interview that opens a process belongs to it (the invitation, an assessment). A rejection never does: it belongs to an earlier, untracked application.
- **After it.** Email joins the process while it is open. A rejection closes it.
- **Not attached.** Email about a company the candidate never interviewed with, or about a role at that company with no interview, is ignored. An offer for an unmatched role joins the single open process, if there is exactly one.

Never part of a track:
- **Application-portal mail.** Security and verification codes, OTPs, identity and account steps, "complete/resubmit your application", EEO and consent forms. These belong to an application, so they never attach, create an action or restart the silence wait. Rejections and offers are never filtered by wording.
- **Cold recruiter outreach.** It is about a new job, so it is not read.
- **Booked-interview notices.** Calendar invitations, updates, confirmations and reminders attach to the timeline but never ask to schedule; only a request to pick a time does.

Consequence: an offer email with no interview on the calendar (for example a salary confirmation after interviews that were never put on the calendar) is not shown until its interview is added to the calendar.

## Identity resolution

- **Candidates.** Profiles are never merged.
- **Company names.** Calendar company names of one candidate that name the same employer by their leading words are one company: "Plaud" and "Plaud AI", "Ovative" and "Ovative Group", "Stanford" and "Stanford Blood Center". A short name shared by different employers ("United" with "United Airlines" and "United Health Group") is not joined. Email company names map the same way. An email that matches several companies becomes an exception if it is an invitation, assessment, offer or rejection.
- **Meeting titles are not companies.** A calendar "company" containing interview, call, meeting, chat, sync or screen ("Interview: Danny Vo – Software Engineer", "Evan quick call") is treated as unidentified and listed for review. If the email that created such a calendar entry came from a sender who already wrote to exactly one of the candidate's tracks (the same address, or the same employer mail domain; shared services such as Gmail, Outlook, Workday or Greenhouse never count), the entry joins that track; otherwise it stays in Review.
- **Roles.** Stage names in the role field ("Recruiter Screen", "R1 interview", "Hiring Manager Screen") are no role. Requisition numbers, parenthesised text and work-arrangement words are removed ("AI Innovation Engineer – 80107" equals "AI Innovation Engineer (Remote)"). Roles join when one's words all appear in the other and the shorter has at least two words ("Software Engineer" / "Senior Software Engineer"), when an abbreviation spells the other's words ("MTS" / "Member of Technical Staff"), or after simple stems ("Architecture" / "Architect").
- **Email naming a different role than the calendar.** The calendar's role is often wrong or vague, so email is also matched by (1) its email thread: a reply in a conversation already in exactly one track belongs to it, whatever role it names; (2) the track's roles, which include the roles its own invitation and assessment emails name; (3) for invitations, assessments and requests only, the single track active at that company at the time. A rejection or offer that matches none of these is a separate application and is ignored.
- **An interview without a role.** It joins the company's only role. With several roles it joins the one process open at that date; if none is open it starts a new process; if several are open it becomes an exception listing them. Nothing is guessed.
- **New process after rejection.** An interview more than 21 days after a rejection starts a new process, so an old rejection never closes a newer process.
- **Opportunity id.** The hash of the profile and the interview that opened the process. Every interview in the process is also an alias: notes, corrections and history saved under any alias stay attached if an earlier interview is synced later and becomes the anchor.

## Precedence (per property)

- **Interview type.** The first round is the screen. Every later round is Technical (coding, system design, behavioural or untyped) unless the calendar says Hiring manager or Final. There is no separate "Interview" stage. Copies of one meeting at the same time are one round.
- **Stage.** The latest dated stage fact wins (event start time, or assessment receipt); an offer means the offer stage. The highest stage does *not* win. A manual stage holds until a newer stage fact arrives.
- **Silence ends a track.** With no interview booked, no reply (any email) for 14 days after the last interview closes the process as *No response*, treated as not moving forward. After a final round the wait is 30 days. A later email restarts the wait; a new interview reopens the process. Until then the opportunity shows a *Reply due in N days* countdown. An offer is never closed by silence.
- **Outcome.** A matched rejection closes the process. A rejection followed by new engagement is a **conflict**: the outcome is left open and flagged. A manual terminal outcome holds until new engaging evidence after it, which reopens the process and is labelled as such.
- **Scheduling.** Calendar events are authoritative for time and status (cancellations included).
- **Tracking.** Company feedback only. See below.

## Company feedback

- **Exclusion rule.** A company is excluded when any admin gave it a warning badge (`in-person`, `linkedin`, `fuck`). This is the same rule that drives the calendar's warning icon.
- **Name variants.** Feedback for "Toyota" also covers "Toyota Financial Services" and "Orenda" covers "Orenda Group": every leading-word prefix of the opportunity's company names (calendar, attached email, and an admin rename) is checked. Prefixes shorter than three letters are ignored.
- **Freshness.** Saving feedback on the calendar refreshes the pipeline immediately.
- **Gateway mode.** The gateway reads the feedback store and passes the excluded keys to the worker in an internal header, which a browser cannot set.
- **Single-installation mode.** The worker reads its own `interview-feedback.db`.
- **What exclusion does.** Excluded opportunities leave the default (Tracked) view, and their actions are suppressed. Evidence, interviews, stage and history are unchanged.
- **Removing feedback.** Removing it restores tracking. Only actions that are still valid return; expired ones don't come back.
- **Filters.** Changing the Tracked/Excluded/All filter never writes feedback.

## Actions

Every action has a stable id built from the profile, its type and the triggering evidence, so it does not change when the opportunity's id does.

| Action | Trigger | Resolves when |
|---|---|---|
| Schedule interview | Latest interview invitation | An event is booked after it, or an offer or rejection arrives |
| Complete assessment | Latest assessment request | An interview, offer or rejection follows |
| Reply to recruiter | Latest information request | Any later engagement or outcome |
| Review offer | An offer without a later rejection | Outcome recorded |
| Join interview | The next event starts within 24 h and has a valid http(s) meeting link | The event passes or is cancelled |
| Reschedule interview | Cancelled event, nothing newer booked | A new event, offer or rejection |
| Follow up (suggested) | The last interview ended N business days ago (the profile's existing follow-up setting, default 3) with no reply | Any newer evidence |

- **Business days.** Counted on the Chicago calendar.
- **Due dates.** Only employer deadlines (from classification) produce *Overdue* or *Due soon*. Suggested dates are never shown as overdue.
- **Staleness.** An obligation without a deadline stops showing after 14 days; one with a deadline stops 7 days after the deadline.
- **Admin decisions.** Done, dismissed and snoozed are stored per action. Opening a link, or marking the email done in Triage, never completes an action.
- **Priority.** Missed deadlines, then near deadlines, then other actions, then suggested follow-ups. Within that: due date, nearest interview, then most recent activity. The id breaks ties.

## Views (predicates; counts use the same predicates)

| View | Predicate |
|---|---|
| Needs action | Not closed, tracked, not inactive, has an open action |
| Upcoming | Has a non-cancelled event that is upcoming or in progress |
| In progress | Condition is active and the current stage is Technical or Final round |
| Offers | Stage is offer and the outcome is not rejected, withdrawn or closed |
| Closed | Terminal outcome |
| All | Everything matching the filters |

- **Inactive.** Not closed, nothing scheduled, and no evidence for 30 days. Inactive opportunities are never treated as rejected.
- **Filters.** Profile, search and company filters apply before every count.
- **Needs action layout.** That view shows upcoming interviews without actions as a separate, labelled section.

## Corrections and concurrency

- **Corrections.** Stage, outcome, company name and merge corrections are field-level. Each records when it was made and carries the value the admin saw, so a stale write is refused (409).
- **Rename.** A company name typed by the admin replaces the calendar's name for display and feedback matching; clearing it restores the calendar's name.
- **Merge.** An opportunity can be merged into another of the same candidate; its evidence moves there and the target lists it with an *Undo merge* button. Chains are followed up to three hops; cycles are ignored. There is no split: correct the calendar event's role instead.
- **Validation.** Every write is checked against the current board: unknown opportunities, actions that no longer apply and evidence that no longer exists are refused (404), and evidence can only be linked to the same candidate's opportunity.
- **History.** The inspector's History tab lists decisions, including those saved under any alias.
- **Ambiguous evidence.** It can be linked to a candidate opportunity, or dismissed as not relevant.
- **Audit.** Every decision is written to `pipeline_engine_history`.
- **Concurrency.** Writes run in `BEGIN IMMEDIATE` transactions.

## AI and cost

The engine makes no model calls. It reuses the existing Triage classifications and the calendar analysis, so the pipeline adds no AI cost.

## Performance (live workspace, read-only, this machine)

- **Volume.** About 590 events and 2,900 relevant messages give 195 opportunities (event-start rule).
- **Build time.** About 1 s on first load (cold cache), well under that warm.
- **Response size.** About 2.3 KB per opportunity.

## Known limitations

- **Calendar companies.** They are only as good as the calendar's extraction. Meeting titles are held for review; a wrong but plausible company name can be renamed or merged.
- **Late, earlier interviews.** If an interview older than a process's opening interview is synced later, the opportunity's id changes; its decisions stay attached through aliases.
- **No manual creation.** Opportunities cannot be created by hand on this board. Use the manual pipeline.
- **Payload size.** The board is recomputed for each request. That is fast at this size, but the payload grows with history. Pagination is the next step if it becomes slow.
