"""OpenAI-compatible chat client (vLLM) with bounded, queue-safe retries."""

from __future__ import annotations

import json
import random
import time
from dataclasses import dataclass
from typing import Callable

import httpx

from ..config import LLMConfig, llm_root
from .workspace_queue import shared_model_slot


class LLMError(RuntimeError):
    def __init__(self, message: str, *, category: str = "error", attempts: int = 0,
                 wall_seconds: float = 0.0) -> None:
        super().__init__(message)
        self.category = category
        self.attempts = attempts
        self.wall_seconds = wall_seconds


class OllamaBusy(LLMError):
    """The run must stop because another request may still be queued/running."""


@dataclass(frozen=True)
class OllamaMetrics:
    total_seconds: float | None = None
    load_seconds: float | None = None
    prompt_tokens: int | None = None
    prompt_seconds: float | None = None
    output_tokens: int | None = None
    output_seconds: float | None = None


class Completion(str):
    """Reply text plus usage metrics and client-side request metadata."""

    def __new__(cls, text: str, finish_reason: str | None = None, *,
                metrics: OllamaMetrics | None = None, attempts: int = 1,
                wall_seconds: float = 0.0) -> "Completion":
        obj = super().__new__(cls, text)
        obj.finish_reason = finish_reason
        obj.metrics = metrics or OllamaMetrics()
        obj.attempts = attempts
        obj.wall_seconds = wall_seconds
        return obj


def _root(base_url: str) -> str:
    try:
        base = llm_root(base_url)
    except ValueError as exc:
        raise LLMError(str(exc), category="configuration") from exc
    if not base:
        raise LLMError("No model server base_url configured. Run: mail-check init", category="configuration")
    return base


def list_models(base_url: str, *, timeout: float = 10.0) -> list[str]:
    """Model ids the server at ``base_url`` reports via ``GET /v1/models``.

    Standard on OpenAI-compatible servers (vLLM included), so Settings can
    offer a picklist instead of asking for the exact name blind.
    """
    root = _root(base_url)
    try:
        resp = httpx.get(f"{root}/v1/models", timeout=timeout, trust_env=False)
        resp.raise_for_status()
        data = resp.json()
    except httpx.HTTPStatusError as exc:
        raise LLMError(f"Model server rejected the request (HTTP {exc.response.status_code}).",
                       category="http") from exc
    except (httpx.TransportError, ValueError) as exc:
        raise LLMError(f"Could not reach the model server at {root}: {exc}", category="connect") from exc
    items = data.get("data") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise LLMError("Unexpected response listing models.", category="response")
    ids = [item.get("id") for item in items if isinstance(item, dict) and isinstance(item.get("id"), str)]
    return sorted(ids)


