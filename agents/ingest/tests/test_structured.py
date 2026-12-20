"""Reading events from JSON-LD and iCal, and the page helpers around them."""

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from greenroom_ingest.structured import (
    age_from_text,
    clean_text,
    doors_from_text,
    event_detail_links,
    events_from_ical,
    events_from_jsonld,
    events_from_page_jsonld,
    ical_links,
    is_not_a_show,
    page_text_with_links,
    site_name,
    soup_of,
)

TZ = ZoneInfo("America/New_York")
LISTING = "https://venue.example.com/calendar/"

EVENT_PAGE = """
<html><head>
<meta property="og:site_name" content="The Example Room">
<script type="application/ld+json">
{"@context": "https://schema.org", "@graph": [
  {"@type": "Organization", "name": "The Example Room"},
  {"@type": "MusicEvent", "name": "The Static Orchards &amp; Friends",
   "startDate": "2027-02-12T21:00:00-0500", "doorTime": "2027-02-12T20:00:00-05:00",
   "url": "https://venue.example.com/event/static-orchards/",
   "eventStatus": "https://schema.org/EventScheduled",
   "performer": [{"@type": "MusicGroup", "name": "The Static Orchards"}, "Juniper Kite"],
   "location": {"@type": "Place", "name": "The Example Room",
                "address": {"streetAddress": "100 Example St", "addressLocality": "Asheville"}},
   "offers": [{"@type": "Offer", "lowPrice": "15", "highPrice": "$20.00",
               "url": "https://tickets.example.com/123"}]}
]}
</script>
<script type="application/ld+json">{ not json </script>
</head><body><header>21+ bar menu</header><main>All Ages show</main></body></html>
"""


def test_reads_a_jsonld_event_with_graph_offers_and_performers() -> None:
    events = events_from_page_jsonld(soup_of(EVENT_PAGE), LISTING, TZ, single_event_page=True)

    assert len(events) == 1  # the broken JSON-LD block is ignored, not fatal
    event = events[0]
    assert event.title == "The Static Orchards & Friends"  # HTML entities decoded
    assert event.starts_at == datetime.fromisoformat("2027-02-12T21:00:00-05:00")
    assert event.doors_at == datetime.fromisoformat("2027-02-12T20:00:00-05:00")
    assert event.performers == ["The Static Orchards", "Juniper Kite"]
    assert (event.price_min, event.price_max) == (15.0, 20.0)
    assert event.ticket_url == "https://tickets.example.com/123"
    assert event.venue_address == "100 Example St, Asheville"
    # Age comes from the page's main text; the header's "21+" is not about this show.
    assert event.age == "all_ages"
    assert event.uncertain_fields == []


def test_price_zero_is_not_free_and_date_only_start_is_uncertain() -> None:
    page = """<script type="application/ld+json">
    {"@type": "Event", "name": "Open Jam", "startDate": "2027-03-01",
     "offers": {"price": 0}}</script>"""
    (event,) = events_from_page_jsonld(soup_of(page), LISTING, TZ)  # unpack a 1-item list

    assert event.is_free is False
    assert event.price_min is None
    assert event.uncertain_fields == ["startsAt"]
    assert event.starts_at.tzinfo is not None


def test_age_from_text() -> None:
    assert age_from_text("ALL AGES 6PM DOORS") == "all_ages"
    assert age_from_text("21+ with valid ID") == "21_plus"
    assert age_from_text("18 and over") == "18_plus"
    assert age_from_text("Doors at 8") == "unknown"
    assert age_from_text(None) == "unknown"


