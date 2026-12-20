from celery import Celery
from celery.schedules import crontab

from app.core.config import settings
from app.core.logger import harden_default_sink

# Workers and beat import this module but never `app.main`, so the logging setup happens here.
harden_default_sink()

celery_app = Celery(
    "worker",
    broker=settings.REDIS_URL,
    backend=settings.REDIS_URL,
)

celery_app.conf.update(
    task_track_started=True,
    # Nothing reads task results, and the backend is the main non-evicting Redis, so don't keep
    # them (result_expires is the backstop for any task that opts back in).
    task_ignore_result=True,
    result_expires=3600,
    broker_connection_retry_on_startup=True,
    timezone=settings.TIMEZONE,
    enable_utc=True,
)

celery_app.conf.beat_schedule = {
    "cleanup-minio-task": {
        "task": "app.domains.files.tasks.cleanup_minio_orphans_task",
        "schedule": crontab(hour=3, minute=0),
    },
    "rotate-stale-epochs": {
        "task": "app.domains.crypto.tasks.rotate_stale_epochs_task",
        "schedule": crontab(hour=4, minute=0),
    },
    "prune-delivered-grants": {
        "task": "app.domains.crypto.tasks.prune_delivered_grants_task",
        "schedule": crontab(hour=4, minute=30),
    },
    # The audit log is personal data, so it has a retention window rather than growing forever.
    "prune-security-audit": {
        "task": "app.domains.users.tasks.prune_security_audit_task",
        "schedule": crontab(hour=5, minute=0),
    },
    # An address or phone number held by a never-verified account blocks its real owner.
    "purge-unverified-accounts": {
        "task": "app.domains.users.tasks.purge_unverified_accounts_task",
        "schedule": crontab(minute=15),
    },
}

# Tasks in a domain not listed here are silently never registered.
celery_app.autodiscover_tasks(
    ["app.domains.users", "app.domains.files", "app.domains.crypto"]
)
