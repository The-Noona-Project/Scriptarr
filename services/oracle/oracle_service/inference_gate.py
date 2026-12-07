"""Bound local generation concurrency without blocking status and health requests."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any


class InferenceGate:
    """Serialize local inference and reject callers whose short queue wait expires."""

    def __init__(self, concurrency: int = 1, wait_seconds: float = 5.0) -> None:
        self._capacity = max(1, concurrency)
        self._active = 0
        self._priority_waiters = 0
        self._condition = asyncio.Condition()
        self._wait_seconds = wait_seconds

    async def invoke(self, operation: Callable[[], Awaitable[Any]], *, priority: bool = False) -> Any:
        """Run one local generation, releasing its slot on success or cancellation."""
        async with self._condition:
            if priority:
                self._priority_waiters += 1
            try:
                await asyncio.wait_for(self._condition.wait_for(
                    lambda: self._active < self._capacity and (priority or self._priority_waiters == 0)
                ), self._wait_seconds)
                self._active += 1
            except TimeoutError as error:
                raise RuntimeError("LocalAI is busy; retry shortly.") from error
            finally:
                if priority:
                    self._priority_waiters -= 1
                self._condition.notify_all()
        try:
            return await operation()
        finally:
            async with self._condition:
                self._active -= 1
                self._condition.notify_all()
