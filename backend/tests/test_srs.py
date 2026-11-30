from types import SimpleNamespace

from app.services.srs_service import MIN_EASE_FACTOR, compute_next_review


def card(**kw):
    base = dict(ease_factor=2.5, interval_days=15, repetitions=3, category="learning")
    base.update(kw)
    return SimpleNamespace(**base)


def test_again_resets_and_lowers_ease():
    r = compute_next_review(card(), "again", "Europe/Dublin")
    assert r["interval_days"] == 1
    assert r["repetitions"] == 0
    assert r["ease_factor"] == 2.3
    assert r["category"] == "learning"


def test_again_ease_has_floor():
    r = compute_next_review(card(ease_factor=1.4), "again", "Europe/Dublin")
    assert r["ease_factor"] == MIN_EASE_FACTOR


def test_good_keeps_ease_and_grows_interval():
    r = compute_next_review(card(), "good", "Europe/Dublin")
    assert r["ease_factor"] == 2.5
    assert r["interval_days"] == round(15 * 2.5)
    assert r["category"] == "learned"


def test_good_after_again_starts_over():
    r = compute_next_review(card(repetitions=0, interval_days=1), "good", "Europe/Dublin")
    assert r["interval_days"] == 1
