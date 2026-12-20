"""Choosing the extractor: the default, the environment variable and the CLI flag."""

import boto3
import pytest

from greenroom_ingest.cli import connect_tools, make_extractor, parse_args
from greenroom_ingest.config import settings_from_env
from greenroom_ingest.contracts.tools import GetSourcesInput
from greenroom_ingest.extract import StrandsExtractor
from greenroom_ingest.gateway import GatewayConfigError
from greenroom_ingest.schematron import SchematronExtractor
from greenroom_ingest.tools_client import McpIngestTools

SESSION = boto3.Session(region_name="us-east-1")  # no credentials needed until a call is made


@pytest.fixture(autouse=True)  # autouse: runs for every test here without being named
def clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("EXTRACTOR", "OLLAMA_URL", "SCHEMATRON_MODEL", "GATEWAY_URL"):
        monkeypatch.delenv(f"GREENROOM_{name}", raising=False)


def test_bedrock_is_the_default() -> None:
    settings = settings_from_env(extractor=parse_args([]).extractor)
    assert settings.extractor == "bedrock"
    assert isinstance(make_extractor(settings, SESSION), StrandsExtractor)


def test_schematron_can_be_chosen_by_env_or_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    assert settings_from_env(extractor="schematron").extractor == "schematron"

    monkeypatch.setenv("GREENROOM_EXTRACTOR", "schematron")
    monkeypatch.setenv("GREENROOM_OLLAMA_URL", "http://mini.local:11434")
    extractor = make_extractor(settings_from_env(), SESSION)
    assert isinstance(extractor, SchematronExtractor)
    assert extractor.base_url == "http://mini.local:11434"
    assert settings_from_env(extractor="bedrock").extractor == "bedrock"  # the flag wins


def test_an_unknown_extractor_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GREENROOM_EXTRACTOR", "gpt")
    with pytest.raises(ValueError, match="GREENROOM_EXTRACTOR"):
        settings_from_env()


def test_no_model_means_no_extractor() -> None:
    assert make_extractor(settings_from_env(use_model=False), SESSION) is None


@pytest.mark.anyio
async def test_a_dry_run_uses_the_fake_tools_even_with_a_gateway_set() -> None:
    settings = settings_from_env(gateway_url="https://gateway.invalid/mcp", dry_run=True)
    async with connect_tools(settings, SESSION) as client:
        listed = await McpIngestTools(client).get_sources(GetSourcesInput())
    assert listed.sources


@pytest.mark.anyio
async def test_a_real_pass_needs_a_bucket_for_snapshots(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("GREENROOM_ARTIFACTS_BUCKET", raising=False)
    settings = settings_from_env(gateway_url="https://gateway.invalid/mcp")
    with pytest.raises(GatewayConfigError, match="ARTIFACTS_BUCKET"):
        async with connect_tools(settings, SESSION):
            pass
