"""Load the backend's Python reference crypto without booting the backend.

The benchmark must produce *real* envelopes: the server checks epochs, sender-key ownership and
Ed25519 signatures on every send, so anything hand-rolled would either be rejected or, worse, drift
from the wire format the client and server agree on. The reference implementation in
`src/api/app/domains/crypto/reference/` is the normative definition of that format (it is what
`npm run interop` checks the Angular client against), so it is imported here rather than copied.

There is one obstacle: `src/api/app/__init__.py` imports the Celery app, which instantiates the
pydantic `Settings` and fails without the API's `.env`. The reference modules themselves are pure
(no I/O, no settings), so this module registers lightweight namespace stubs for the parent packages
`app`, `app.domains` and `app.domains.crypto` that point at the real directories. Python then
resolves `app.domains.crypto.reference.*` from the real files, skipping only the package
`__init__` side effects. Inside the API container the same trick is harmless: submodules such as
`app.core.config` still import normally through the stub's `__path__`.
"""

from __future__ import annotations

import os
import sys
import types
from pathlib import Path


def _api_dir() -> Path:
    """Directory that contains the `app` package (src/api on the host, /app in the container)."""
    explicit = os.environ.get("BENCH_API_DIR")
    if explicit:
        return Path(explicit)
    here = Path(__file__).resolve()
    host_layout = here.parents[2] / "src" / "api"
    if (host_layout / "app" / "domains").is_dir():
        return host_layout
    return Path("/app")


def _install_stubs() -> None:
    api_dir = _api_dir()
    if not (api_dir / "app" / "domains" / "crypto" / "reference").is_dir():
        raise RuntimeError(
            f"reference implementation not found under {api_dir}; set BENCH_API_DIR to src/api"
        )
    if str(api_dir) not in sys.path:
        sys.path.insert(0, str(api_dir))
    for name, rel in (
        ("app", "app"),
        ("app.domains", "app/domains"),
        ("app.domains.crypto", "app/domains/crypto"),
    ):
        if name in sys.modules:
            continue
        module = types.ModuleType(name)
        module.__path__ = [str(api_dir / rel)]
        module.__package__ = name
        sys.modules[name] = module


_install_stubs()

# Re-exported so the rest of the benchmark depends on this module only.
from app.domains.crypto.reference.envelope import (  # noqa: E402
    open_message,
    seal_message,
    verify_envelope_signature,
)
from app.domains.crypto.reference.grants import (  # noqa: E402
    compute_member_set_hash,
    sign_distribution,
    unwrap_chain_key,
    verify_distribution,
    wrap_chain_key,
)
from app.domains.crypto.reference.identity import (  # noqa: E402
    IdentityBundle,
    generate_identity,
    verify_identity_binding,
    wrap_private_bundle,
)
from app.domains.crypto.reference.primitives import b64u_decode, b64u_encode  # noqa: E402
from app.domains.crypto.reference.ratchet import (  # noqa: E402
    ReceiverChain,
    SenderChain,
    generate_chain_key,
)

__all__ = [
    "IdentityBundle",
    "ReceiverChain",
    "SenderChain",
    "b64u_decode",
    "b64u_encode",
    "compute_member_set_hash",
    "generate_chain_key",
    "generate_identity",
    "open_message",
    "seal_message",
    "sign_distribution",
    "unwrap_chain_key",
    "verify_distribution",
    "verify_envelope_signature",
    "verify_identity_binding",
    "wrap_chain_key",
    "wrap_private_bundle",
]
