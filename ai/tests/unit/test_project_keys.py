"""The keys a project accepts while its signing secret is being replaced."""

import json
import os
import time

import jwt
import pytest

from agentic_project_service import project_keys as module
from agentic_project_service.auth import AuthError, decode_jwt
from agentic_project_service.project_keys import project_keys, service_role_key
from agentic_project_service.services.storage import get_storage

OLD = "old-secret-that-is-long-enough-1234"
NEW = "new-secret-that-is-long-enough-5678"
USER = "8b8f9a54-0b57-4d0c-9f0e-0a4c33a1f0aa"


def service_key(secret: str) -> str:
    return jwt.encode({"role": "service_role", "iss": secret[:3]}, secret, algorithm="HS256")


def user_token(secret: str, **claims) -> str:
    return jwt.encode(
        {"sub": USER, "aud": "authenticated", "exp": int(time.time()) + 60, **claims},
        secret,
        algorithm="HS256",
    )


@pytest.fixture(autouse=True)
def first_keys(monkeypatch):
    monkeypatch.setattr(module, "_read", None)
    monkeypatch.setenv("JWT_SECRET", OLD)
    monkeypatch.setenv("SERVICE_ROLE_KEY", service_key(OLD))
    for name in ("SOCKET_KEYS_FILE", "OTHER_JWT_SECRETS", "OTHER_SERVICE_ROLE_KEYS"):
        monkeypatch.delenv(name, raising=False)


def write(path, secrets: list[str], signs: str):
    draft = path.with_suffix(".tmp")
    draft.write_text(
        json.dumps(
            {
                "serviceKey": service_key(signs),
                "acceptedSecrets": secrets,
                "acceptedServiceKeys": [service_key(secret) for secret in secrets],
            }
        )
    )
    os.replace(draft, path)


def refused(token: str):
    with pytest.raises(AuthError):
        decode_jwt(token)


def test_a_project_that_never_replaced_its_secret():
    assert decode_jwt(service_key(OLD))["is_service_role"] is True
    assert "is_service_role" not in decode_jwt(user_token(OLD, is_service_role=True))
    refused(service_key(NEW))
    refused(user_token(NEW))


def test_the_first_project_reads_a_file_that_changes(monkeypatch, tmp_path):
    path = tmp_path / "keys.json"
    monkeypatch.setenv("SOCKET_KEYS_FILE", str(path))
    # Not there until the secret is replaced
    assert service_role_key() == service_key(OLD)

    write(path, [OLD, NEW], signs=NEW)
    assert service_role_key() == service_key(NEW)
    for secret in (OLD, NEW):
        assert decode_jwt(service_key(secret))["is_service_role"] is True
        assert decode_jwt(user_token(secret))["sub"] == USER
    assert get_storage().service_key == service_key(NEW)

    write(path, [NEW], signs=NEW)
    refused(service_key(OLD))
    refused(user_token(OLD))
    assert decode_jwt(user_token(NEW))["sub"] == USER


def test_another_project_gets_them_as_settings(monkeypatch):
    monkeypatch.setenv("OTHER_JWT_SECRETS", json.dumps([NEW]))
    monkeypatch.setenv("OTHER_SERVICE_ROLE_KEYS", json.dumps([service_key(NEW)]))
    assert decode_jwt(service_key(NEW))["is_service_role"] is True
    assert decode_jwt(user_token(NEW))["sub"] == USER
    assert service_role_key() == service_key(OLD)


def test_a_signed_token_is_no_service_key(monkeypatch):
    """Only the exact keys are: the secret alone signs users' tokens too."""
    monkeypatch.setenv("OTHER_JWT_SECRETS", json.dumps([NEW]))
    refused(service_key(NEW))


def test_an_expired_token_says_so_whichever_secret_signed_it(monkeypatch):
    monkeypatch.setenv("OTHER_JWT_SECRETS", json.dumps([NEW]))
    for secret in (OLD, NEW):
        with pytest.raises(AuthError, match="expired"):
            decode_jwt(user_token(secret, exp=int(time.time()) - 5))


def test_a_damaged_file_opens_nothing(monkeypatch, tmp_path):
    path = tmp_path / "keys.json"
    path.write_text(
        '{"serviceKey": "a", "acceptedServiceKeys": ["a"], "acceptedSecrets": "' + OLD + '"}'
    )
    monkeypatch.setenv("SOCKET_KEYS_FILE", str(path))
    with pytest.raises(ValueError):
        project_keys()


def _ec_pair(kid: str):
    """An EC P-256 private key and its public JWK, as Studio hands them over."""
    import base64

    from cryptography.hazmat.primitives.asymmetric import ec

    private = ec.generate_private_key(ec.SECP256R1())
    numbers = private.public_key().public_numbers()
    b64 = lambda n: base64.urlsafe_b64encode(n.to_bytes(32, "big")).decode().rstrip("=")
    return private, {"kid": kid, "x": b64(numbers.x), "y": b64(numbers.y)}


def pair_token(private, kid: str, **claims) -> str:
    return jwt.encode(
        {"sub": USER, "aud": "authenticated", "exp": int(time.time()) + 60, **claims},
        private,
        algorithm="ES256",
        headers={"kid": kid},
    )


def test_a_pair_signs_the_tokens_of_people(monkeypatch):
    private, public = _ec_pair("socket-pair-abc")
    monkeypatch.setenv("JWT_PUBLIC_KEYS", json.dumps([public]))
    # A token the pair signed is accepted, and tokens of the secret go on working
    assert decode_jwt(pair_token(private, "socket-pair-abc"))["sub"] == USER
    assert decode_jwt(user_token(OLD))["sub"] == USER
    assert decode_jwt(service_key(OLD))["is_service_role"] is True


def test_a_pair_token_is_never_a_service_key(monkeypatch):
    private, public = _ec_pair("socket-pair-abc")
    monkeypatch.setenv("JWT_PUBLIC_KEYS", json.dumps([public]))
    assert "is_service_role" not in decode_jwt(pair_token(private, "socket-pair-abc", role="service_role"))


def test_the_algorithm_comes_from_the_key_not_the_token(monkeypatch):
    private, public = _ec_pair("socket-pair-abc")
    monkeypatch.setenv("JWT_PUBLIC_KEYS", json.dumps([public]))
    # Another EC key, named like the project's: no public key matches its kid, so it is refused
    other, _ = _ec_pair("socket-pair-abc")
    refused(pair_token(other, "socket-pair-abc"))
    # A pair token whose kid is unknown is refused
    refused(pair_token(private, "socket-pair-zzz"))
    # Without any public key, an ES256 token is refused (not checked against a secret)
    monkeypatch.delenv("JWT_PUBLIC_KEYS", raising=False)
    monkeypatch.setattr(module, "_read", None)
    refused(pair_token(private, "socket-pair-abc"))


def test_public_keys_come_from_the_file_too(monkeypatch, tmp_path):
    private, public = _ec_pair("socket-pair-file")
    path = tmp_path / "keys.json"
    draft = path.with_suffix(".tmp")
    draft.write_text(
        json.dumps(
            {
                "serviceKey": service_key(OLD),
                "acceptedSecrets": [OLD],
                "acceptedServiceKeys": [service_key(OLD)],
                "publicKeys": [public],
            }
        )
    )
    os.replace(draft, path)
    monkeypatch.setattr(module, "_read", None)
    monkeypatch.setenv("SOCKET_KEYS_FILE", str(path))
    assert decode_jwt(pair_token(private, "socket-pair-file"))["sub"] == USER
