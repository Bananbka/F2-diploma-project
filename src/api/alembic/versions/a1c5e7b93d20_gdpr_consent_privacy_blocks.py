"""GDPR: optional phone, consent record, privacy settings, user blocks.

Revision ID: a1c5e7b93d20
Revises: d2b8f4a6c1e9
Create Date: 2026-12-20 10:00:00.000000

`users.phone_number` becomes nullable. The unique constraint stays: Postgres treats NULLs as
distinct, so any number of accounts can have none. Downgrade refuses to run while any account has
no phone number, because restoring NOT NULL would otherwise need an invented value; it names how
many rows stand in the way and changes nothing.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "a1c5e7b93d20"
down_revision: Union[str, Sequence[str], None] = "d2b8f4a6c1e9"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.alter_column("users", "phone_number", existing_type=sa.String(length=20), nullable=True)
    op.add_column("users", sa.Column("terms_version", sa.String(length=16), nullable=True))
    op.add_column(
        "users", sa.Column("terms_accepted_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.add_column(
        "users", sa.Column("age_confirmed_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.add_column(
        "users", sa.Column("privacy_settings", postgresql.JSONB(astext_type=sa.Text()), nullable=True)
    )

    op.create_table(
        "user_blocks",
        sa.Column("blocker_id", sa.UUID(), nullable=False),
        sa.Column("blocked_id", sa.UUID(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False
        ),
        sa.CheckConstraint("blocker_id <> blocked_id", name="ck_user_blocks_not_self"),
        sa.ForeignKeyConstraint(["blocker_id"], ["users.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["blocked_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("blocker_id", "blocked_id"),
    )
    op.create_index("ix_user_blocks_blocked_id", "user_blocks", ["blocked_id"])


def downgrade() -> None:
    missing = op.get_bind().execute(
        sa.text("SELECT count(*) FROM users WHERE phone_number IS NULL")
    ).scalar_one()
    if missing:
        raise RuntimeError(
            f"downgrade aborted: {missing} account(s) have no phone number and the old schema "
            "requires one. Nothing was changed."
        )
    op.drop_index("ix_user_blocks_blocked_id", table_name="user_blocks")
    op.drop_table("user_blocks")

    op.drop_column("users", "privacy_settings")
    op.drop_column("users", "age_confirmed_at")
    op.drop_column("users", "terms_accepted_at")
    op.drop_column("users", "terms_version")

    op.alter_column("users", "phone_number", existing_type=sa.String(length=20), nullable=False)
