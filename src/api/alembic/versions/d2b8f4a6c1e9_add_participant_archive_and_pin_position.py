"""add per-user archive flag and pin order to chat_participants

Revision ID: d2b8f4a6c1e9
Revises: c9a1d3e5f702
Create Date: 2026-11-22

`is_archived` is NOT NULL with a server default of false, so existing rows backfill without a data
step. `pin_position` is a 0-based order key within one user's pinned chats (NULL = not pinned).
Existing pins are backfilled in their old display order (newest pin first -> position 0), so the
list does not reshuffle when this lands. The CHECK ties it to `pinned_at` so a row can never be
"pinned" without a position or the reverse.

No enum types are created, so `downgrade()` has nothing to drop in `pg_type`.

DATA LOSS ON DOWNGRADE: archive flags and the user-chosen pin order are lost (pins themselves
survive via `pinned_at`, falling back to newest-first).
"""
from alembic import op
import sqlalchemy as sa

revision = 'd2b8f4a6c1e9'
down_revision = 'c9a1d3e5f702'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        'chat_participants',
        sa.Column('is_archived', sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.add_column(
        'chat_participants',
        sa.Column('pin_position', sa.Integer(), nullable=True),
    )
    op.execute(
        """
        UPDATE chat_participants cp
        SET pin_position = ranked.pos
        FROM (
            SELECT id,
                   (row_number() OVER (
                       PARTITION BY user_id ORDER BY pinned_at DESC, chat_id
                   ) - 1) AS pos
            FROM chat_participants
            WHERE pinned_at IS NOT NULL
        ) ranked
        WHERE cp.id = ranked.id
        """
    )
    op.create_check_constraint(
        'ck_participant_pin_position_matches_pin',
        'chat_participants',
        '(pinned_at IS NULL) = (pin_position IS NULL)',
    )
    op.create_check_constraint(
        'ck_participant_pin_position_nonneg',
        'chat_participants',
        'pin_position IS NULL OR pin_position >= 0',
    )


def downgrade() -> None:
    op.drop_constraint('ck_participant_pin_position_nonneg', 'chat_participants', type_='check')
    op.drop_constraint('ck_participant_pin_position_matches_pin', 'chat_participants', type_='check')
    op.drop_column('chat_participants', 'pin_position')
    op.drop_column('chat_participants', 'is_archived')
