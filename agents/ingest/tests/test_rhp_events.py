"""The rhp-events calendar cards, on a trimmed copy of the plugin's markup."""

import json
from dataclasses import replace
from datetime import date
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from test_pipeline import SETTINGS, URL, DictFetcher, run_one

from greenroom_ingest.rhp_events import (
    ShowDetails,
    card_hash,
    events_from_rhp_cards,
    is_rhp_listing,
    read_show_page,
    same_place,
    with_details,
)
from greenroom_ingest.snapshots import MemorySnapshotStore
from greenroom_ingest.structured import soup_of

TZ = ZoneInfo("America/New_York")
TODAY = date(2026, 12, 20)


def card(
    slug: str,
    day: str,
    title: str,
    *,
    times: str = "Doors: 7 pm // Show: 8 pm",
    age: str = "All Ages",
    cost: str = "",
    cta: str = "on-sale",
    sub: str = "",
    place: str = "Grey Eagle Music Hall",
) -> str:
    url = f"https://venue.example.com/event/{slug}/grey-eagle/asheville-north-carolina/"
    cost_html = f'<span class="rhp-event__cost-text--list">{cost}</span>' if cost else ""
    return f"""
<div class="col-12 eventWrapper rhpSingleEvent py-4">
  <a class="url" href="{url}"><div id="eventDate" class="singleEventDate"> {day} </div></a>
  <a id="eventTitle" class="url" href="{url}"><h2 class="rhp-event__title--list"> {title} </h2></a>
  <h4 class="eventSubHeader rhp-event__subheader--list">{sub}</h4>
  <div class="col-12 eventAgeRestriction"> {age} </div>
  <div class="eventsColor eventDoorStartDate d-flex"> {times} </div>
  {cost_html}
  <a class="venueLink" href="https://venue.example.com/venue/x/">{place}</a>
  <span class="rhp-event-cta {cta}"><a href="https://www.etix.com/ticket/p/1/{slug}">Buy</a></span>
  <a href="{url}">More Info</a>
</div>"""


def month(name: str) -> str:
    return f"<span class='rhp-events-list-separator-month d-flex'><span>{name}</span></span>"


def page(*parts: str) -> str:
    # Phone and desktop layouts: the same cards twice.
    body = "".join(parts)
    return f"<html><body><div class='rhp-mobile-list'>{body}</div><div>{body}</div></body></html>"


PAGE = page(
    month("December 2026"),
    card(
        "trolley",
        "Mon, Dec 21",
        "Trolley La La La",
        times="Doors: 5 pm // Show: 6 pm",
        cost="$15.30",
        sub="ft. Brody Hunt + the Silent Knights",
    ),
    card(
        "mgu",
        "Wed, Dec 30",
        "Mountain Grass Unit",
        times="Show: 8 pm | Doors: 7 pm",
        age="Ages 18+",
        cta="sold-out",
        sub='<a href="https://a.example">Archers</a><br><a href="https://b.example">Creeper</a>',
    ),
    month("January 2027"),
    card("gizz", "Tue, Jan 12", "King Gizzard", place="Hellbender"),
    card(
        "brunch",
        "Sun, Jan 3",
        "Burlesque Brunch",
        times="Doors: 11:30 am",
        age="Ages 18 and up",
        cta="free",
    ),
    month("October 2027"),
    card("vaudeville", "Sun, Oct 24", "Asheville Vaudeville Brunch", cost="$25 - $35"),
)


def test_each_show_once_and_shows_elsewhere_left_out() -> None:
    events, elsewhere = events_from_rhp_cards(soup_of(PAGE), TZ, "The Grey Eagle", TODAY)
    assert [e.title for e in events] == [
        "Trolley La La La",
        "Mountain Grass Unit",
        "Burlesque Brunch",
        "Asheville Vaudeville Brunch",
    ]
    assert elsewhere == 1
    assert is_rhp_listing(soup_of(PAGE))


def test_a_card_says_when_what_and_how_much() -> None:
    trolley, mgu, brunch, vaudeville = events_from_rhp_cards(
        soup_of(PAGE), TZ, "The Grey Eagle", TODAY
    )[0]
    assert trolley.starts_at.isoformat() == "2026-12-21T18:00:00-05:00"
    assert trolley.doors_at is not None
    assert trolley.doors_at.hour == 17
    assert (trolley.price_min, trolley.price_max, trolley.is_free) == (15.30, 15.30, False)
    assert trolley.performers == ["Trolley La La La", "Brody Hunt", "the Silent Knights"]
    assert trolley.read_from.startswith("https://venue.example.com/event/trolley/")
    assert trolley.ticket_url == "https://www.etix.com/ticket/p/1/trolley"
    assert trolley.age == "all_ages"

    assert mgu.starts_at.hour == 20
    assert mgu.doors_at is not None
    assert mgu.doors_at.hour == 19
    assert (mgu.status, mgu.age) == ("sold_out", "18_plus")
    assert mgu.performers == ["Mountain Grass Unit", "Archers", "Creeper"]

    # Only doors given: they stand in for the start, flagged as unsure.
    assert brunch.starts_at.isoformat() == "2027-01-03T11:30:00-05:00"
    assert (brunch.uncertain_fields, brunch.is_free, brunch.performers) == (["startsAt"], True, [])

    # The month heading gives the year, even for a date ten months away.
    assert vaudeville.starts_at.date() == date(2027, 10, 24)
    assert (vaudeville.price_min, vaudeville.price_max) == (25.0, 35.0)


