"""Exact money arithmetic. Binary floats are forbidden for money; every amount is a Decimal.

Rounding rule (documented in docs/API_CONTRACTS.md#rounding): ROUND_HALF_EVEN ("banker's rounding")
to 2 decimal places for anything customer-visible; 4 dp is kept for internal accruals.
"""
from decimal import ROUND_HALF_EVEN, Decimal, InvalidOperation, localcontext

CENT = Decimal("0.01")
BASIS = Decimal("0.0001")


def to_decimal(value: str | int | Decimal) -> Decimal:
    if isinstance(value, float):  # defensive: refuse floats outright
        raise TypeError("float is not allowed for money; pass a string")
    try:
        d = Decimal(str(value))
    except InvalidOperation as e:
        raise ValueError(f"invalid decimal: {value!r}") from e
    if not d.is_finite():
        raise ValueError("amount must be finite")
    return d


def round_money(d: Decimal, places: Decimal = CENT) -> Decimal:
    with localcontext() as ctx:
        ctx.prec = 34
        return d.quantize(places, rounding=ROUND_HALF_EVEN)
