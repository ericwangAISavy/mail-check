"""Microsoft Graph mail source for personal Outlook.com accounts.

Collection reads messages; committed messages are subsequently marked read.
Explicit user replies are handled separately by mailcheck.replies.

https://learn.microsoft.com/en-us/graph/api/user-list-messages
"""

from __future__ import annotations

import random
import time
from datetime import date, datetime, timezone, timedelta
from typing import Iterator
from urllib.parse import quote

import httpx

from ..models import RawMessage
from ..calendar_events import CalendarBooking
from ..interview_metadata import graph_calendars, message_references
from ..outlook_auth import OutlookAuthError, ReconnectRequired, acquire_token, CALENDAR_SCOPES, CALENDAR_WRITE_SCOPES
from .base import MessageReadError, ReadPermissionError, SourceError, collection_status

GRAPH = "https://graph.microsoft.com/v1.0"
MESSAGES_URL = f"{GRAPH}/me/mailFolders/inbox/messages"

#: Only the fields the pipeline consumes. Bodies dominate the payload, so an
#: explicit $select keeps responses small.
SELECT = (
    "id,internetMessageId,subject,from,receivedDateTime,isRead,webLink,bodyPreview,body,conversationId,internetMessageHeaders"
)
PAGE_SIZE = 50
MAX_PAGES = 40  # a hard stop so a pathological mailbox cannot loop forever
#: Above this many changed events, one full listing is cheaper than fetching each.
MAX_CHANGES = 50


class GraphStatusError(SourceError):
    """A Graph request the service rejected, with its HTTP status."""
    def __init__(self, message: str, status: int, body: str = ""):
        super().__init__(message)
        self.status, self.body = status, body


class CalendarResyncRequired(SourceError):
    """The change token cannot be used; read the whole calendar again."""


class CalendarWritePermissionError(SourceError):
    """The account needs consent before it can create an event."""