def test_without_a_heading_the_next_such_date_is_meant() -> None:
    bare = page(card("a", "Fri, Jan 8", "Later"), card("b", "Tue, Dec 22", "Sooner"))
    later, sooner = events_from_rhp_cards(soup_of(bare), TZ, None, TODAY)[0]
    assert (later.starts_at.year, sooner.starts_at.year) == (2027, 2026)


def test_same_place() -> None:
    assert same_place("Grey Eagle Music Hall - Special Event", "The Grey Eagle")
    assert same_place("The Orange Peel", "The Orange Peel")
    assert not same_place("Hellbender", "The Orange Peel")


def test_a_venues_own_rooms_are_the_venue() -> None:
    assert same_place("The One Stop", "Asheville Music Hall")
    assert same_place("Pulp", "The Orange Peel")
    # Only for the venue the room is in.
    assert not same_place("The One Stop", "The Orange Peel")
    assert not same_place("Pulp", "The Grey Eagle")


# ------------------------------------------------------------------ the shows' own pages


def show_page(description: str, *, notes: str = "", address: str = "185 Clingman Ave") -> str:
    """A trimmed "More Info" page: the plugin's thin JSON-LD and its description block."""
    ld = {
        "@context": "http://schema.org",
        "@type": "Event",
        "name": "Show",
        "startDate": "2026-12-21T18:00:00-0500",
        "location": {"@type": "Place", "name": "Grey Eagle", "address": address},
        "offers": {"@type": "Offer", "price": 0},
    }
    return f"""<html><head><script type="application/ld+json">{json.dumps(ld)}</script></head>
<body><div class="singleEventDetails">
  <div class="col-12 rhp-event-header"><span id="eventTitle">Show</span></div>
  <div class="rhp-event-notes-box">{notes}</div>
  <div class="col-sm-12 px-0 singleEventDescription emptyDesc">{description}</div>
</div></body></html>"""


TROLLEY_TEXT = """
<div class="x1">Trolley La La La, then <span class="il">live</span> music back at the Eagle!</div>
<div><ul><li>- ALL AGES // DOORS 5:00PM</li><li>- FIRST TROLLEY AT 6PM /$20</li></ul></div>
<div>-SEATED SHOW<br/>Bring cash &amp; tip.</div><div> </div>
"""


def test_a_show_page_gives_its_description_line_by_line() -> None:
    details = read_show_page(soup_of(show_page(TROLLEY_TEXT)))
    assert details.description == (
        "Trolley La La La, then live music back at the Eagle!\n"
        "- ALL AGES // DOORS 5:00PM\n"
        "- FIRST TROLLEY AT 6PM /$20\n"
        "-SEATED SHOW\n"
        "Bring cash & tip."
    )
    assert details.venue_address == "185 Clingman Ave"
    assert details.age == "all_ages"  # from the description, as the notes say nothing


def test_an_empty_description_is_none() -> None:
    details = read_show_page(soup_of(show_page("\n  ", notes="Ages 21+")))
    assert (details.description, details.age) == (None, "21_plus")


def test_a_card_keeps_what_it_says_and_takes_the_rest_from_its_page() -> None:
    trolley = events_from_rhp_cards(soup_of(PAGE), TZ, "The Grey Eagle", TODAY)[0][0]
    before = card_hash(trolley)
    with_details(trolley, ShowDetails("About the trolley.", "185 Clingman Ave", "21_plus"))
    assert (trolley.description, trolley.venue_address) == (
        "About the trolley.",
        "185 Clingman Ave",
    )
    assert trolley.age == "all_ages"  # the card said so
    # The same card gives the same hash on every run.
    again = events_from_rhp_cards(soup_of(PAGE), TZ, "The Grey Eagle", TODAY)[0][0]
    assert card_hash(again) == before
    assert ShowDetails.from_json(ShowDetails("a", None, "18_plus").to_json()).age == "18_plus"


# -------------------------------------------- the pipeline: open only new or changed pages

SITE = '<meta property="og:site_name" content="The Grey Eagle">'
TROLLEY = card("trolley", "Mon, Dec 21", "Trolley La La La", cost="$15.30")
MGU = card("mgu", "Wed, Dec 30", "Mountain Grass Unit", age="Ages 18+")
BRUNCH = card("brunch", "Sun, Jan 3", "Burlesque Brunch", times="Doors: 11:30 am")


def listing(*cards: str) -> str:
    return page(SITE, month("December 2026"), *cards)


def show_url(slug: str) -> str:
    return f"https://venue.example.com/event/{slug}/grey-eagle/asheville-north-carolina/"


SHOW_PAGES = {
    show_url(slug): show_page(f"<p>All about {slug}.</p>") for slug in ("trolley", "mgu", "brunch")
}


