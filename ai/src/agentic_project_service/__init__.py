"""
Agentic Project Service - Per-project AI features service.

Handles sources, knowledge bases, agents, and background processing
for a single project's Supabase instance.
"""

# Alias litellm's moved reasoning-effort module before any submodule imports the vendored library,
# and give the five bumped models a price again where the installed litellm prices them at zero.
from ._litellm_compat import install as _install_litellm_compat
from ._litellm_compat import register_fallback_prices as _register_fallback_prices

_install_litellm_compat()
_register_fallback_prices()

__version__ = "0.15.0"