class OutlookGraphSource:
    def __init__(
        self,
        *,
        label: str,
        client_id: str,
        email: str = "",
        timeout: int = 45,
        max_retries: int = 4,
    ) -> None:
        self.label = label
        self.client_id = client_id
        self.email = email
        self.timeout = timeout
        self.max_retries = max_retries

    # ------------------------------------------------------------------ http

    def _token(self, *, calendar: bool = False) -> str:
        try:
            return acquire_token(self.label, self.client_id, scopes=CALENDAR_SCOPES) if calendar else acquire_token(self.label, self.client_id)
        except ReconnectRequired as exc:
            raise SourceError(str(exc)) from exc
        except OutlookAuthError as exc:
            raise SourceError(str(exc)) from exc

    def _get(self, client: httpx.Client, url: str, params: dict | None = None) -> dict:
        for attempt in range(self.max_retries):
            try:
                resp = client.get(url, params=params)
            except httpx.TransportError as exc:
                if attempt == self.max_retries - 1:
                    raise SourceError(f"Could not reach Microsoft Graph: {exc}") from exc
                time.sleep(_backoff(attempt))
                continue

            if resp.status_code in (429, 503, 504) or 500 <= resp.status_code < 600:
                if attempt == self.max_retries - 1:
                    raise SourceError(
                        f"Microsoft Graph is unavailable (HTTP {resp.status_code})."
                    )
                time.sleep(_retry_after(resp) or _backoff(attempt))
                continue

            if resp.status_code in (401, 403):
                raise SourceError(
                    f"Microsoft rejected the stored sign-in for '{self.label}' "
                    f"(HTTP {resp.status_code}). Reconnect the account in Accounts; calendar collection requires read-only Calendars.Read access."
                )
            if resp.status_code >= 400:
                raise GraphStatusError(
                    f"Microsoft Graph error {resp.status_code}: {resp.text[:200]}",
                    resp.status_code, resp.text[:500],
                )
            try:
                return resp.json()
            except ValueError as exc:
                raise SourceError("Microsoft Graph returned a non-JSON response.") from exc
        raise SourceError("Microsoft Graph request failed after retries.")

    def _client(self, *, calendar: bool = False) -> httpx.Client:
        return httpx.Client(
            timeout=self.timeout,
            headers={
                "Authorization": f"Bearer {self._token(calendar=calendar)}",
                "Accept": "application/json",
                # Keep original HTML for the reader; normalization separately
                # produces the short plain-text input used for classification.
                "Prefer": 'outlook.timezone="UTC", IdType="ImmutableId"' if calendar else 'outlook.body-content-type="html"',
            },
        )

    def create_calendar_event(self, event: dict) -> CalendarBooking:
        try:
            token = acquire_token(self.label, self.client_id, scopes=CALENDAR_WRITE_SCOPES)
        except OutlookAuthError as exc:
            raise CalendarWritePermissionError("Connect Outlook with permission to create events.") from exc
        try:
            response = httpx.post(f"{GRAPH}/me/calendar/events", json=event, timeout=self.timeout,
                headers={"Authorization": f"Bearer {token}", "Prefer": 'outlook.timezone="UTC", IdType="ImmutableId"'})
        except httpx.RequestError as exc:
            raise SourceError("Outlook did not respond. Retry this draft to confirm whether it was saved.") from exc
        if response.status_code in (401, 403):
            raise CalendarWritePermissionError("Connect Outlook with permission to create events.")
        if response.status_code not in (200, 201):
            raise SourceError("Outlook could not save this event. Try again.")
        try:
            return _calendar_booking(response.json(), {"id": "default"})
        except (TypeError, ValueError, KeyError, AttributeError) as exc:
            raise SourceError("Outlook accepted the event but did not return its details. Retry this draft to finish syncing.") from exc

    # ---------------------------------------------------------- MailSource API

    def mark_read(self, uid: str) -> None:
        """Idempotently mark a collected Graph message read."""
        try:
            token = acquire_token(self.label, self.client_id, scopes=["Mail.ReadWrite"])
        except OutlookAuthError as exc:
            raise ReadPermissionError(f"Reconnect '{self.label}' to grant Mail.ReadWrite access.") from exc
        with httpx.Client(timeout=self.timeout, headers={"Authorization": f"Bearer {token}"}) as client:
            for attempt in range(self.max_retries):
                try:
                    response = client.patch(f"{GRAPH}/me/messages/{quote(uid, safe='')}", json={"isRead": True})
                except httpx.TransportError as exc:
                    if attempt == self.max_retries - 1:
                        raise SourceError("Could not reach Microsoft Graph to mark mail read.") from exc
                    time.sleep(_backoff(attempt))
                    continue
                if response.status_code in (200, 204, 404, 410):
                    return
                if response.status_code in (401, 403):
                    raise ReadPermissionError(f"Reconnect '{self.label}' to grant Mail.ReadWrite access.")
                if response.status_code == 429 or response.status_code >= 500:
                    if attempt < self.max_retries - 1:
                        time.sleep(_retry_after(response) or _backoff(attempt))
                        continue
                elif 400 <= response.status_code < 500:
                    raise MessageReadError(
                        f"Microsoft Graph rejected a message read update (HTTP {response.status_code}).",
                        # Malformed/invalid IDs never succeed; conflicts and locks may.
                        permanent=response.status_code in (400, 422))
                raise SourceError(f"Microsoft Graph read update failed (HTTP {response.status_code}).")

    def test(self) -> None:
        # Probe mailbox access with the Mail.Read permission we request. The
        # /me profile endpoint needs User.Read, which collection does not need.
        # An empty inbox is healthy; request only one identifier, never bodies.
        with self._client() as client:
            data = self._get(client, MESSAGES_URL, {"$select": "id", "$top": "1"})
        if not isinstance(data, dict) or not isinstance(data.get("value"), list):
            raise SourceError("Microsoft returned an invalid mailbox response.")

    def fetch_calendar(self, since: date, *, until: datetime | None = None) -> Iterator[CalendarBooking]:
        """Read native bookings from every calendar, never inbox messages.

        calendarView expands recurring occurrences and includes bookings regardless
        of online-meeting vendor, invitation wording, or email read state.
        """
        start = datetime(since.year,since.month,since.day,tzinfo=timezone.utc)
        end = until or (datetime.now(timezone.utc) + timedelta(days=365))
        invalid_events = 0
        with self._client(calendar=True) as client:
            url, params, pages = f"{GRAPH}/me/calendars", {"$select":"id,name", "$top":"100"}, 0
            while url:
                if pages >= MAX_PAGES:
                    raise SourceError("Calendar listing exceeded the paging limit; collection is incomplete.")
                data = self._get(client,url,params)
                if not isinstance(data, dict) or not isinstance(data.get("value"), list):
                    raise SourceError("Microsoft returned an invalid calendar listing; collection is incomplete.")
                for calendar in data.get("value") or []:
                    calendar_id = calendar.get("id") if isinstance(calendar, dict) else None
                    if not calendar_id:
                        raise SourceError("Microsoft returned a calendar without an identity; collection is incomplete.")
                    from urllib.parse import quote
                    event_url = f"{GRAPH}/me/calendars/{quote(calendar_id,safe='')}/calendarView"
                    # Graph calendarView revision timestamps do not support
                    # $select; request the default event projection so changes
                    # can be ordered by lastModifiedDateTime reliably.
                    event_params = {"startDateTime":start.isoformat(),"endDateTime":end.isoformat(),"$top":"100"}
                    event_pages = 0
                    while event_url:
                        if event_pages >= MAX_PAGES:
                            raise SourceError(f"Calendar '{calendar.get('name','')}' exceeded the paging limit; collection is incomplete.")
                        events = self._get(client,event_url,event_params)
                        if not isinstance(events, dict) or not isinstance(events.get("value"), list):
                            raise SourceError("Microsoft returned an invalid event listing; collection is incomplete.")
                        for item in events.get("value") or []:
                            try:
                                yield _calendar_booking(item,calendar)
                            except (ValueError,TypeError,KeyError,AttributeError):
                                invalid_events += 1
                        event_url, event_params = events.get("@odata.nextLink"), None
                        event_pages += 1
                url, params = data.get("@odata.nextLink"), None
                pages += 1
        if invalid_events:
            raise SourceError(f"Microsoft returned {invalid_events} invalid calendar events; other valid bookings were collected.")

    # ------------------------------------------------- calendar change tracking
    # Microsoft documents change tracking for the primary calendar only
    # (/me/calendarView/delta). Other calendars are covered by full listings.

    def _delta_pages(self, client: httpx.Client, url: str, params: dict | None = None) -> tuple[list, str]:
        items: list = []
        client.headers["Prefer"] = 'outlook.timezone="UTC", IdType="ImmutableId", odata.maxpagesize=100'
        for _ in range(MAX_PAGES):
            try:
                data = self._get(client, url, params)
            except GraphStatusError as exc:
                if exc.status == 410 or any(code in exc.body.lower() for code in ("syncstatenotfound", "resyncrequired")):
                    raise CalendarResyncRequired("Microsoft asked for a new full calendar read.") from exc
                raise
            if not isinstance(data, dict) or not isinstance(data.get("value"), list):
                raise SourceError("Microsoft returned an invalid calendar change list; collection is incomplete.")
            items.extend(data["value"])
            link = data.get("@odata.deltaLink")
            if isinstance(link, str) and link.startswith(GRAPH + "/"):
                return items, link
            url, params = data.get("@odata.nextLink"), None
            if not isinstance(url, str) or not url.startswith(GRAPH + "/"):
                break
        raise SourceError("Microsoft did not finish the calendar change list; collection is incomplete.")

    def calendar_delta_start(self, since: date, until: datetime) -> str:
        """A change token for the primary calendar, valid from this moment."""
        start = datetime(since.year, since.month, since.day, tzinfo=timezone.utc)
        with self._client(calendar=True) as client:
            _, link = self._delta_pages(client, f"{GRAPH}/me/calendarView/delta",
                {"startDateTime": start.isoformat(), "endDateTime": until.isoformat()})
        return link

    def calendar_changes(self, delta_link: str) -> tuple[list[CalendarBooking], list[str], str]:
        """Changed bookings, removed provider ids and the next token.

        Each changed id is read as a whole event: change lists can carry only a
        few fields for recurring occurrences, and "removed" also covers events
        that merely moved, so the event itself is the authority.
        """
        if not delta_link.startswith(GRAPH + "/"):
            raise CalendarResyncRequired("The saved calendar change token is not usable.")
        bookings: list[CalendarBooking] = []
        removed: list[str] = []
        with self._client(calendar=True) as client:
            items, link = self._delta_pages(client, delta_link)
            identities = [item.get("id") if isinstance(item, dict) else None for item in items]
            if not all(isinstance(identity, str) and identity for identity in identities):
                raise SourceError("Microsoft returned a changed event without an identity; collection is incomplete.")
            identities = list(dict.fromkeys(identities))
            if len(identities) > MAX_CHANGES:
                raise CalendarResyncRequired("Many calendar events changed; reading the whole calendar instead.")
            calendar = self._get(client, f"{GRAPH}/me/calendar", {"$select": "id,name"}) if identities else {}
            for identity in identities:
                try:
                    item = self._get(client, f"{GRAPH}/me/events/{quote(identity, safe='')}")
                except GraphStatusError as exc:
                    if exc.status in (404, 410):
                        removed.append("graph-event:" + identity)
                        continue
                    raise
                if item.get("type") == "seriesMaster":
                    continue  # its occurrences are listed individually
                try:
                    bookings.append(_calendar_booking(item, calendar))
                except (ValueError, TypeError, KeyError, AttributeError) as exc:
                    raise SourceError("Microsoft returned an invalid changed event; collection is incomplete.") from exc
        return bookings, removed, link

    def fetch_unread(self, since: date | datetime, *, include_read: bool = False) -> Iterator[RawMessage]:
        if isinstance(since, datetime):
            instant = since.replace(tzinfo=timezone.utc) if since.tzinfo is None else since.astimezone(timezone.utc)
        else:
            instant = datetime(since.year, since.month, since.day, tzinfo=timezone.utc)
        since_iso = instant.isoformat().replace("+00:00", "Z")

        params = {
            # Graph requires the $orderby property to appear first in $filter,
            # or the messages endpoint rejects the query with InefficientFilter.
            "$filter": f"receivedDateTime ge {since_iso}" + ("" if include_read else " and isRead eq false"),
            "$select": SELECT,
            # Invitation attachments arrive with this same read-only mailbox request.
            "$expand": "attachments",
            "$top": str(PAGE_SIZE),
            "$orderby": "receivedDateTime desc",
        }
        with self._client() as client:
            seen=set()
            for first_url,folder in ((MESSAGES_URL,"Inbox"),(f"{GRAPH}/me/mailFolders/junkemail/messages","Junk Email")):
                collection_status(f"Checking {folder}…")
                url, page_params = first_url, params
                visited=set()
                count=0
                try:
                    while url:
                        if url in visited:
                            raise SourceError("Microsoft Graph repeated a mail page; collection is incomplete. Retry the check.")
                        visited.add(url)
                        data=self._get(client,url,page_params)
                        if not isinstance(data, dict) or not isinstance(data.get("value"), list):
                            raise SourceError("Microsoft returned an invalid mail listing; collection is incomplete.")
                        for item in data["value"]:
                            if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"].strip():
                                raise SourceError("Microsoft returned an invalid message identity; collection is incomplete.")
                            try:
                                raw=_to_raw(item,folder)
                            except (ValueError, TypeError, KeyError, AttributeError) as exc:
                                raise SourceError("Microsoft returned invalid message data; collection is incomplete.") from exc
                            if raw.message_id in seen:continue
                            seen.add(raw.message_id)
                            count+=1
                            yield raw
                        url,page_params=data.get("@odata.nextLink"),None
                except SourceError as exc:
                    raise SourceError(f"{folder}: {exc}") from exc
                collection_status(f"Collected {count} message(s) from {folder}.")


