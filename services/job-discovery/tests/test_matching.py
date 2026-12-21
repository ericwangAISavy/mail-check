import pytest

from job_discovery.matching import clean_keywords, keyword_matches, title_matches, tokens


@pytest.mark.parametrize("title", ["Internal Tools Engineer", "International Sales Manager", "Internals Platform Lead"])
def test_intern_does_not_exclude_internal_or_international(title):
    assert title_matches(title, [], ["Intern"])


@pytest.mark.parametrize("title", ["Software Engineer Intern", "Intern, Data", "Summer Interns 2027", "Engineering Intern (Remote)"])
def test_intern_excludes_real_internships(title):
    assert not title_matches(title, [], ["Intern"])


@pytest.mark.parametrize("title", ["Paid Media Manager", "Retail Associate", "Email Specialist", "Maintenance Lead"])
def test_ai_does_not_match_inside_words(title):
    assert not keyword_matches("AI", title)


@pytest.mark.parametrize("title", ["AI Engineer", "Engineer, AI/ML", "Applied AI Researcher", "Head of A.I.", "AI-Platform Lead"])
def test_ai_matches_whole_token(title):
    assert keyword_matches("AI", title)


@pytest.mark.parametrize("keyword,title", [
    ("C++", "Senior C++ Developer"),
    ("C#", "C# / .NET Engineer"),
    (".NET", "C# / .NET Engineer"),
    (".NET", "ASP.NET Developer"),
    ("Node.js", "Backend Engineer (Node.js)"),
    ("F#", "F# Engineer"),
])
def test_technical_punctuation_is_preserved(keyword, title):
    assert keyword_matches(keyword, title)


@pytest.mark.parametrize("keyword,title", [("C", "C++ Developer"), ("C++", "C Developer"), ("C#", "C Developer"), ("Node", "Node.js Engineer")])
def test_technical_tokens_do_not_bleed(keyword, title):
    assert not keyword_matches(keyword, title)


@pytest.mark.parametrize("keyword", ["frontend", "front-end", "front end", "Front End"])
@pytest.mark.parametrize("title", ["Frontend Engineer", "Front-End Engineer", "Front End Engineer"])
def test_hyphen_and_compound_normalisation(keyword, title):
    assert keyword_matches(keyword, title)


def test_phrases_and_plurals():
    assert keyword_matches("machine learning", "Machine-Learning Engineer")
    assert keyword_matches("engineer", "Software Engineers")
    assert keyword_matches("data scientist", "Senior Data Scientists")
    assert not keyword_matches("machine learning", "Learning Machine Operator")
    assert not keyword_matches("engineer", "Engineering Manager")


def test_exclusions_win_over_inclusions():
    assert not title_matches("Senior Software Engineer", ["software engineer"], ["senior"])
    assert title_matches("Software Engineer", ["software engineer"], ["senior"])
    assert not title_matches("Product Designer", ["engineer"], [])
    assert title_matches("Product Designer", [], [])


def test_tokens_and_keyword_cleaning():
    assert tokens("Sr. Backend Engineer.") == ("sr", "backend", "engineer")
    assert clean_keywords(["  Python ", "python", "", "Go"]) == ["Python", "Go"]
    with pytest.raises(ValueError):
        clean_keywords([f"k{i}" for i in range(51)])
