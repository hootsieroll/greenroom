"""Model extraction: the one step in the venue-site pipeline that needs judgement.

Used only when a page has no structured data (no JSON-LD events, no iCal feed). The page's
visible text goes to a small Claude model on Bedrock through a Strands agent, which answers
in a fixed shape (``ExtractedListing``). Plain code then turns that answer into ParsedEvents,
so date arithmetic, time zones and the contract rules never depend on the model.
"""

from dataclasses import dataclass
from datetime import date, datetime, time
from typing import TYPE_CHECKING, Literal, Protocol
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field

from greenroom_ingest.config import Settings

if TYPE_CHECKING:
    import boto3
from greenroom_ingest.structured import ParsedEvent

# ------------------------------------------------------------ the shape the model answers in
# These are our own models, not the contract: a small, flat shape that is easy for a model
# to fill in. Field descriptions become part of the JSON Schema the model sees.


class ExtractedEvent(BaseModel):
    title: str = Field(description="Event title exactly as shown on the page.")
    performers: list[str] = Field(
        default_factory=list[str],
        description="Acts on the bill, headliner first. Empty if none are named.",
    )
    date: str = Field(description="Show date as YYYY-MM-DD.")
    year_shown: bool = Field(description="True only if the page shows the year for this event.")
    start_time: str | None = Field(
        default=None, description="Show start as 24-hour HH:MM, only if the page shows it."
    )
    doors_time: str | None = Field(default=None, description="Doors time, 24-hour HH:MM, if shown.")
    price_min: float | None = Field(default=None, description="Lowest price in USD, if shown.")
    price_max: float | None = Field(default=None, description="Highest price in USD, if shown.")
    is_free: bool = Field(default=False, description="True only if the page says it is free.")
    price_text: str | None = Field(default=None, description="Price wording as shown.")
    age: Literal["all_ages", "18_plus", "21_plus", "unknown"] = "unknown"
    status: Literal["scheduled", "cancelled", "postponed", "sold_out"] = "scheduled"
    event_url: str | None = Field(default=None, description="Link to the event's own page.")
    ticket_url: str | None = Field(default=None, description="Link to buy tickets.")
    confidence: float = Field(description="0 to 1: how sure you are this event is right.")


class ExtractedListing(BaseModel):
    events: list[ExtractedEvent] = Field(
        description="Every live music or performance event on the page. Empty if none."
    )


SYSTEM_PROMPT = """You extract upcoming live events from the text of a venue's own schedule page.
Rules:
- Report only what the page states. Never invent a performer, time, price or link.
- Leave a field empty when the page does not show it. Unknown is a valid answer.
- Include music, comedy and other performances. Skip sports, markets and private events.
- If the page shows no year, give the next date on or after today, and set year_shown false.
- Links must be copied exactly from the page text; leave them empty otherwise."""


# ------------------------------------------------------------------------- the extractor


@dataclass(frozen=True)
class ExtractionResult:
    events: list[ParsedEvent]
    model_id: str
    input_tokens: int
    output_tokens: int


class Extractor(Protocol):
    """Reads events from one page. ``page`` is its visible text, ``html`` the raw HTML."""

    async def extract(
        self, page: str, page_url: str, today: date, tz: ZoneInfo, html: str
    ) -> ExtractionResult: ...


class ModelUnavailable(Exception):
    """The model could not be called (no access, throttled, no credentials...)."""


# Shows with no published time get this placeholder start, and "startsAt" is listed in
# uncertainFields so nobody mistakes it for a published time.
PLACEHOLDER_START = time(20, 0)


def _parse_hhmm(value: str | None) -> time | None:
    if not value:
        return None
    try:
        hour, minute = value.strip().split(":")[:2]
        return time(int(hour), int(minute))
    except ValueError:  # "8pm" or other text the model should not have sent
        return None


def to_parsed_events(
    listing: ExtractedListing, page_url: str, tz: ZoneInfo, link_text: str
) -> list[ParsedEvent]:
    """Convert the model's answer into ParsedEvents, checking what can be checked.

    ``link_text`` is the page text plus its links: a URL the model gives that does not
    appear there was made up, so it is dropped.
    """
    events: list[ParsedEvent] = []
    for item in listing.events:
        try:
            day = date.fromisoformat(item.date)
        except ValueError:
            continue
        uncertain: list[str] = []
        start = _parse_hhmm(item.start_time)
        if start is None:
            start, uncertain = PLACEHOLDER_START, ["startsAt"]
        if not item.year_shown and "startsAt" not in uncertain:
            uncertain.append("startsAt")
        doors = _parse_hhmm(item.doors_time)

        def real_link(url: str | None) -> str | None:  # a function inside a function is fine
            return url if url and url.startswith("http") and url in link_text else None

        event_url = real_link(item.event_url)
        events.append(
            ParsedEvent(
                method="model",
                identity=event_url or f"{item.title.strip().lower()}|{day.isoformat()}",
                title=item.title.strip(),
                starts_at=datetime.combine(day, start, tzinfo=tz),
                read_from=page_url,
                doors_at=datetime.combine(day, doors, tzinfo=tz) if doors else None,
                performers=[p.strip() for p in item.performers if p.strip()],
                ticket_url=real_link(item.ticket_url),
                price_min=item.price_min,
                price_max=item.price_max,
                is_free=item.is_free,
                price_notes=item.price_text,
                age=item.age,
                status=item.status,
                confidence=min(item.confidence, 0.85),  # a model read is never "certain"
                uncertain_fields=uncertain,
            )
        )
    return events


class StrandsExtractor:
    """Extracts events with a Strands agent on Amazon Bedrock."""

    def __init__(self, settings: Settings, boto_session: "boto3.Session | None" = None) -> None:
        self._settings = settings
        self._session = boto_session

    async def extract(
        self, page: str, page_url: str, today: date, tz: ZoneInfo, html: str
    ) -> ExtractionResult:
        # Imported here, not at the top, so tests and dry runs without a model never load
        # boto3/Bedrock code paths.
        from strands import Agent
        from strands.models import BedrockModel

        text = page[: self._settings.max_model_input_chars]
        prompt = f"Today is {today.isoformat()} ({tz.key}).\nPage: {page_url}\n\n{text}"
        try:
            # Building the client resolves AWS credentials, which can fail too.
            model = BedrockModel(
                boto_session=self._session,
                model_id=self._settings.model_id,
                max_tokens=self._settings.max_model_output_tokens,
            )
            agent = Agent(model=model, system_prompt=SYSTEM_PROMPT, callback_handler=None)
            result = await agent.invoke_async(prompt, structured_output_model=ExtractedListing)
        except Exception as error:  # Bedrock errors come in many types; report and move on
            raise ModelUnavailable(f"{type(error).__name__}: {error}") from error
        listing = result.structured_output
        if not isinstance(listing, ExtractedListing):
            raise ModelUnavailable("the model returned no structured answer")
        usage = result.metrics.accumulated_usage
        return ExtractionResult(
            events=to_parsed_events(listing, page_url, tz, page),
            model_id=self._settings.model_id,
            input_tokens=int(usage.get("inputTokens", 0)),
            output_tokens=int(usage.get("outputTokens", 0)),
        )