ICAL = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:abc-1@venue.example.com
DTSTART;TZID=America/New_York:20270502T190000
DTEND;TZID=America/New_York:20270502T230000
SUMMARY:The Dead Rabbits
DESCRIPTION:All ages. Rain or shine.
URL:https://venue.example.com/event/dead-rabbits/
END:VEVENT
BEGIN:VEVENT
UID:rink@venue.example.com
DTSTART;VALUE=DATE:20261120
DTEND;VALUE=DATE:20270119
SUMMARY:Holiday Ice Rink
END:VEVENT
END:VCALENDAR
"""


def test_reads_ical_and_skips_multi_day_seasons() -> None:
    events = events_from_ical(ICAL, "https://venue.example.com/?ical=1", TZ)

    assert [e.title for e in events] == ["The Dead Rabbits"]
    # Known by its page, like a JSON-LD event, so both ways of reading it give one key.
    assert events[0].identity == "https://venue.example.com/event/dead-rabbits/"
    assert events[0].starts_at.isoformat() == "2027-05-02T19:00:00-04:00"  # EDT in May
    assert events[0].age == "all_ages"
    assert events[0].ticket_url is None  # an event page is not a ticket link


# Shaped like the Events Manager feed at jackofthewood.com/events.ics: a calendar-level TZID,
# an all-day entry that also has a TZID, HTML entities escaped once more for iCal ("&amp\;"),
# and a series whose dates all link to one page.
EVENTS_MANAGER_ICAL = """BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//wp-events-plugin.com//7.10.2//EN
TZID:America/New_York
X-WR-TIMEZONE:America/New_York
BEGIN:VEVENT
UID:12213@venue.example.com
DTSTART;TZID=America/New_York;VALUE=DATE:20261225
DTEND;TZID=America/New_York;VALUE=DATE:20261226
URL:https://venue.example.com/events/closed-for-christmas-5/
SUMMARY:CLOSED for CHRISTMAS
END:VEVENT
BEGIN:VEVENT
UID:12300@venue.example.com
DTSTART;TZID=America/New_York:20261231T210000
DTEND;TZID=America/New_York:20270101T010000
URL:https://venue.example.com/events/new-years-party/
SUMMARY:New Years Party Featuring Adrianne Blanks &amp; the Oracles
DESCRIPTION:\\nDancing &amp\\; a champagne toast\\, all night!\\n\\n
END:VEVENT
BEGIN:VEVENT
UID:12401@venue.example.com
DTSTART;TZID=America/New_York:20270106T170000
URL:https://venue.example.com/events/old-time-jam/
SUMMARY:OLD-TIME JAM
END:VEVENT
BEGIN:VEVENT
UID:12402@venue.example.com
DTSTART;TZID=America/New_York:20270113T170000
URL:https://venue.example.com/events/old-time-jam/
SUMMARY:OLD-TIME JAM
END:VEVENT
BEGIN:VTIMEZONE
TZID:America/New_York
BEGIN:STANDARD
DTSTART:20261101T010000
TZOFFSETFROM:-0400
TZOFFSETTO:-0500
TZNAME:EST
END:STANDARD
END:VTIMEZONE
END:VCALENDAR
"""


def test_reads_an_events_manager_feed() -> None:
    closed, party, jam1, jam2 = events_from_ical(EVENTS_MANAGER_ICAL, LISTING, TZ)

    # VALUE=DATE with a TZID is still a whole day, not a midnight show.
    assert closed.starts_at.isoformat() == "2026-12-25T00:00:00-05:00"
    assert closed.uncertain_fields == ["startsAt"]
    assert is_not_a_show(closed.title)

    assert party.title == "New Years Party Featuring Adrianne Blanks & the Oracles"
    assert party.description == "Dancing & a champagne toast, all night!"
    assert party.starts_at.isoformat() == "2026-12-31T21:00:00-05:00"
    assert party.ends_at is not None
    assert party.ends_at.isoformat() == "2027-01-01T01:00:00-05:00"
    assert party.identity == "https://venue.example.com/events/new-years-party/"

    # Two dates on one page: the page can't tell them apart, so each keeps its own UID.
    assert (jam1.identity, jam2.identity) == ("12401@venue.example.com", "12402@venue.example.com")


def test_events_manager_sites_get_their_unlinked_feed() -> None:
    plugin_css = '<link rel="stylesheet" href="/wp-content/plugins/events-manager/em.min.css">'
    feed = "https://venue.example.com/events.ics"
    assert ical_links(soup_of(plugin_css), LISTING) == [feed]
    # A linked feed comes first; the plugin's own is only a fallback, and listed once.
    linked = '<a href="https://venue.example.com/feeds/shows.ics">iCal</a>'
    assert ical_links(soup_of(linked + plugin_css), LISTING) == [
        "https://venue.example.com/feeds/shows.ics",
        feed,
    ]
    assert ical_links(soup_of(f'<a href="{feed}">x</a>' + plugin_css), LISTING) == [feed]
    # Other plugins, or a page without one, get no guess.
    other = '<script src="/wp-content/plugins/the-events-calendar/x.js"></script>'
    assert ical_links(soup_of(other), LISTING) == []


def test_finds_feeds_and_event_links_on_the_listing() -> None:
    page = """
    <link rel="alternate" type="text/calendar" href="/calendar/?ical=1">
    <a href="/event/one/venue/asheville/?utm=x">One</a>
    <a href="/event/one/venue/asheville/">One again</a>
    <a href="https://venue.example.com/events/two/">Two</a>
    <a href="/events/">All events</a>
    <a href="/event/feed/">Feed</a>
    <a href="https://other.example.com/event/three/">Elsewhere</a>
    <a href="webcal://venue.example.com/?ical=1">Subscribe</a>
    """
    soup = soup_of(page)

    assert ical_links(soup, LISTING) == ["https://venue.example.com/calendar/?ical=1"]
    assert event_detail_links(soup, LISTING) == [
        "https://venue.example.com/event/one/venue/asheville/",
        "https://venue.example.com/events/two/",
    ]


def test_page_text_with_links_and_site_name() -> None:
    soup = soup_of(EVENT_PAGE + '<a href="/tickets/9">Buy tickets</a>')

    assert "Buy tickets <https://venue.example.com/tickets/9>" in page_text_with_links(
        soup, LISTING
    )
    assert site_name(soup) == "The Example Room"


BARE_EVENT_PAGE = """
<html><head><script type="application/ld+json">
{"@type": "Event", "name": "Night Heron", "startDate": "2027-03-05T20:00:00-05:00",
 "performer": "Organization", "offers": {"@type": "Offer", "price": 0}}
