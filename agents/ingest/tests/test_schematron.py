"""The plain-code half of the Schematron extractor: no Ollama, no network.

The model only copies text, so nearly every rule worth testing is an ordinary function. The
last tests run the whole extractor against a fake Ollama.
"""

import json
from datetime import date, time
from typing import Any
from zoneinfo import ZoneInfo

import httpx
import pytest

from greenroom_ingest import schematron
from greenroom_ingest.extract import ModelUnavailable
from greenroom_ingest.schematron import (
    SchematronExtractor,
    ShownEvent,
    card_dates,
    clean_html,
    event_cards,
    merge_repeats,
    parse_age,
    parse_shown_date,
    parse_shown_time,
    parse_status,
    performer_name,
    split_html,
    ticket_link,
    to_parsed_events,
)
from greenroom_ingest.structured import ParsedEvent, soup_of

TODAY = date(2026, 12, 7)
TZ = ZoneInfo("America/New_York")
PAGE = "https://venue.example.com/shows/"


def card(title: str, day: str, *extra: str, link: str = "") -> str:
    """One event as a listing page shows it. ``*extra`` collects any further arguments."""
    lines = "".join(f"<p>{line}</p>" for line in extra)
    button = f'<a href="{link}">Buy Tickets</a>' if link else ""
    return f"<div><div>{day}</div><div><h2>{title}</h2>{lines}</div>{button}</div>"


def read(html: str, *shown: ShownEvent) -> list[ParsedEvent]:
    return to_parsed_events(list(shown), html, PAGE, TODAY, TZ)


# ------------------------------------------------------------------------- dates and times


# parametrize runs the test once per tuple (≈ vitest's it.each).
@pytest.mark.parametrize(
    ("text", "expected", "year_shown"),
    [
        ("Dec 10", date(2026, 12, 10), False),
        ("Fri, Dec 11", date(2026, 12, 11), False),
        ("Dec 7", date(2026, 12, 7), False),  # today still counts as upcoming
        ("Dec 6", date(2027, 12, 6), False),  # yesterday's date means next year
        ("January 30th", date(2027, 1, 30), False),
        ("Sept. 4", date(2027, 9, 4), False),
        ("March 3, 2028", date(2028, 3, 3), True),
        ("2027-05-02", date(2027, 5, 2), True),
        ("5/2", date(2027, 5, 2), False),
        ("5/2/27", date(2027, 5, 2), True),
        ("Show 8 Feb 19", date(2027, 2, 19), False),  # "Show 8" isn't a month
    ],
)
def test_reads_a_shown_date(text: str, expected: date, year_shown: bool) -> None:
    assert parse_shown_date(text, TODAY) == (expected, year_shown)


@pytest.mark.parametrize("text", ["", "TBA", "Every Tuesday", "Feb 30", "13/45"])
def test_unreadable_dates_are_none(text: str) -> None:
    assert parse_shown_date(text, TODAY) is None


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Show: 9 pm", time(21, 0)),
        ("11:30 pm", time(23, 30)),
        ("10 a.m.", time(10, 0)),
        ("12 pm", time(12, 0)),
        ("12 AM", time(0, 0)),
        ("7:00 PM - 9:30 PM", time(19, 0)),
        ("13 pm", None),
        ("8", None),  # morning or evening? Don't guess
        (None, None),
    ],
)
def test_reads_a_shown_time(text: str | None, expected: time | None) -> None:
    assert parse_shown_time(text) == expected


