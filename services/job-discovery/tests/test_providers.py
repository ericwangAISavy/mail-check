import asyncio
import json

import httpx
import pytest

from job_discovery.boards import BoardRef
from job_discovery.providers import ProviderError, fetch_snapshot, parse_ashby, parse_greenhouse, retry_after_seconds, sanitize_html

GH = BoardRef("greenhouse", "Acme")
ASHBY = BoardRef("ashby", "Notion")


def greenhouse_job(job_id=1, title="Software Engineer", **extra):
    job = {"id": job_id, "title": title, "updated_at": "2026-12-20T10:00:00-05:00",
           "location": {"name": "Remote - US"}, "absolute_url": f"https://job-boards.greenhouse.io/acme/jobs/{job_id}",
           "content": "&lt;p&gt;Build things&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;", "departments": [{"name": "Engineering"}],
           "offices": [], "company_name": "Acme Inc"}
    job.update(extra)
    return job


def test_greenhouse_normalisation_keeps_dates_distinct():
    snapshot = parse_greenhouse(GH, {"jobs": [greenhouse_job(first_published="2026-12-01T00:00:00Z"), greenhouse_job(2, "Data Intern")],
                                     "meta": {"total": 2}})
    assert snapshot.complete and snapshot.company_name == "Acme Inc"
    first, second = snapshot.postings
    assert first.published_at == pytest.approx(1796083200)
    assert first.source_updated_at is not None and first.source_updated_at != first.published_at
    # updated_at is never used as the publication date
    assert second.published_at is None and second.source_updated_at is not None
    assert first.workplace == "remote" and first.department == "Engineering"
    assert first.description_html == "<p>Build things</p>"
    assert second.employment_type == "internship"


def test_greenhouse_incomplete_snapshots():
    assert not parse_greenhouse(GH, {"jobs": [greenhouse_job()], "meta": {"total": 3}}).complete
    assert not parse_greenhouse(GH, {"jobs": [{"title": "missing id"}]}).complete
    assert not parse_greenhouse(GH, {"error": "nope"}).complete


def test_ashby_excludes_unlisted_and_reads_compensation():
    payload = {"jobs": [
        {"id": "0B5B1C0E-9F7A-4D55-A0C1-1A2B3C4D5E6F", "title": "Backend Engineer", "location": "New York",
         "secondaryLocations": [{"location": "San Francisco"}], "workplaceType": "Hybrid", "employmentType": "FullTime",
         "isListed": True, "publishedAt": "2026-12-10T12:00:00.000+00:00", "jobUrl": "https://jobs.ashbyhq.com/Notion/x",
         "applyUrl": "https://jobs.ashbyhq.com/Notion/x/application", "descriptionHtml": '<p onclick="x()">Hi <a href="javascript:alert(1)">a</a></p>',
         "compensation": {"compensationTierSummary": "$150K – $200K"}, "department": "Eng", "team": "Platform"},
        {"id": "hidden", "title": "Secret Role", "isListed": False},
    ]}
    snapshot = parse_ashby(ASHBY, payload)
    assert snapshot.complete and len(snapshot.postings) == 1
    posting = snapshot.postings[0]
    assert posting.external_id == "0b5b1c0e-9f7a-4d55-a0c1-1a2b3c4d5e6f"
    assert posting.location == "New York; San Francisco" and posting.workplace == "hybrid"
    assert posting.employment_type == "full_time" and posting.compensation == "$150K – $200K"
    assert "onclick" not in posting.description_html and "javascript" not in posting.description_html
    assert posting.apply_url.endswith("/application")
    assert snapshot.warnings == ["1 unlisted postings excluded."]
    assert posting.company == "Notion" and snapshot.company_name == "Notion"
    assert parse_ashby(BoardRef("ashby", "acme-labs"), {"jobs": []}).company_name == "Acme Labs"


def test_sanitizer_keeps_safe_links():
    html = sanitize_html('<a href="https://example.com" target="_blank">x</a><img src=x onerror=alert(1)><iframe src="https://e"></iframe>')
    assert 'href="https://example.com"' in html and "noopener" in html
    assert "img" not in html and "iframe" not in html


def test_retry_after_parsing():
    assert retry_after_seconds("120", 0) == 120
    assert retry_after_seconds("Wed, 21 Oct 2015 07:28:00 GMT", 1445412480) == 0
    assert retry_after_seconds("soon", 0) is None


def run_fetch(handler, ref=GH, max_bytes=1_000_000):
    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=False) as client:
            return await fetch_snapshot(client, ref, max_bytes=max_bytes, now=0)
    return asyncio.run(go())


def test_fetch_requests_only_the_fixed_api_url():
    seen = []

    def handler(request):
        seen.append(str(request.url))
        return httpx.Response(200, json={"jobs": [greenhouse_job()], "meta": {"total": 1}})
    snapshot, status = run_fetch(handler)
    assert status == 200 and len(snapshot.postings) == 1
    assert seen == ["https://boards-api.greenhouse.io/v1/boards/Acme/jobs?content=true"]


@pytest.mark.parametrize("response,check", [
    (httpx.Response(404), lambda e: e.not_found),
    (httpx.Response(429, headers={"Retry-After": "30"}), lambda e: e.status == 429 and e.retry_after == 30),
    (httpx.Response(503), lambda e: e.status == 503),
    (httpx.Response(302, headers={"Location": "https://evil.example"}), lambda e: e.status == 302),
    (httpx.Response(200, content=b"not json"), lambda e: "malformed" in str(e)),
])
def test_fetch_errors(response, check):
    with pytest.raises(ProviderError) as info:
        run_fetch(lambda request: response)
    assert check(info.value)


def test_fetch_caps_response_size():
    body = json.dumps({"jobs": [greenhouse_job(i) for i in range(50)]}).encode()
    with pytest.raises(ProviderError, match="too large"):
        run_fetch(lambda request: httpx.Response(200, content=body), max_bytes=1000)
