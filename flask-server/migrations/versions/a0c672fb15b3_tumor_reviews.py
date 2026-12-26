"""Opt-in tumor assessment and flag reasons for assigned cases."""
from alembic import op
import sqlalchemy as sa

revision = "a0c672fb15b3"
down_revision = "f7d2a9c41e68"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("annotation_assignment", sa.Column("tumor_review", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column("annotation_assignment_case", sa.Column("assessment", sa.String(24)))
    op.add_column("annotation_assignment_case", sa.Column("flag_reason", sa.String(32)))


def downgrade() -> None:
    op.drop_column("annotation_assignment_case", "flag_reason")
    op.drop_column("annotation_assignment_case", "assessment")
    op.drop_column("annotation_assignment", "tumor_review")