</script></head>
<body><main>
<h1>Night Heron</h1><p>Friday, March 5</p><p>Doors: 7 pm // Show: 8 pm</p>
<p>$18 to $22</p><p>18 and over</p>
<p>Next week: doors 5 pm for the $5 brunch.</p>
</main></body></html>
"""


def test_event_page_text_fills_gaps_in_its_jsonld() -> None:
    [event] = events_from_page_jsonld(soup_of(BARE_EVENT_PAGE), LISTING, TZ, single_event_page=True)

    assert event.doors_at == datetime.fromisoformat("2027-03-05T19:00:00-05:00")
    assert (event.price_min, event.price_max) == (18.0, 22.0)  # the first price, in the header
    assert not event.is_free  # JSON-LD "price": 0 is a placeholder, not "free"
    assert event.age == "18_plus"
    assert event.performers == []  # "Organization" is a type name some plugins emit


def test_listing_pages_do_not_borrow_text_from_around_the_event() -> None:
    [event] = events_from_page_jsonld(soup_of(BARE_EVENT_PAGE), LISTING, TZ)

    assert event.doors_at is None
    assert event.price_min is None
    assert event.age == "unknown"


def test_doors_must_come_shortly_before_the_show() -> None:
    show = datetime.fromisoformat("2027-03-05T20:00:00-05:00")

    assert doors_from_text(show, "Doors 7:30pm") == show.replace(hour=19, minute=30)
    assert doors_from_text(show, "Doors: 9 pm") is None  # after the show: a misread
    assert doors_from_text(show, "Doors: 11 am") is None  # hours earlier: something else
    assert doors_from_text(show, None) is None


def test_text_that_was_escaped_twice_is_cleaned() -> None:
    raw = r"<p>Jazz of the 1930\'s &amp; 40\'s by \"Queen Bee\" [&hellip;]</p>\n"
    assert clean_text(raw, 500) == "Jazz of the 1930's & 40's by \"Queen Bee\" […]"
    # A backslash that isn't an escape is left alone.
    assert clean_text(r"Sets by \newman", 500) == r"Sets by \newman"


@pytest.mark.parametrize(
    ("description", "price", "free"),
    [
        ("Live music. Free and open to all ages (unless noted otherwise).", None, True),
        ("Live music. Free and open to all ages (unless noted otherwise).", "15", False),
        ("Parking is free and open to all.", None, False),
        ("Come hear some jazz.", None, False),
    ],
)
def test_free_entry_needs_a_plain_statement_and_no_price(
    description: str, price: str | None, free: bool
) -> None:
    show: dict[str, object] = {
        "@type": "Event",
        "name": "A show",
        "startDate": "2027-01-02T19:00:00-05:00",
        "description": description,
    }
    if price is not None:
        show["offers"] = {"price": price}
    event = events_from_jsonld(show, "https://example.com", TZ)
    assert event is not None
    assert event.is_free is free


@pytest.mark.parametrize(
    ("title", "not_a_show"),
    [
        ("AVL Skating Rink - 1/18", True),
        ("Ice-Skating Night", True),
        ("Sunday Yoga on the Lawn", True),
        ("Trivia Night", True),
        ("The Dead South", False),
        ("Skates and the Rinkers", False),
        ("Peggy Ratusz and Daddy Longlegs", False),
        ("CLOSED for CHRISTMAS", True),
        ("Closed", True),
        ("Closed Circuit", False),
        ("The Doors Are Closed for Good", False),
    ],
)
def test_is_not_a_show(title: str, not_a_show: bool) -> None:
    assert is_not_a_show(title) is not_a_show
