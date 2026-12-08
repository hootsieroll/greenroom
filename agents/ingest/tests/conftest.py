"""Shared pytest setup. pytest loads conftest.py automatically (≈ Vitest setupFiles)."""

import pytest


@pytest.fixture
def anyio_backend() -> str:
    """Run @pytest.mark.anyio tests on asyncio (anyio could also use trio)."""
    return "asyncio"