def test_a_time_range_is_start_and_end_not_doors_and_show() -> None:
    shown = ShownEvent(title="Jam", date_text="Dec 17", show_time="9:30 PM", doors_time="7:00 PM")
    [ranged] = read(card("Jam", "Dec 17", "7:00 PM - 9:30 PM"), shown)
    assert (ranged.starts_at.time(), ranged.doors_at) == (time(19, 0), None)

    [labelled] = read(card("Jam", "Dec 17", "Doors 7:00 PM - Show 9:30 PM"), shown)
    assert labelled.starts_at.time() == time(21, 30)
    assert labelled.doors_at is not None
    assert labelled.doors_at.time() == time(19, 0)


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Jeff Sipe (ARU)", "Jeff Sipe"),
        ("Domocile Night 2", "Domocile"),
        ("Domocile - Night One", "Domocile"),
        ("(Sandy) Alex G", "(Sandy) Alex G"),  # brackets at the front belong to the name
        ("Late Night Radio", "Late Night Radio"),
        ("(hed)", "(hed)"),  # never strip a name down to nothing
    ],
)
def test_performer_names_lose_trailing_notes(text: str, expected: str) -> None:
    assert performer_name(text) == expected


def test_and_more_is_not_a_performer() -> None:
    html = card("Winter Jam", "Feb 6", "Radish, Morphine, Special Guests &amp; More")
    names = ["Radish", "Morphine", "Special Guests", "More"]
    [event] = read(html, ShownEvent(title="Winter Jam", date_text="Feb 6", performers=names))
    assert event.performers == ["Radish", "Morphine"]


def test_reads_age_and_status() -> None:
    assert parse_age("Ages 21 and up") == "21_plus"
    assert parse_age("18+") == "18_plus"
    assert parse_age("All Ages") == "all_ages"
    assert parse_age(None) == "unknown"
    assert parse_status("SOLD OUT") == "sold_out"
    assert parse_status("Canceled") == "cancelled"
    assert parse_status(None) == "scheduled"


# ------------------------------------------------------------------------------ card checks


def test_a_card_stops_before_the_next_event() -> None:
    html = card("Radish", "Feb 6") + card("Airshow", "Feb 9")
    [found] = event_cards(soup_of(f"<div>{html}</div>"), "radish", {"radish"})  # raises unless one
    assert "Feb 6" in found.get_text()
    assert "Feb 9" not in found.get_text()


def test_a_neighbours_date_is_corrected_from_the_card() -> None:
    html = card("Radish", "Feb 6") + card("Airshow", "Feb 9")
    [event] = read(html, ShownEvent(title="Airshow", date_text="Feb 6"))
    assert event.starts_at.date() == date(2027, 2, 9)


def test_cards_are_found_without_heading_tags_and_keep_prices_apart() -> None:
    def plain(title: str, day: str, note: str) -> str:
        return f"<div><p>{day}</p><a><div>{title}</div><div>{note}</div></a></div>"

    html = plain("Old-Time Jam", "Dec 9", "Free parking") + plain(
        "Utility Players", "Dec 12", "$10"
    )
    jam, players = read(
        html,
        ShownEvent(title="Old-Time Jam", date_text="Dec 9", price_text="$10"),  # its neighbour's
        ShownEvent(title="Utility Players", date_text="Dec 12", price_text="$10"),
    )
    assert jam.price_min is None
    assert (players.price_min, players.price_max) == (10, None)  # one price is not a range


def test_an_on_sale_date_never_replaces_the_show_date() -> None:
    html = card("Mike Love", "Mar 20", "On sale 12/15")
    soup = soup_of(html)
    assert card_dates(soup.div or soup, TODAY) == {date(2027, 3, 20), date(2026, 12, 15)}

    [event] = read(html, ShownEvent(title="Mike Love", date_text="Mar 20"))
    assert event.starts_at.date() == date(2027, 3, 20)


def test_an_age_limit_the_model_skipped_is_read_from_the_card() -> None:
    html = (
        card("Radish", "Feb 6", "Ages 18 and up")
        + card("Airshow", "Feb 9", "$21 at the door")  # a price, not an age
    )
    radish, airshow = read(
        html,
        ShownEvent(title="Radish", date_text="Feb 6"),
        ShownEvent(title="Airshow", date_text="Feb 9"),
    )
    assert (radish.age, airshow.age) == ("18_plus", "unknown")


def test_private_events_are_skipped() -> None:
    title = "Closed for a Private Event"
    assert read(card(title, "Feb 6"), ShownEvent(title=title, date_text="Feb 6")) == []


