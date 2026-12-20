"""The rhp-events calendar cards, on a trimmed copy of the plugin's markup."""

from datetime import date
from zoneinfo import ZoneInfo

from greenroom_ingest.rhp_events import events_from_rhp_cards, is_rhp_listing, same_place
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
