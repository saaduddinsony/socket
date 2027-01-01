"""The project's API keys and signing secrets (Socket).

The environment holds the keys the project was made with. Once the project's
signing secret was replaced in the dashboard, more than one can be accepted,
and another one is in use:

- the first project of a server finds them in a file (``SOCKET_KEYS_FILE``),
  which Studio writes and which is read again when it changes
- the service of any other project is started again with ``OTHER_JWT_SECRETS``
  and ``OTHER_SERVICE_ROLE_KEYS`` next to the current ones

A project can also sign the tokens of people with a key pair. Its public keys
come the same two ways, the second one as ``JWT_PUBLIC_KEYS``.
"""

import functools
import json
import logging
import os
from collections.abc import Mapping
from dataclasses import dataclass, field

from jwt import PyJWK

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ProjectKeys:
    # The key this service calls the project's other services with
    service_role_key: str
    accepted_service_role_keys: tuple[str, ...]
    accepted_jwt_secrets: tuple[str, ...]
    # Name of the key to the public key itself (ES256)
    public_keys: Mapping[str, object] = field(default_factory=dict)


def _texts(value) -> tuple[str, ...]:
    if not isinstance(value, list) or not all(isinstance(item, str) and item for item in value):
        raise ValueError("not a list of keys")
    return tuple(value)


def _public(value) -> dict[str, object]:
    if not isinstance(value, list):
        raise ValueError("not a list of public keys")
    return {
        key["kid"]: PyJWK(
            {"kty": "EC", "crv": "P-256", "x": key["x"], "y": key["y"]}, algorithm="ES256"
        ).key
        for key in value
    }


# Reading a key takes longer than looking it up, and the environment never changes
_public_from_env = functools.lru_cache(maxsize=4)(lambda text: _public(json.loads(text)))


def _from_env() -> ProjectKeys:
    secret = os.getenv("JWT_SECRET", "")
    key = os.getenv("SERVICE_ROLE_KEY", "")
    others = _texts(json.loads(os.getenv("OTHER_JWT_SECRETS") or "[]"))
    other_keys = _texts(json.loads(os.getenv("OTHER_SERVICE_ROLE_KEYS") or "[]"))
    return ProjectKeys(
        service_role_key=key,
        accepted_service_role_keys=((key,) if key else ()) + other_keys,
        accepted_jwt_secrets=((secret,) if secret else ()) + others,
        public_keys=_public_from_env(os.getenv("JWT_PUBLIC_KEYS") or "[]"),
    )


# The file as it was read last: (path, mtime, size, inode) and what it said
_read: tuple[tuple, ProjectKeys] | None = None


def project_keys() -> ProjectKeys:
    """The keys to work with now. Cheap: the file is read only when it changed."""
    global _read
    path = os.getenv("SOCKET_KEYS_FILE")
    if not path:
        return _from_env()
    try:
        stat = os.stat(path)
    except FileNotFoundError:
        # The secret was never replaced
        return _from_env()
    stamp = (path, stat.st_mtime_ns, stat.st_size, stat.st_ino)
    known = _read
    if known and known[0] == stamp:
        return known[1]
    with open(path, encoding="utf-8") as file:
        data = json.load(file)
    keys = ProjectKeys(
        service_role_key=_texts([data["serviceKey"]])[0],
        accepted_service_role_keys=_texts(data["acceptedServiceKeys"]),
        accepted_jwt_secrets=_texts(data["acceptedSecrets"]),
        public_keys=_public(data.get("publicKeys", [])),
    )
    _read = (stamp, keys)
    return keys


def service_role_key() -> str:
    """The service role key in use now, or an empty text when none is set."""
    return project_keys().service_role_key