def _to_raw(item: dict, folder: str = "Inbox") -> RawMessage:
    sender = ((item.get("from") or {}).get("emailAddress")) or {}
    body = item.get("body") or {}
    text = body.get("content") or item.get("bodyPreview") or ""

    received = item.get("receivedDateTime")
    dt = None
    if received:
        try:
            dt = datetime.fromisoformat(received.replace("Z", "+00:00"))
            dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        except ValueError:
            dt = None

    # internetMessageId is the cross-provider identity; the Graph id is a stable
    # per-mailbox fallback when a sender omitted the header.
    message_id = (item.get("internetMessageId") or "").strip()
    if not message_id:
        message_id = f"<graph-{item.get('id', '')}>"

    return RawMessage(
        message_id=message_id,
        is_read=item.get("isRead"),
        uid=str(item.get("id") or ""),
        folder=folder,
        from_addr=(sender.get("address") or "").lower(),
        from_name=sender.get("name") or "",
        subject=item.get("subject") or "(no subject)",
        date_utc=dt,
        text=text,
        original_html=text if body.get("contentType", "").lower() == "html" else None,
        calendar_data=graph_calendars(item),
        thread_id=item.get("conversationId"),
        references=message_references({h["name"].lower(): h.get("value", "") for h in item.get("internetMessageHeaders") or []}),
        provider_url=item.get("webLink"),
    )


