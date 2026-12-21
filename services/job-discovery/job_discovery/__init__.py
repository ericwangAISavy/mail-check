"""OfferPath Job Discovery: an independent service that tracks public Greenhouse and Ashby job boards.

This package must never import the OfferPath backend (``mailcheck``). It owns its own database,
API, and worker process, and OfferPath keeps working when it is stopped.
"""

__version__ = "1.0.0"
