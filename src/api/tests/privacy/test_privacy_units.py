"""Log redaction, sealed mail tasks and audit digests. No services needed."""

import sys
from smtplib import SMTPException

import pytest
from fastapi.testclient import TestClient
from loguru import logger
from sqlalchemy.exc import IntegrityError

from app.core import audit
from app.core.config import settings
from app.core.exceptions import AppException
from app.core.logger import setup_logging
from app.domains.users import tasks as user_tasks
from app.domains.users.schemas.user_schemas import UserCreate
from app.domains.users.services import user_service
from app.domains.users.services.auth_service import OTP_TTL_SECONDS
from app.domains.users.services.mail_payload import (
    InvalidMailPayload,
    mask_email,
    open_mail,
    redact_emails,
    seal_mail,
)
from app.infrastructure.postgres import engine
from app.main import _loggable_path, app

ADDRESS = "nadia.k@example.com"
OTP = "583920"


@pytest.fixture
def log_lines():
    lines: list[str] = []
    sink = logger.add(lines.append, level="DEBUG", format="{message}")
    yield lines
    logger.remove(sink)


def test_addresses_are_masked():
    assert mask_email(ADDRESS) == "n***@example.com"
    assert mask_email("not-an-address") == "***"
    assert redact_emails(f"550 <{ADDRESS}>: unknown") == "550 <n***@example.com>: unknown"


def test_mail_payload_round_trips_and_hides_its_contents():
    token = seal_mail(ADDRESS, OTP)
    assert OTP not in token and "example.com" not in token
    assert open_mail(token) == (ADDRESS, OTP)


def test_mail_payload_from_another_key_is_refused(monkeypatch):
    token = seal_mail(ADDRESS, OTP)
    monkeypatch.setattr(settings, "SECRET_KEY", "a-different-secret-key-for-this-test")
    with pytest.raises(InvalidMailPayload):
        open_mail(token)


def test_enqueued_task_carries_neither_address_nor_code_and_expires(monkeypatch):
    queued = []
    monkeypatch.setattr(user_tasks.send_email, "apply_async", lambda *a, **k: queued.append((a, k)))

    user_tasks.enqueue_email(user_tasks.EmailTasks.PASSWORD_RESET, ADDRESS, OTP)

    assert len(queued) == 1
    assert OTP not in repr(queued) and "example.com" not in repr(queued)
    assert user_tasks.send_email.expires == OTP_TTL_SECONDS
    assert user_tasks.send_email._get_exec_options()["expires"] == OTP_TTL_SECONDS


@pytest.mark.parametrize("error_type", [SMTPException, ValueError])
def test_failures_never_log_or_raise_the_full_address(monkeypatch, log_lines, error_type):
    monkeypatch.setattr(settings, "SMTP_USER", "u")
    monkeypatch.setattr(settings, "SMTP_PASSWORD", "p")

    async def failing(email_to, otp):
        raise error_type(f"rejected {{recipient}} <{email_to}>")

    monkeypatch.setattr(user_tasks, "send_password_reset_email", failing)

    result = user_tasks.send_email.apply(
        args=(user_tasks.EmailTasks.PASSWORD_RESET.value, seal_mail(ADDRESS, OTP))
    )

    everything = "".join(log_lines) + str(result.result) + str(result.traceback)
    assert "n***@example.com" in everything
    assert ADDRESS not in everything and OTP not in everything


def test_a_job_queued_in_the_old_format_is_dropped_without_raising(monkeypatch, log_lines):
    sent = []
    monkeypatch.setattr(user_tasks, "send_password_reset_email", lambda *a: sent.append(a))

    result = user_tasks.send_email.apply(
        args=(user_tasks.EmailTasks.PASSWORD_RESET.value, ADDRESS), kwargs={"otp": OTP}
    )

    assert result.successful() and result.result is False
    assert not sent
    logged = "".join(log_lines)
    assert "old format" in logged
    assert ADDRESS not in logged and OTP not in logged


async def test_a_unique_index_race_at_registration_answers_like_the_pre_check(monkeypatch):
    async def nobody(db, value):
        return None

    async def somebody(db, value):
        return object()

    taken = []

    class RacingSession:
        def add(self, user):
            taken.append(user)

        async def commit(self):
            raise IntegrityError("INSERT", {}, Exception(f"Key (email)=({ADDRESS}) exists"))

        async def rollback(self):
            monkeypatch.setattr(user_service, "get_user_by_email", somebody)

    monkeypatch.setattr(user_service, "get_user_by_username", nobody)

    with pytest.raises(AppException) as excinfo:
        await user_service.create_user(
            RacingSession(),
            UserCreate(
                full_name="N",
                username="nadia_k",
                password="TestPassw0rd!",
                email=ADDRESS,
                phone_number="+380501234567",
                public_key="legacy",
                encrypted_private_key="legacy",
            ),
        )

    assert (excinfo.value.status_code, excinfo.value.error_code) == (409, "INVALID_EMAIL")


def test_an_integrity_error_logs_only_its_type_and_is_not_re_raised(log_lines):
    async def boom():
        raise IntegrityError("INSERT", {}, Exception(f"DETAIL: Key (email)=({ADDRESS})"))

    app.add_api_route("/_test/integrity", boom)
    try:
        # TestClient raises anything the app lets through to the server.
        response = TestClient(app).get("/_test/integrity")
    finally:
        app.router.routes.pop()

    assert response.status_code == 500
    logged = "".join(log_lines)
    assert "IntegrityError" in logged
    assert ADDRESS not in logged


@pytest.mark.parametrize(
    "path",
    ["/users/+380501234567", "/users/+380501234567/", "//users/ 380501234567", "/users/380501234567"],
)
def test_phone_numbers_are_redacted_from_logged_paths(path):
    assert _loggable_path(path) == "/users/<redacted>"


@pytest.mark.parametrize("path", ["/users/lookup", "/users/search", "/users/alice_01", "/chats/1"])
def test_ordinary_paths_are_logged_as_they_are(path):
    assert _loggable_path(path) == path


def test_invite_tokens_stay_redacted():
    assert _loggable_path("/invite-links/abc123") == "/invite-links/<redacted>"


@pytest.mark.parametrize("production", [False, True])
def test_tracebacks_never_include_local_values(capsys, production):
    try:
        setup_logging(is_production=production)

        def fail(password: str) -> None:
            raise RuntimeError("boom" + password[:0])

        try:
            fail("hunter2-" + "secret")
        except RuntimeError:
            logger.exception("it failed")

        output = capsys.readouterr().out
        assert "boom" in output
        assert "hunter2-secret" not in output
    finally:
        logger.remove()
        logger.add(sys.stderr, diagnose=False, backtrace=False)


def test_database_errors_do_not_include_bound_values():
    assert engine.sync_engine.hide_parameters is True


def test_username_digest_ignores_case_and_hides_the_name():
    digest = audit.username_digest("Alice@Example.com")
    assert digest == audit.username_digest("alice@example.com")
    assert digest != audit.username_digest("bob")
    assert "alice" not in digest and len(digest) == 64