def test_the_same_title_on_two_nights_gets_each_nights_own_link() -> None:
    html = card("Billy Strings", "Feb 4", link="https://t.example/ticket/1") + card(
        "Billy Strings", "Feb 5", link="https://t.example/ticket/2"
    )
    events = read(
        html,
        ShownEvent(title="Billy Strings", date_text="Feb 4"),
        # The model gave the second night the first night's link.
        ShownEvent(
            title="Billy Strings", date_text="Feb 5", ticket_url="https://t.example/ticket/1"
        ),
    )
    assert [e.ticket_url for e in events] == [
        "https://t.example/ticket/1",
        "https://t.example/ticket/2",
    ]


def test_contests_and_sports_are_skipped() -> None:
    html = card("Winter Classic", "Jan 9", "Gymnastics championships") + card("Jazz", "Jan 10")
    events = read(
        html,
        ShownEvent(title="Winter Classic", date_text="Jan 9", kind="other"),
        ShownEvent(title="Jazz", date_text="Jan 10", kind="music"),
        ShownEvent(title="Jazz", date_text="Jan 10", kind="sports"),
    )
    assert [(e.title, e.starts_at.day) for e in events] == [("Jazz", 10)]


# --------------------------------------------------------------- nothing that isn't on the page


def test_made_up_links_are_dropped() -> None:
    made_up = "https://tickets.example/radish"
    html = card("Radish", "Feb 6") + f"<p>{made_up}</p>"  # as text, not as a link
    [event] = read(
        html,
        ShownEvent(title="Radish", date_text="Feb 6", ticket_url=made_up, event_url=made_up),
    )
    assert event.ticket_url is None
    assert event.identity == "radish|2027-02-06"


def test_made_up_titles_names_times_and_prices_are_dropped() -> None:
    html = card("Radish", "Feb 6", "Show: 9 pm")
    events = read(
        html,
        ShownEvent(title="The Beatles", date_text="Feb 6"),
        ShownEvent(
            title="Radish",
            date_text="Feb 6",
            show_time="9 pm",
            doors_time="8 pm",
            performers=["Radish", "Ringo Starr"],
            price_text="$25",
            age_text="All Ages",
            status_text="Sold Out",
        ),
    )
    [event] = events
    assert event.starts_at.time() == time(21, 0)
    assert event.doors_at is None
    assert event.performers == ["Radish"]
    assert (event.price_min, event.age, event.status) == (None, "unknown", "scheduled")


def test_no_time_on_the_page_is_marked_uncertain() -> None:
    [event] = read(card("Radish", "Feb 6"), ShownEvent(title="Radish", date_text="Feb 6"))
    assert event.starts_at.time() == time(20, 0)  # the placeholder
    assert event.uncertain_fields == ["startsAt"]


def test_prices_are_read_from_the_shown_text() -> None:
    html = card("Radish", "Feb 6", "$15 adv / $20.50 dos")
    [event] = read(
        html, ShownEvent(title="Radish", date_text="Feb 6", price_text="$15 adv / $20.50 dos")
    )
    assert (event.price_min, event.price_max, event.is_free) == (15, 20.5, False)


def test_ticket_link_is_found_by_text_or_address() -> None:
    by_text = soup_of(
        '<div><a href="/info">More</a><a href="https://x.example/1">Tickets</a></div>'
    )
    by_address = soup_of('<div><a href="https://ticketmaster.example/event/1"></a></div>')
    assert ticket_link(by_text) == "https://x.example/1"
    assert ticket_link(by_address) == "https://ticketmaster.example/event/1"
    assert ticket_link(soup_of('<div><a href="/info">More</a></div>')) is None


def test_an_event_shown_twice_is_merged_and_keeps_the_fuller_read() -> None:
    html = card("Radish", "Feb 6", "with Airshow", link="https://t.example/ticket/1")
    short = ShownEvent(title="Radish", date_text="Feb 6", performers=["Airshow"])
    full = ShownEvent(title="Radish", date_text="Feb 6", performers=["Radish", "Airshow"])
    other_night = card("Radish", "Feb 7")
    events = [
        *read(html, short),
        *read(html, full),
        *read(other_night, ShownEvent(title="Radish", date_text="Feb 7")),
    ]
    merged = merge_repeats(events)
    assert [e.starts_at.day for e in merged] == [6, 7]
    assert merged[0].performers == ["Radish", "Airshow"]