def _retry_after(resp: httpx.Response) -> float | None:
    value = resp.headers.get("retry-after")
    if not value:
        return None
    try:
        return min(float(value), 60.0)
    except ValueError:
        return None


def _backoff(attempt: int) -> float:
    return min(2**attempt, 30) + random.uniform(0, 1)


def _calendar_booking(item: dict, calendar: dict) -> CalendarBooking:
    """Convert only event metadata returned in UTC by Microsoft Graph."""
    def instant(value: dict) -> datetime:
        raw = value.get("dateTime")
        if not raw:
            raise ValueError("missing event time")
        parsed = datetime.fromisoformat(raw.replace("Z","+00:00"))
        if parsed.tzinfo is None:
            if value.get("timeZone") not in ("UTC","Etc/UTC"):
                raise ValueError("calendar response did not honor the requested UTC timezone")
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    start = instant(item.get("start") or {})
    end = instant(item["end"]) if item.get("end",{}).get("dateTime") else None
    if end and end <= start:
        raise ValueError("event end must follow start")
    identity = str(item["id"])
    organizer = (item.get("organizer") or {}).get("emailAddress") or {}
    location = (item.get("location") or {}).get("displayName") or None
    from ..interviews import meeting_link, safe_url
    link = safe_url((item.get("onlineMeeting") or {}).get("joinUrl")) or safe_url(item.get("onlineMeetingUrl"))
    found, platform = meeting_link(link or location or "")
    provider = item.get("onlineMeetingProvider")
    if provider == "teamsForBusiness":
        platform = "Microsoft Teams"
    elif provider in ("skypeForBusiness","skypeForConsumer"):
        platform = "Skype"
    body = item.get("body") or {}
    description = body.get("content") or item.get("bodyPreview") or ""
    if body.get("contentType", "").lower() == "html":
        from ..normalize import _html_to_text
        description = _html_to_text(description)
    if not link and not found:
        found, described_platform = meeting_link(description)
        platform = described_platform or platform
    modified = item.get("lastModifiedDateTime")
    return CalendarBooking(provider_id="graph-event:"+identity,
        uid=item.get("iCalUId") or f"graph:{calendar['id']}:{identity}",
        title=item.get("subject") or "Meeting",start=start,end=end,
        recurrence_id=item.get("originalStart") or "",cancelled=bool(item.get("isCancelled")),
        location=location,meeting_url=link or found,meeting_platform=platform,
        organizer_name=organizer.get("name"),organizer_email=organizer.get("address"),
        participants=[a["emailAddress"]["address"] for a in item.get("attendees") or [] if (a.get("emailAddress") or {}).get("address")],
        updated_at=datetime.fromisoformat(modified.replace("Z","+00:00")) if modified else None,
        description=description,self_organized=item.get("isOrganizer") is True,
        attendees=[" ".join(filter(None, [a['emailAddress'].get('name'), a['emailAddress'].get('address')])) for a in item.get('attendees') or [] if isinstance(a.get('emailAddress'), dict)],
        calendar_name=calendar.get("name") or "",original_timezone=item.get("originalStartTimeZone") or "",show_as=item.get("showAs") or "busy",all_day=bool(item.get("isAllDay")),categories=[value for value in item.get("categories") or [] if isinstance(value,str)])
