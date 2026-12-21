import pytest

from job_discovery.boards import BoardRef, UnsupportedUrl, api_url, extract_boards, parse_board_line, parse_board_url


@pytest.mark.parametrize("url,expected", [
    ("https://boards.greenhouse.io/Stripe", BoardRef("greenhouse", "Stripe")),
    ("https://boards.greenhouse.io/stripe/jobs/123456", BoardRef("greenhouse", "stripe", "123456")),
    ("https://job-boards.greenhouse.io/AcmeCo/jobs/42?gh_src=x", BoardRef("greenhouse", "AcmeCo", "42")),
    ("job-boards.greenhouse.io/acme", BoardRef("greenhouse", "acme")),
    ("https://boards.greenhouse.io/embed/job_app?for=acme&token=987", BoardRef("greenhouse", "acme", "987")),
    ("https://jobs.ashbyhq.com/Notion", BoardRef("ashby", "Notion")),
    ("https://jobs.ashbyhq.com/ramp/0b5b1c0e-9f7a-4d55-a0c1-1a2b3c4d5e6f/application",
     BoardRef("ashby", "ramp", "0b5b1c0e-9f7a-4d55-a0c1-1a2b3c4d5e6f")),
    ("HTTPS://JOBS.ASHBYHQ.COM/Linear", BoardRef("ashby", "Linear")),
])
def test_supported_patterns_keep_board_case(url, expected):
    assert parse_board_url(url) == expected


@pytest.mark.parametrize("url", ["https://www.linkedin.com/jobs/view/1", "https://jobs.lever.co/acme", "https://acme.wd1.myworkdayjobs.com/x",
                                 "https://job-boards.eu.greenhouse.io/acme", "https://evil.greenhouse.io.example.com/acme"])
def test_other_hosts_are_unsupported(url):
    with pytest.raises(UnsupportedUrl):
        parse_board_url(url)


@pytest.mark.parametrize("url", ["https://boards.greenhouse.io/", "https://boards.greenhouse.io/..%2Fv1", "https://jobs.ashbyhq.com/a%20b",
                                 "ftp://jobs.ashbyhq.com/acme", "https://user:pw@jobs.ashbyhq.com/acme",
                                 "https://jobs.ashbyhq.com:8443/acme", "https://boards.greenhouse.io/embed", "not a url"])
def test_malformed_or_unsafe_urls_are_rejected(url):
    with pytest.raises(ValueError):
        parse_board_url(url)


def test_api_urls_use_fixed_hosts_and_validated_ids():
    assert api_url(BoardRef("greenhouse", "AcmeCo")) == "https://boards-api.greenhouse.io/v1/boards/AcmeCo/jobs?content=true"
    assert api_url(BoardRef("ashby", "Notion")) == "https://api.ashbyhq.com/posting-api/job-board/Notion?includeCompensation=true"
    with pytest.raises(ValueError):
        api_url(BoardRef("ashby", "../../admin"))
    with pytest.raises(ValueError):
        api_url(BoardRef("greenhouse", "acme?x=1"))


def test_shorthand_lines():
    assert parse_board_line("greenhouse:Acme") == BoardRef("greenhouse", "Acme")
    assert parse_board_line("Ashby: Notion") == BoardRef("ashby", "Notion")


def test_text_and_csv_import_reports_honest_counts():
    text = """
    https://boards.greenhouse.io/acme/jobs/1
    https://boards.greenhouse.io/acme/jobs/2, https://jobs.ashbyhq.com/Notion
    https://jobs.lever.co/other
    https://boards.greenhouse.io/
    """
    result = extract_boards(text)
    assert set(result.boards) == {("greenhouse", "acme"), ("ashby", "Notion")}
    assert result.applications == {("greenhouse", "acme", "1"), ("greenhouse", "acme", "2")}
    assert (result.seen, result.supported, result.unsupported, result.invalid) == (5, 3, 1, 1)
    assert result.unsupported_hosts == {"jobs.lever.co": 1}

    csv_text = 'company,url\nAcme,https://job-boards.greenhouse.io/Acme\nNotion,"ashby:notion"\nX,hello\n'
    result = extract_boards(csv_text, fmt="csv")
    assert set(result.boards) == {("greenhouse", "Acme"), ("ashby", "notion")}
