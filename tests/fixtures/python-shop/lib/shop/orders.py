from __future__ import annotations

from typing import TYPE_CHECKING

from shop.pricing import price

if TYPE_CHECKING:
    from shop.customers import Customer


class Order:
    def __init__(self, customer: Customer, lines: list[tuple[str, int]]) -> None:
        self.customer = customer
        self.lines = lines

    def total(self) -> int:
        return sum(price(sku) * qty for sku, qty in self.lines)


def summarize(orders, threshold):
    count = 0
    total = 0
    largest = None
    for order in orders:
        value = order.total()
        if value < threshold:
            continue
        count += 1
        total += value
        if largest is None or value > largest.total():
            largest = order
    return {"count": count, "total": total, "largest": largest}