class LLMClient:
    def __init__(self, *, base_url: str, model: str = "", fallback_model: str = "",
                 timeout: int | None = None,
                 timeout_seconds: int | None = None, max_retries: int = 2,
                 temperature: float = 0.0, use_json_mode: bool = True,
                 transport: httpx.BaseTransport | None = None) -> None:
        """``model`` names the fixed model the server runs; it is required.

        ``fallback_model`` is accepted for call-site compatibility with the
        old Ollama auto-detection path but is unused: an OpenAI-compatible
        server has no "currently loaded model" to fall back from.
        """
        if not base_url:
            raise LLMError("No base_url configured. Run: mail-check init", category="configuration")
        root = _root(base_url)
        self.url = f"{root}/v1/chat/completions"
        self.model = model.strip()
        _ = fallback_model
        self.max_retries = max(1, min(max_retries, 2))
        self.temperature = temperature
        self.use_json_mode = use_json_mode
        self.timeout_seconds = min(
            60.0,
            float(timeout_seconds if timeout_seconds is not None else (timeout or 60)),
        )
        self._client = httpx.Client(timeout=self.timeout_seconds, trust_env=False, transport=transport)

    @classmethod
    def from_config(cls, cfg: LLMConfig, *, fallback_model: str = "") -> "LLMClient":
        return cls(base_url=cfg.base_url, model=cfg.model, fallback_model=fallback_model,
                   timeout_seconds=cfg.timeout_seconds, max_retries=cfg.max_retries,
                   temperature=cfg.temperature, use_json_mode=cfg.use_json_mode)

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "LLMClient":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def prepare(self, *, on_loading: Callable[[], None] | None = None) -> None:
        """No-op: an OpenAI-compatible server keeps its one model loaded.

        Kept so callers written for the old Ollama warm-up step don't need to
        change; ``on_loading`` is accepted but never called.
        """
        _ = on_loading

    def resolve_model(self) -> str:
        """The model every request is sent with.

        Raises ``LLMError`` (category ``configuration``) when none is set.
        """
        if not self.model:
            raise LLMError("No model configured. Set llm.model in config.toml.",
                           category="configuration")
        return self.model

    @shared_model_slot
    def complete(self, system: str, user: str, *, json_mode: bool | None = None,
                 max_tokens: int = 2048, deadline: float | None = None) -> Completion:
        if json_mode is None:
            json_mode = self.use_json_mode
        payload: dict = {
            "model": self.resolve_model(),
            "messages": [{"role": "system", "content": system},
                         {"role": "user", "content": user}],
            "temperature": self.temperature,
            "max_tokens": max_tokens,
            "stream": False,
        }
        if json_mode:
            payload["response_format"] = {"type": "json_object"}

        started = time.monotonic()
        last_error: Exception | None = None
        for attempt in range(1, self.max_retries + 1):
            remaining = _remaining(deadline)
            if remaining is not None and remaining <= 0:
                raise OllamaBusy(
                    "Classification deadline reached before a model request could start",
                    category="deadline", attempts=attempt - 1,
                    wall_seconds=time.monotonic() - started)
            request_timeout = min(self.timeout_seconds, remaining) if remaining is not None else self.timeout_seconds
            try:
                completion = self._once(payload, timeout=max(0.001, request_timeout))
                completion.attempts = attempt
                completion.wall_seconds = time.monotonic() - started
                return completion
            except httpx.ReadTimeout as exc:
                raise OllamaBusy(
                    "Model server response timed out; it may still be processing the request",
                    category="timeout", attempts=attempt,
                    wall_seconds=time.monotonic() - started) from exc
            except httpx.HTTPStatusError as exc:
                code = exc.response.status_code
                if code in (429, 503):
                    raise OllamaBusy(
                        f"Model server is busy (HTTP {code}); remaining mail will retry next check",
                        category="busy", attempts=attempt,
                        wall_seconds=time.monotonic() - started) from exc
                if code not in (500, 502, 504):
                    raise LLMError(_describe(exc), category="http", attempts=attempt,
                                   wall_seconds=time.monotonic() - started) from exc
                last_error = exc
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                last_error = exc
            except httpx.TransportError as exc:
                raise LLMError(f"Model server transport error: {exc}", category="transport",
                               attempts=attempt, wall_seconds=time.monotonic() - started) from exc
            except LLMError as exc:
                exc.attempts = attempt
                exc.wall_seconds = time.monotonic() - started
                raise

            if attempt >= self.max_retries:
                break
            delay = _backoff(attempt - 1)
            remaining = _remaining(deadline)
            if remaining is not None and remaining <= delay:
                raise OllamaBusy("Classification deadline reached before the retry",
                                 category="deadline", attempts=attempt,
                                 wall_seconds=time.monotonic() - started) from last_error
            time.sleep(delay)

        raise LLMError(
            f"Gave up after {self.max_retries} attempts: {last_error}",
            category="server" if isinstance(last_error, httpx.HTTPStatusError) else "connect",
            attempts=self.max_retries, wall_seconds=time.monotonic() - started)

    def _once(self, payload: dict, *, timeout: float) -> Completion:
        resp = self._client.post(self.url, json=payload, timeout=timeout)
        resp.raise_for_status()
        try:
            data = resp.json()
        except ValueError as exc:
            raise LLMError(f"Non-JSON response from model server at {self.url}", category="response") from exc
        if not isinstance(data, dict):
            raise LLMError("Unexpected model server response: expected an object", category="response")
        if data.get("error"):
            raise LLMError(f"Model server error: {str(data['error'])[:300]}", category="response")
        choices = data.get("choices")
        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
            raise LLMError("Unexpected or incomplete model server response", category="response")
        choice = choices[0]
        message = choice.get("message")
        if not isinstance(message, dict):
            raise LLMError("Unexpected or incomplete model server response", category="response")
        content = message.get("content")
        if not isinstance(content, str) or not content.strip():
            raise LLMError("Model server returned empty or invalid content", category="response")
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        return Completion(content, choice.get("finish_reason"), metrics=OllamaMetrics(
            prompt_tokens=_int_or_none(usage.get("prompt_tokens")),
            output_tokens=_int_or_none(usage.get("completion_tokens"))))

    def ping(self) -> Completion:
        reply = self.complete("You are a health check. Reply with JSON only.",
                              'Reply with exactly: {"ok": true}',
                              json_mode=True, max_tokens=256)
        try:
            health = json.loads(reply)
        except ValueError as exc:
            raise LLMError("Health check did not return valid JSON", category="response") from exc
        if not isinstance(health, dict) or health.get("ok") is not True:
            raise LLMError("Health check did not return ok: true", category="response")
        return reply


def _remaining(deadline: float | None) -> float | None:
    return None if deadline is None else deadline - time.monotonic()


def _int_or_none(value: object) -> int | None:
    return int(value) if isinstance(value, (int, float)) else None


def _backoff(attempt: int) -> float:
    return min(2**attempt, 30) + random.uniform(0, 1)


def _describe(exc: httpx.HTTPStatusError) -> str:
    code = exc.response.status_code
    body = exc.response.text[:300]
    if code == 401:
        return f"401 Unauthorized - this integration expects a token-free model server. ({body})"
    if code == 404:
        return (f"404 Not Found at {exc.request.url}. Check the server root and "
                f"that the configured model is served. ({body})")
    return f"HTTP {code} from {exc.request.url}: {body}"