# Opening shows' own pages is off by default; these tests turn it on.
WITH_PAGES = replace(SETTINGS, max_show_pages=80)


def opened(fetcher: DictFetcher) -> list[str]:
    return [url.split("/")[4] for url in fetcher.requested if url != URL]


def descriptions(result: Any) -> dict[str, str | None]:
    return {c.title: c.description for c in result.candidates}


@pytest.mark.anyio
async def test_the_first_pass_opens_every_show_page() -> None:
    store = MemorySnapshotStore()
    fetcher = DictFetcher({URL: listing(TROLLEY, MGU)} | SHOW_PAGES)
    result, _ = await run_one(fetcher, store=store, settings=WITH_PAGES)
    assert (result.status, result.method) == ("submitted", "rhp_cards")
    assert opened(fetcher) == ["trolley", "mgu"]  # soonest first
    assert descriptions(result) == {
        "Trolley La La La": "All about trolley.",
        "Mountain Grass Unit": "All about mgu.",
    }
    assert result.candidates[0].venue.address == "185 Clingman Ave"
    # The show's link is its own page; the evidence kept is the calendar its card was read from.
    assert str(result.candidates[0].source.url) == show_url("trolley")
    assert result.candidates[0].source.snapshot_key == result.snapshot_key


@pytest.mark.anyio
async def test_unchanged_cards_reuse_what_their_pages_said() -> None:
    store = MemorySnapshotStore()
    await run_one(
        DictFetcher({URL: listing(TROLLEY, MGU)} | SHOW_PAGES), store=store, settings=WITH_PAGES
    )

    # A new show and a changed card (now sold out): only those two pages are opened.
    sold_out = MGU.replace("rhp-event-cta on-sale", "rhp-event-cta sold-out")
    fetcher = DictFetcher({URL: listing(TROLLEY, sold_out, BRUNCH)} | SHOW_PAGES)
    result, _ = await run_one(fetcher, store=store, settings=WITH_PAGES)
    assert opened(fetcher) == ["mgu", "brunch"]
    assert descriptions(result)["Trolley La La La"] == "All about trolley."

    # Forced, with nothing changed: no show page at all.
    fetcher = DictFetcher({URL: listing(TROLLEY, sold_out, BRUNCH)} | SHOW_PAGES)
    result, _ = await run_one(fetcher, store=store, settings=replace(WITH_PAGES, force=True))
    assert opened(fetcher) == []
    assert len([d for d in descriptions(result).values() if d]) == 3


@pytest.mark.anyio
async def test_cards_are_submitted_when_a_show_page_fails_and_it_is_tried_again() -> None:
    store = MemorySnapshotStore()
    pages = {URL: listing(TROLLEY, MGU), show_url("trolley"): SHOW_PAGES[show_url("trolley")]}
    result, _ = await run_one(
        DictFetcher(pages), store=store, settings=WITH_PAGES
    )  # mgu's page is a 404
    assert (result.status, result.submitted) == ("submitted", 2)
    assert descriptions(result) == {
        "Trolley La La La": "All about trolley.",
        "Mountain Grass Unit": None,
    }
    assert result.content_hash.endswith("-partial")

    # Same calendar next time: not skipped as unchanged, and only the failed page is opened.
    fetcher = DictFetcher({URL: listing(TROLLEY, MGU)} | SHOW_PAGES)
    again, _ = await run_one(fetcher, store=store, settings=WITH_PAGES)
    assert (again.status, opened(fetcher)) == ("submitted", ["mgu"])
    assert not again.content_hash.endswith("-partial")

    third, _ = await run_one(
        DictFetcher({URL: listing(TROLLEY, MGU)}), store=store, settings=WITH_PAGES
    )
    assert third.status == "unchanged"


@pytest.mark.anyio
async def test_pages_over_the_cap_wait_for_the_next_pass() -> None:
    store = MemorySnapshotStore()
    capped = replace(SETTINGS, max_show_pages=2)
    cards = listing(TROLLEY, MGU, BRUNCH)
    fetcher = DictFetcher({URL: cards} | SHOW_PAGES)
    result, _ = await run_one(fetcher, store=store, settings=capped)
    assert opened(fetcher) == ["trolley", "mgu"]
    assert "1 show pages left for the next pass" in result.notes

    fetcher = DictFetcher({URL: cards} | SHOW_PAGES)
    result, _ = await run_one(fetcher, store=store, settings=capped)
    assert opened(fetcher) == ["brunch"]
    assert all(descriptions(result).values())


@pytest.mark.anyio
async def test_by_default_no_show_page_is_opened() -> None:
    store = MemorySnapshotStore()
    fetcher = DictFetcher({URL: listing(TROLLEY, MGU)} | SHOW_PAGES)
    result, _ = await run_one(fetcher, store=store)
    assert (result.status, result.submitted) == ("submitted", 2)
    assert opened(fetcher) == []
    assert descriptions(result) == {"Trolley La La La": None, "Mountain Grass Unit": None}
    # Nothing is left waiting, so an unchanged calendar is skipped next time.
    again, _ = await run_one(fetcher, store=store)
    assert again.status == "unchanged"
