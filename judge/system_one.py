"""One TypeSafe System One call for the workbench's Risk judge (issue #127, ADR 0005).

The server runs this script with the judge venv's Python in isolated mode
(`<python> -I judge/system_one.py`), one subprocess per call. It reads one JSON request on stdin
and writes exactly one JSON line on stdout:

    {"ok": true,  "result": {"model": <name>, "answers": {<name>: {"type": "noul", "noul": <0..1>}}}}
    {"ok": false, "kind": "http" | "timeout" | "connection" | "sdk", "status": <int>, "detail": <str>, "message": <str>}

`status` and `detail` come only with an HTTP failure: the response status and the server's own
reason read off the error body (TypeSafe's `detail`, an OpenAI-style `error.message`, or the plain
text body). `detail` is never the SDK's folded message, so the server can put it in the note as the
TypeScript client did before. `message` and `detail` are each capped at MAX_MESSAGE_CHARS, and
`message` is always a short reason that never carries the API key.

The request:

    {"baseUrl": <SDK base_url, no /v1>, "apiKey": <token or "">, "model": <name>,
     "state": <JSON value>, "questions": {<name>: {"type": "noul", "instructions": <str>,
                                                   "criteria": {"true": <str>, "false": <str>}}},
     "timeoutMs": <int>}

`timeoutMs` is the judge time limit. The SDK has no single total timeout for a call, so it is used
both ways: as the per-request timeout, and as `RetryPolicy.timeout`, the budget for the whole call
including its retries. MAX_RETRIES and RETRY_STATUSES below are the retry rule.

The API key arrives on stdin, never in the environment or in argv. The SDK refuses an empty key, so
a request with no token gets a fixed placeholder: a keyless System One server (llama-swap) ignores
it. Nothing is written to stdout but the one line, and stderr stays empty: the server reads stdout
only.

The server owns the question wording, the rating rule, the notes, and the time limit. This script
speaks the wire, including the retry rule that turns a passing failure into a retry.
"""

from __future__ import annotations

import json
import sys

from typesafe_sdk import (
    Noul,
    RetryPolicy,
    TypeSafeAPIConnectionError,
    TypeSafeAPIError,
    TypeSafeAPITimeoutError,
    TypeSafeClient,
)

# The SDK rejects an empty key, and a keyless System One server ignores this one. Not a secret.
PLACEHOLDER_API_KEY = "workbench-no-api-key"

# The judge's retry policy (issue #128), stated instead of the SDK's default (2 retries on 408, 429
# and every 5xx). A passing TypeSafe failure is retried, so one TypeSafe hiccup does not drop a
# permission on the user.
MAX_RETRIES = 3
# The statuses that may answer well the next time. 404 and 501 are not among them: they answer the
# same way every time, and 501 is how a chat-only model says so — a probe must read that at once.
RETRY_STATUSES = {408, 429, 500, 502, 503, 504}


# The cap on the text a failure carries back: the message, and the server's own reason too.
# A server's reason can be a whole body, and the server puts what it reads on a card.
MAX_MESSAGE_CHARS = 400


def reply(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")


def fail(kind: str, message: str, status: int | None = None, detail: str | None = None) -> None:
    out = {"ok": False, "kind": kind, "message": message[:MAX_MESSAGE_CHARS]}
    if status is not None:
        out["status"] = status
    if detail is not None:
        out["detail"] = detail[:MAX_MESSAGE_CHARS]
    reply(out)


def server_detail(body: object) -> str | None:
    """The server's own reason for an HTTP failure, read off its body: TypeSafe's `detail`, an
    OpenAI-style `error.message`, a top-level `message`, or the plain-text body. `None` when the
    body says nothing, so the note carries only the status."""
    if isinstance(body, str):
        return body.strip() or None
    if not isinstance(body, dict):
        return None
    for value in (
        body.get("detail"),
        body.get("message"),
        body.get("error") if isinstance(body.get("error"), str) else None,
        body.get("error", {}).get("message") if isinstance(body.get("error"), dict) else None,
    ):
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def read_request() -> dict | None:
    """The one JSON request on stdin, or `None` when it is not there or not an object."""
    try:
        request = json.loads(sys.stdin.read())
    except (ValueError, RecursionError):
        return None
    return request if isinstance(request, dict) else None


def noul_questions(questions: object) -> dict[str, Noul]:
    """The request's question list as SDK Nouls, with the server's wording kept as it is."""
    built: dict[str, Noul] = {}
    for name, question in questions.items():  # type: ignore[union-attr]
        if not isinstance(question, dict):
            raise ValueError(f"question {name} is not an object")
        criteria = question.get("criteria")
        built[name] = Noul(
            instructions=question.get("instructions"),
            criteria=(
                {"true": criteria.get("true"), "false": criteria.get("false")}
                if isinstance(criteria, dict)
                else None
            ),
        )
    return built


def main() -> None:
    request = read_request()
    if request is None:
        fail("sdk", "the request on stdin is not one JSON object")
        return

    base_url = request.get("baseUrl")
    model = request.get("model")
    questions = request.get("questions")
    if not isinstance(base_url, str) or not base_url:
        fail("sdk", "the request names no base URL")
        return
    if not isinstance(model, str) or not model:
        fail("sdk", "the request names no model")
        return
    if not isinstance(questions, dict) or not questions:
        fail("sdk", "the request names no questions")
        return

    api_key = request.get("apiKey")
    if not isinstance(api_key, str) or not api_key.strip():
        api_key = PLACEHOLDER_API_KEY
    timeout_ms = request.get("timeoutMs")
    seconds = timeout_ms / 1000 if isinstance(timeout_ms, (int, float)) and timeout_ms > 0 else None
    # The SDK has no single total timeout for a call, so the judge time limit is both: the per-request
    # timeout below, and the whole retry budget here. A retried call cannot outlast the judge's limit,
    # and a request that timed out has already used it, so it is not retried past the limit.
    retry = RetryPolicy(
        max_retries=MAX_RETRIES,
        http_statuses=set(RETRY_STATUSES),
        respect_retry_after=True,
        api_connection_error=True,
        api_timeout_error=True,
        timeout=seconds,
    )

    try:
        built = noul_questions(questions)
    except ValueError as error:
        fail("sdk", str(error))
        return

    try:
        with TypeSafeClient(
            api_key=api_key,
            base_url=base_url,
            model=model,
            timeout=seconds,
            retry=retry,
            # Plain JSON on every Python version, whatever zstd support the interpreter has.
            compression=False,
        ) as client:
            result = client.system_one(state=request.get("state"), questions=built, model=model)
    except TypeSafeAPITimeoutError as error:
        fail("timeout", str(error) or "the request timed out")
        return
    except TypeSafeAPIConnectionError as error:
        fail("connection", str(error) or "the request could not reach the server")
        return
    except TypeSafeAPIError as error:
        # A 2xx whose body is not System One answers is an HTTP failure too: the SDK names the
        # field it could not read, and the server calls it an unreadable answer.
        detail = server_detail(error.body)
        fail("http", str(error) or f"HTTP {error.status}", status=error.status, detail=detail)
        return
    except Exception as error:  # the SDK's own refusal, or anything the call raised before the wire
        fail("sdk", f"{type(error).__name__}: {error}")
        return

    body = result.model_dump(mode="json")
    reply({"ok": True, "result": {"model": body.get("model"), "answers": body.get("answers")}})


if __name__ == "__main__":
    main()