# ------------------------------------------------------------------- cleaning and splitting


def test_clean_html_drops_noise_and_makes_links_absolute() -> None:
    html = """<body><nav>Menu</nav><script>x()</script><!-- note --><div class="big"><div>
        <a href="/e/1" onclick="y()">Radish</a><a href="javascript:z()">Share</a><p></p>
        </div></div></body>"""
    cleaned = str(clean_html(soup_of(html), PAGE))
    assert '<a href="https://venue.example.com/e/1">Radish</a>' in cleaned
    for noise in ("Menu", "x()", "note", "class", "onclick", "javascript", "<p>"):
        assert noise not in cleaned


def test_a_header_inside_an_event_is_kept() -> None:
    html = "<header>Site menu</header><article><header><h3>The Dead South</h3></header></article>"
    cleaned = clean_html(soup_of(html), PAGE).get_text()
    assert "The Dead South" in cleaned
    assert "Site menu" not in cleaned


def test_split_html_keeps_every_event_whole() -> None:
    names = [f"Band {n}" for n in range(20)]
    root = clean_html(soup_of("".join(card(name, "Feb 6") for name in names)), PAGE)
    pieces = split_html(root, 300)

    assert len(pieces) > 1
    assert all(len(piece) <= 300 for piece in pieces)
    for name in names:  # title and closing tag in the same piece, once
        assert sum(f"<h2>{name}</h2>" in piece for piece in pieces) == 1


# ------------------------------------------------------------ the extractor, with a fake Ollama


def fake_ollama(monkeypatch: pytest.MonkeyPatch, handler: httpx.MockTransport) -> None:
    """Make the extractor's HTTP client talk to ``handler`` instead of the network."""
    real_client = httpx.AsyncClient

    def client(**options: Any) -> httpx.AsyncClient:
        return real_client(transport=handler, **options)

    # monkeypatch undoes this after the test (≈ vi.spyOn with automatic restore).
    monkeypatch.setattr(schematron.httpx, "AsyncClient", client)


@pytest.mark.anyio
async def test_extractor_asks_once_per_piece_and_adds_up_tokens(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests: list[dict[str, Any]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        requests.append(body)
        name = "Radish" if "Radish" in body["messages"][1]["content"] else "Airshow"
        listing = {"events": [{"title": name, "date_text": "Feb 6", "performers": [name]}]}
        return httpx.Response(
            200,
            json={
                "message": {"content": json.dumps(listing)},
                "prompt_eval_count": 100,
                "eval_count": 10,
            },
        )

    fake_ollama(monkeypatch, httpx.MockTransport(answer))
    html = card("Radish", "Feb 6") + card("Airshow", "Feb 6")
    extractor = SchematronExtractor(model="tiny", piece_chars=80)
    result = await extractor.extract("", PAGE, TODAY, TZ, html=html)

    assert [e.title for e in result.events] == ["Radish", "Airshow"]
    assert (result.model_id, result.input_tokens, result.output_tokens) == ("tiny", 200, 20)
    assert all(r["model"] == "tiny" and r["options"]["temperature"] == 0 for r in requests)


@pytest.mark.anyio
@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(404, json={"error": "model not found"}),
        httpx.Response(200, json={"message": {"content": '{"events": [{"title": "Rad'}}),
    ],
)
async def test_ollama_problems_become_model_unavailable(
    monkeypatch: pytest.MonkeyPatch, response: httpx.Response
) -> None:
    fake_ollama(monkeypatch, httpx.MockTransport(lambda _request: response))
    with pytest.raises(ModelUnavailable):
        await SchematronExtractor().extract("", PAGE, TODAY, TZ, html=card("Radish", "Feb 6"))
