"""A fake Strands model that plays back a script, so agent code runs in tests with no Bedrock.

Each call to ``stream`` plays the next turn. A turn is a list of blocks: ``{"text": "..."}``
or ``{"tool": "name", "input": {...}}``. A turn with tool calls stops with "tool_use", so the
agent runs the tools and calls the model again for the next turn.
"""

import json
from collections.abc import AsyncGenerator
from typing import Any, cast

from strands.models.model import Model


class ScriptedModel(Model):
    def __init__(self, turns: list[list[dict[str, Any]]]) -> None:
        self.turns = turns
        self.calls = 0
        self.seen_tools: list[str] = []

    def update_config(self, **model_config: Any) -> None:
        pass

    def get_config(self) -> Any:
        return {"model_id": "scripted"}

    async def structured_output(
        self, output_model: Any, prompt: Any, system_prompt: str | None = None, **kwargs: Any
    ) -> AsyncGenerator[dict[str, Any], None]:
        raise NotImplementedError
        yield {}  # makes this an async generator, as the base class expects

    async def stream(  # pyright: ignore[reportIncompatibleMethodOverride]  # yields plain dicts
        self, messages: Any, tool_specs: Any = None, system_prompt: str | None = None, **kwargs: Any
    ) -> AsyncGenerator[dict[str, Any], None]:
        specs = cast("list[dict[str, Any]]", tool_specs or [])
        self.seen_tools = [str(spec["name"]) for spec in specs]
        turn = self.turns[min(self.calls, len(self.turns) - 1)]
        self.calls += 1
        yield {"messageStart": {"role": "assistant"}}
        uses_tools = False
        for i, block in enumerate(turn):
            if "tool" in block:
                uses_tools = True
                start = {"toolUse": {"name": block["tool"], "toolUseId": f"t{self.calls}-{i}"}}
                yield {"contentBlockStart": {"start": start}}
                yield {
                    "contentBlockDelta": {
                        "delta": {"toolUse": {"input": json.dumps(block["input"])}}
                    }
                }
            else:
                yield {"contentBlockDelta": {"delta": {"text": block["text"]}}}
            yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": "tool_use" if uses_tools else "end_turn"}}
        yield {
            "metadata": {
                "usage": {"inputTokens": 100, "outputTokens": 20, "totalTokens": 120},
                "metrics": {"latencyMs": 1},
            }
        }
